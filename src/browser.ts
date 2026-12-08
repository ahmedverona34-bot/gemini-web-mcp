import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import {
  detectDefaultBrowser,
  isProfileDirLocked,
  type DetectedDefaultBrowser,
} from "./default-browser.js";
import { FifoQueue } from "./queue.js";
import {
  GEMINI_APP_URL,
  GEMINI_SIGNIN_URL,
  SELECTORS,
  STABILITY_DEBOUNCE_MS,
} from "./selectors.js";
import {
  BridgeError,
  type ActiveProfileMode,
  type AskGeminiOptions,
  type AskGeminiResult,
  type GeminiStatus,
  type LoginCompleteEvent,
  type LoginResult,
  type UploadFilesResult,
} from "./types.js";

function log(message: string): void {
  process.stderr.write(`[gemini-web-mcp] ${message}\n`);
}

interface PageState {
  currentUrl: string;
  loggedIn: boolean;
  inputReady: boolean;
  verificationDetected: boolean;
}

interface ObserverEvent {
  requestId: string;
  text: string;
  stopVisible: boolean;
  idleVisible: boolean;
  thinkingVisible: boolean;
  ariaBusy: boolean;
  turnCompleteVisible: boolean;
  hasNewTurn: boolean;
  hasNewUserQuery: boolean;
  urlChanged: boolean;
  turnCount: number;
}

export type ProfileModePreference = "auto" | "user" | "isolated";

export interface OpenLoginOptions {
  waitForLoginSeconds?: number;
  force?: boolean;
  closeOnComplete?: boolean;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export interface BrowserDriverConfig {
  profileDir?: string;
  profileMode?: ProfileModePreference;
  profileName?: string;
  cdpUrl?: string;
  browserChannel?: string;
  executablePath?: string;
  headless?: boolean;
}

const LOGIN_COOKIE_FLUSH_MS = 1200;
const BACKGROUND_LOGIN_WATCH_MAX_MS = 10 * 60 * 1000;

/**
 * Manages the user's default Chromium browser (or persistent fallback profile) via
 * Playwright to automate https://gemini.google.com without any browser extension.
 * Runs headless by default; opens a visible window only for Google Sign-In and
 * closes it automatically as soon as authentication succeeds.
 */
export class GeminiBrowserDriver {
  private readonly explicitProfileDir?: string;
  private readonly isolatedProfileDir: string;
  private readonly profileModePref: ProfileModePreference;
  private readonly profileName: string;
  private readonly cdpUrl?: string;
  private readonly explicitChannel?: string;
  private readonly executablePath?: string;
  private readonly preferredHeadless: boolean;
  private headless: boolean;
  private readonly queue = new FifoQueue();

  private cdpBrowser: Browser | null = null;
  private sharedCdpFollower = false;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private lastConversationUrl: string | null = null;
  private activeProfileDir: string;
  private activeProfileMode: ActiveProfileMode;
  private profileFallbackReason: string | null = null;
  private activeChannel: string;
  private detectedDefault: DetectedDefaultBrowser | null;
  private bindingInstalledOnPage: WeakSet<Page> = new WeakSet();
  private activeObserverListener: ((event: ObserverEvent) => void) | null = null;
  private requestCounter = 0;

  private loginWatchTimer: ReturnType<typeof setInterval> | null = null;
  private loginWatchInFlight = false;
  private loginPending = false;
  private sessionAuthenticated = false;
  private lastLoginAt: string | null = null;
  private readonly loginCompleteListeners = new Set<(event: LoginCompleteEvent) => void>();

  constructor(config?: BrowserDriverConfig) {
    this.explicitProfileDir = config?.profileDir ?? process.env.GEMINI_PROFILE_DIR;
    this.isolatedProfileDir =
      this.explicitProfileDir ?? path.join(os.homedir(), ".gemini-web-mcp", "chrome-profile");

    const rawMode = (config?.profileMode ?? process.env.GEMINI_PROFILE_MODE ?? "auto").toLowerCase();
    this.profileModePref =
      rawMode === "user" || rawMode === "isolated" ? rawMode : "auto";

    this.profileName = config?.profileName ?? process.env.GEMINI_PROFILE_NAME ?? "Default";
    this.cdpUrl = config?.cdpUrl ?? process.env.GEMINI_CDP_URL;
    this.explicitChannel = config?.browserChannel ?? process.env.GEMINI_BROWSER_CHANNEL;
    this.executablePath = config?.executablePath ?? process.env.GEMINI_CHROME_PATH;

    // Headless is enabled by default so no visible browser window is needed during normal MCP operation.
    if (config?.headless !== undefined) {
      this.preferredHeadless = config.headless;
    } else if (process.env.GEMINI_HEADLESS !== undefined) {
      this.preferredHeadless = process.env.GEMINI_HEADLESS.toLowerCase() !== "false";
    } else {
      this.preferredHeadless = true;
    }
    this.headless = this.preferredHeadless;

    this.detectedDefault = detectDefaultBrowser();
    this.activeProfileDir = this.isolatedProfileDir;
    this.activeProfileMode = this.cdpUrl
      ? "cdp"
      : !this.explicitProfileDir &&
          this.profileModePref !== "isolated" &&
          this.detectedDefault?.userDataDir &&
          !this.detectedDefault.userProfileLocked
        ? "user"
        : "isolated";

    if (this.activeProfileMode === "user" && this.detectedDefault?.userDataDir) {
      this.activeProfileDir = this.detectedDefault.userDataDir;
    }

    this.activeChannel = this.cdpUrl
      ? "cdp"
      : this.executablePath
        ? "custom"
        : (this.explicitChannel ??
          (this.detectedDefault && !this.detectedDefault.isKnownNonChromium
            ? `default:${this.detectedDefault.name}`
            : "auto"));
  }

  public onLoginComplete(listener: (event: LoginCompleteEvent) => void): () => void {
    this.loginCompleteListeners.add(listener);
    return () => {
      this.loginCompleteListeners.delete(listener);
    };
  }

  private emitLoginComplete(event: LoginCompleteEvent): void {
    for (const listener of this.loginCompleteListeners) {
      try {
        listener(event);
      } catch (error) {
        log(`Login completion listener error: ${String(error)}`);
      }
    }
  }

  public async getStatus(options?: { launch?: boolean }): Promise<GeminiStatus> {
    if (options?.launch) {
      await this.ensurePage({ bringToFront: false });
    }

    const browserRunning = this.context !== null;
    const pageOpen = this.page !== null && !this.page.isClosed();

    let state: PageState | null = null;
    if (pageOpen && this.page) {
      try {
        state = await this.inspectPageState(this.page);
        if (state.loggedIn) {
          this.sessionAuthenticated = true;
        }
      } catch (error) {
        log(`Failed to inspect page state: ${String(error)}`);
      }
    }

    this.detectedDefault = detectDefaultBrowser();

    return {
      browserRunning,
      headless: this.headless,
      pageOpen,
      currentUrl: state?.currentUrl ?? null,
      loggedIn: state ? state.loggedIn : this.sessionAuthenticated,
      inputReady: state?.inputReady ?? false,
      loginPending: this.loginPending,
      lastLoginAt: this.lastLoginAt,
      verificationDetected: state?.verificationDetected ?? false,
      profileDir: this.activeProfileDir,
      profileMode: this.activeProfileMode,
      profileFallbackReason: this.profileFallbackReason,
      browserChannel: this.activeChannel,
      detectedDefaultBrowser: this.detectedDefault
        ? {
            name: this.detectedDefault.name,
            executablePath: this.detectedDefault.executablePath,
            chromiumCompatible: !this.detectedDefault.isKnownNonChromium,
            userDataDir: this.detectedDefault.userDataDir,
            userProfileLocked: this.detectedDefault.userProfileLocked,
          }
        : null,
      queue: this.queue.snapshot(),
    };
  }

  public async openLogin(
    waitOrOptions: number | OpenLoginOptions = 180,
    legacyForce = false,
  ): Promise<LoginResult> {
    const opts: OpenLoginOptions =
      typeof waitOrOptions === "number"
        ? { waitForLoginSeconds: waitOrOptions, force: legacyForce, closeOnComplete: true }
        : waitOrOptions;

    const waitForLoginSeconds = opts.waitForLoginSeconds ?? 180;
    const force = opts.force ?? false;
    const closeOnComplete = opts.closeOnComplete ?? true;

    return this.queue.enqueue(async () => {
      this.stopLoginWatcher();

      // If not forced and we already have an active browser session (or headless is preferred),
      // check whether the saved profile is already signed in before opening a visible window.
      if (!force && (!this.cdpBrowser || this.sharedCdpFollower)) {
        try {
          if (!this.context) {
            this.headless = this.preferredHeadless;
          }
          const checkPage = await this.ensurePage({
            bringToFront: false,
            initialUrl: GEMINI_APP_URL,
          });
          const preState = await this.safeInspectPageState(checkPage);
          if (preState && preState.loggedIn && preState.inputReady) {
            return await this.finalizeSuccessfulLogin(preState.currentUrl, {
              closeOnComplete: !this.headless && closeOnComplete,
              alreadySignedIn: true,
            });
          }
        } catch (error) {
          log(`Pre-login session check skipped: ${String(error)}`);
        }
      }

      // Login must happen in a visible window so the user can authenticate directly.
      if (this.context && (!this.cdpBrowser || this.sharedCdpFollower)) {
        log("Switching browser from headless/shared to visible mode for interactive Google sign-in.");
        await this.closeBrowserOnly();
      }
      this.headless = false;
      this.loginPending = true;

      const page = await this.ensurePage({
        bringToFront: true,
        initialUrl: GEMINI_SIGNIN_URL,
      });

      let state = (await this.safeInspectPageState(page)) ?? {
        currentUrl: page.url(),
        loggedIn: false,
        inputReady: false,
        verificationDetected: false,
      };

      // Always navigate directly to Google Sign-In for Gemini when signing in or forcing re-auth,
      // rather than sitting on Gemini's signed-out chat landing page.
      if (force || !state.loggedIn) {
        if (!state.currentUrl.startsWith("https://accounts.google.com")) {
          await page.goto(GEMINI_SIGNIN_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
          await this.sleep(1000);
          state = (await this.safeInspectPageState(page)) ?? {
            currentUrl: page.url(),
            loggedIn: false,
            inputReady: false,
            verificationDetected: false,
          };
        }
      }

      // If forced re-auth started on accounts.google.com, wait for it to finish signing in.
      const startedOnAuth = state.currentUrl.startsWith("https://accounts.google.com");
      let sawAuthPage = startedOnAuth;

      if ((!state.loggedIn || (force && sawAuthPage)) && waitForLoginSeconds > 0) {
        const deadline = Date.now() + waitForLoginSeconds * 1000;
        let lastProgressAt = 0;

        while (Date.now() < deadline) {
          if (opts.signal?.aborted) {
            log("Login tool wait aborted by client; continuing background login watcher.");
            break;
          }
          if (page.isClosed()) {
            this.loginPending = false;
            this.headless = this.preferredHeadless;
            throw new BridgeError("PAGE_CLOSED", "Browser window was closed during sign-in.");
          }

          await this.sleep(1000);

          const inspected = await this.safeInspectPageState(page);
          if (!inspected) {
            // Transient navigation/redirect during OAuth; keep polling.
            continue;
          }
          state = inspected;

          if (state.currentUrl.startsWith("https://accounts.google.com")) {
            sawAuthPage = true;
          }

          if (state.loggedIn && state.inputReady) {
            break;
          }

          if (opts.onProgress && Date.now() - lastProgressAt >= 5000) {
            lastProgressAt = Date.now();
            const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
            opts.onProgress(`Waiting for Google Sign-In to complete (${remaining}s remaining)...`);
          }
        }
      }

      if (state.loggedIn && state.inputReady) {
        return await this.finalizeSuccessfulLogin(state.currentUrl, {
          closeOnComplete,
          alreadySignedIn: false,
        });
      }

      // User hasn't finished yet (waitForLoginSeconds=0, timeout, or client signal abort):
      // keep watching in the background so the moment they finish, the browser closes
      // automatically and sends the login-complete signal to the MCP server.
      this.startBackgroundLoginWatcher(page, { closeOnComplete });

      const fallbackNote = this.profileFallbackReason
        ? ` Note: ${this.profileFallbackReason}`
        : "";

      return {
        loggedIn: state.loggedIn,
        inputReady: state.inputReady,
        browserClosed: false,
        headlessMode: this.preferredHeadless,
        loginPending: true,
        currentUrl: state.currentUrl,
        profileMode: this.activeProfileMode,
        profileDir: this.activeProfileDir,
        profileFallbackReason: this.profileFallbackReason,
        message: state.verificationDetected
          ? `A verification challenge is shown in the browser window. Complete it in the browser — once signed in, the window will close automatically and notify the MCP server.${fallbackNote}`
          : `Opened Google Sign-In (${state.currentUrl}). Sign in to your Google account in the browser window — as soon as login completes, the browser will close automatically and signal the MCP server.${fallbackNote}`,
      };
    });
  }

  private async finalizeSuccessfulLogin(
    currentUrl: string,
    options: { closeOnComplete: boolean; alreadySignedIn: boolean },
  ): Promise<LoginResult> {
    this.stopLoginWatcher();
    this.loginPending = false;
    this.sessionAuthenticated = true;
    this.lastLoginAt = new Date().toISOString();

    const shouldSyncUserSessionToIsolated =
      this.activeProfileMode === "user" && !this.cdpBrowser && this.context !== null;
    let userSessionCookies: Awaited<ReturnType<BrowserContext["cookies"]>> = [];

    if (shouldSyncUserSessionToIsolated && this.context) {
      try {
        userSessionCookies = await this.context.cookies([
          "https://gemini.google.com",
          "https://accounts.google.com",
          "https://google.com",
        ]);
      } catch (error) {
        log(`Could not read session cookies from user profile for headless sync: ${String(error)}`);
      }
    }

    let browserClosed = false;
    if (options.closeOnComplete && !this.cdpBrowser) {
      // Allow Chromium to flush auth cookies & storage cleanly to disk before closing.
      await this.sleep(LOGIN_COOKIE_FLUSH_MS);
      await this.closeBrowserOnly();
      browserClosed = true;
    } else if (this.headless && !this.cdpBrowser && this.activeProfileMode === "user") {
      await this.closeBrowserOnly();
      browserClosed = true;
    }

    // Restore headless mode for all subsequent MCP tool calls.
    this.headless = this.preferredHeadless;

    // If login occurred in the user's real browser profile, mirror the authenticated Gemini
    // cookies into the isolated profile in memory so headless background requests keep working
    // even after the user reopens their main browser (which locks User Data).
    if (shouldSyncUserSessionToIsolated && userSessionCookies.length > 0) {
      await this.syncCookiesToIsolatedProfile(userSessionCookies);
    }

    const message = options.alreadySignedIn
      ? browserClosed
        ? "Gemini Web is already signed in. Visible browser closed; MCP is ready in headless mode."
        : "Gemini Web is already signed in and ready in headless mode."
      : browserClosed
        ? "Google Sign-In completed! Browser window closed automatically; MCP is now ready to run headless in the background."
        : "Google Sign-In completed! Gemini Web is ready to receive prompts.";

    const event: LoginCompleteEvent = {
      event: "gemini_login_complete",
      loggedIn: true,
      browserClosed,
      headlessMode: this.preferredHeadless,
      currentUrl,
      profileMode: this.activeProfileMode,
      profileDir: this.activeProfileDir,
      completedAt: this.lastLoginAt,
      message,
    };

    log(message);
    this.emitLoginComplete(event);

    return {
      loggedIn: true,
      inputReady: true,
      browserClosed,
      headlessMode: this.preferredHeadless,
      loginPending: false,
      currentUrl,
      profileMode: this.activeProfileMode,
      profileDir: this.activeProfileDir,
      profileFallbackReason: this.profileFallbackReason,
      message,
    };
  }

  private startBackgroundLoginWatcher(
    page: Page,
    options: { closeOnComplete: boolean },
  ): void {
    this.stopLoginWatcher();
    this.loginPending = true;
    const deadline = Date.now() + BACKGROUND_LOGIN_WATCH_MAX_MS;

    log("Background login watcher started; will auto-close browser & signal MCP once signed in.");

    this.loginWatchTimer = setInterval(() => {
      if (this.loginWatchInFlight) return;

      if (!this.page || page.isClosed() || Date.now() > deadline) {
        this.stopLoginWatcher();
        this.loginPending = false;
        if (!this.context) {
          this.headless = this.preferredHeadless;
        }
        return;
      }

      this.loginWatchInFlight = true;
      void (async () => {
        try {
          const state = await this.safeInspectPageState(page);
          if (state && state.loggedIn && state.inputReady) {
            await this.finalizeSuccessfulLogin(state.currentUrl, {
              closeOnComplete: options.closeOnComplete,
              alreadySignedIn: false,
            });
          }
        } catch (error) {
          log(`Background login watcher poll error: ${String(error)}`);
        } finally {
          this.loginWatchInFlight = false;
        }
      })();
    }, 1500);
  }

  private stopLoginWatcher(): void {
    if (this.loginWatchTimer) {
      clearInterval(this.loginWatchTimer);
      this.loginWatchTimer = null;
    }
    this.loginWatchInFlight = false;
  }

  private async safeInspectPageState(page: Page): Promise<PageState | null> {
    if (page.isClosed()) return null;
    try {
      return await this.inspectPageState(page);
    } catch {
      return null;
    }
  }

  private async ensureHeadlessForAutomation(): Promise<void> {
    if (this.cdpBrowser) return;

    // If a visible login browser is still open when a prompt/newChat arrives:
    // check if the user already finished signing in. If so, close it and switch to headless.
    if (!this.headless && this.preferredHeadless && this.context) {
      const state = this.page ? await this.safeInspectPageState(this.page) : null;
      if (state?.loggedIn && state.inputReady) {
        await this.finalizeSuccessfulLogin(state.currentUrl, {
          closeOnComplete: true,
          alreadySignedIn: false,
        });
      } else {
        throw new BridgeError(
          "AUTH_REQUIRED",
          "Google Sign-In is still open in the visible browser window. Please finish signing in — once completed, the browser will close automatically and headless requests will succeed.",
        );
      }
    }

    this.headless = this.preferredHeadless;
  }

  private async syncCookiesToIsolatedProfile(
    cookies: Awaited<ReturnType<BrowserContext["cookies"]>>,
  ): Promise<void> {
    if (cookies.length === 0) return;

    const prevMode = this.activeProfileMode;
    const prevDir = this.activeProfileDir;
    const prevChannel = this.activeChannel;
    let tempCtx: BrowserContext | null = null;

    try {
      fs.mkdirSync(this.isolatedProfileDir, { recursive: true });
      const executablePath =
        this.executablePath ??
        (this.detectedDefault && !this.detectedDefault.isKnownNonChromium
          ? this.detectedDefault.executablePath
          : undefined);

      tempCtx = await chromium.launchPersistentContext(this.isolatedProfileDir, {
        headless: true,
        viewport: { width: 1280, height: 800 },
        ignoreDefaultArgs: ["--enable-automation"],
        args: [
          "--disable-blink-features=AutomationControlled",
          "--no-first-run",
          "--no-default-browser-check",
        ],
        ...(executablePath ? { executablePath } : this.explicitChannel ? { channel: this.explicitChannel } : {}),
      });

      await tempCtx.addCookies(cookies);
      await this.sleep(400);
      log(
        `Synced ${cookies.length} authenticated Gemini session cookies into headless profile (${this.isolatedProfileDir}).`,
      );
    } catch (error) {
      log(`Failed to sync session cookies into isolated headless profile: ${String(error)}`);
    } finally {
      if (tempCtx) {
        await tempCtx.close().catch(() => {});
      }
      this.activeProfileMode = prevMode;
      this.activeProfileDir = prevDir;
      this.activeChannel = prevChannel;
    }
  }

  private async releaseUserProfileIfNeeded(): Promise<void> {
    // When running headless on the user's real browser profile (User Data),
    // close the headless browser after each operation so we never leave the user's
    // real browser profile locked when idle.
    if (this.headless && !this.cdpBrowser && this.activeProfileMode === "user") {
      await this.closeBrowserOnly();
    }
  }

  public async newChat(signal?: AbortSignal): Promise<{ url: string; ready: boolean }> {
    return this.queue.enqueue(
      async () => {
        await this.ensureHeadlessForAutomation();
        try {
          const page = await this.ensurePage({ bringToFront: false });
          await this.assertReadyForPrompts(page);
          await this.performNewChat(page);
          const url = page.url();
          if (url.startsWith("https://gemini.google.com/app")) {
            this.lastConversationUrl = url;
          }
          return { url, ready: true };
        } finally {
          await this.releaseUserProfileIfNeeded();
        }
      },
      { signal },
    );
  }

  public async uploadFiles(
    files: string[],
    options?: { newChat?: boolean; signal?: AbortSignal },
  ): Promise<UploadFilesResult> {
    const resolvedFiles = this.validateLocalFiles(files);

    return this.queue.enqueue(
      async () => {
        await this.ensureHeadlessForAutomation();
        const page = await this.ensurePage({ bringToFront: false });
        await this.assertReadyForPrompts(page);

        if (options?.newChat) {
          await this.performNewChat(page);
        }

        await this.attachFilesToPage(page, resolvedFiles);

        return {
          uploaded: resolvedFiles,
          count: resolvedFiles.length,
          url: page.url(),
          message: `Attached ${resolvedFiles.length} file(s) to the active Gemini Web prompt.`,
        };
      },
      { signal: options?.signal },
    );
  }

  public async ask(options: AskGeminiOptions): Promise<AskGeminiResult> {
    const requestId = `req_${Date.now()}_${++this.requestCounter}`;
    const timeoutMs = options.timeoutMs ?? 120_000;
    const formattedPrompt = this.formatPrompt(options.prompt, options.system);
    const resolvedFiles =
      options.files && options.files.length > 0
        ? this.validateLocalFiles(options.files)
        : [];

    return this.queue.enqueue(
      async () => {
        await this.ensureHeadlessForAutomation();
        try {
          const startedAt = Date.now();
          const page = await this.ensurePage({ bringToFront: false });
          await this.assertReadyForPrompts(page);

          if (options.newChat) {
            await this.performNewChat(page);
          }

          if (resolvedFiles.length > 0) {
            await this.attachFilesToPage(page, resolvedFiles);
          }

          const baseline = await this.captureTurnBaseline(page);
          await this.injectPromptAndSend(page, formattedPrompt);

          const text = await this.watchResponse({
            page,
            requestId,
            initialTurnCount: baseline.turnCount,
            initialUserQueryCount: baseline.userQueryCount,
            initialUrl: baseline.url,
            initialLastTurnText: baseline.lastTurnText,
            timeoutMs,
            signal: options.signal,
            onChunk: options.onChunk,
          });

          const url = page.url();
          if (url.startsWith("https://gemini.google.com/app")) {
            this.lastConversationUrl = url;
          }

          return {
            text,
            durationMs: Date.now() - startedAt,
            url,
            ...(resolvedFiles.length > 0 ? { uploadedFiles: resolvedFiles } : {}),
          };
        } finally {
          await this.releaseUserProfileIfNeeded();
        }
      },
      { id: requestId, signal: options.signal },
    );
  }

  public async close(): Promise<void> {
    this.stopLoginWatcher();
    this.loginPending = false;
    await this.closeBrowserOnly();
  }

  private async closeBrowserOnly(): Promise<void> {
    this.activeObserverListener = null;
    if (this.cdpBrowser) {
      // Disconnect cleanly from a CDP / shared browser without killing other sessions' windows.
      // When acting as a shared-browser follower, close ONLY our dedicated tab first.
      const ownPage = this.sharedCdpFollower ? this.page : null;
      const browser = this.cdpBrowser;
      this.cdpBrowser = null;
      this.sharedCdpFollower = false;
      this.context = null;
      this.page = null;
      if (ownPage && !ownPage.isClosed()) {
        await ownPage.close().catch(() => {});
      }
      try {
        await browser.close();
      } catch (error) {
        log(`Error disconnecting CDP browser: ${String(error)}`);
      }
      return;
    }

    if (this.context) {
      const ctx = this.context;
      this.context = null;
      this.page = null;
      this.sharedCdpFollower = false;
      try {
        await ctx.close();
      } catch (error) {
        log(`Error closing browser context: ${String(error)}`);
      }
    }
  }

  private async gotoWithRetry(page: Page, url: string, timeout: number): Promise<void> {
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout });
        return;
      } catch (error) {
        lastError = error;
        const msg = String(error);
        if (attempt < 2 && /ERR_ABORTED|interrupted by another navigation/i.test(msg)) {
          log(`Navigation to ${url} aborted during startup; retrying (${attempt}/2)...`);
          await this.sleep(600);
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  private formatPrompt(prompt: string, system?: string): string {
    const trimmedPrompt = prompt.trim();
    const trimmedSystem = system?.trim();
    if (!trimmedSystem) {
      return trimmedPrompt;
    }
    return `[System Instructions]\n${trimmedSystem}\n\n[User Request]\n${trimmedPrompt}`;
  }

  private async ensurePage(options: { bringToFront: boolean; initialUrl?: string }): Promise<Page> {
    if (!this.context) {
      this.context = await this.launchPersistentBrowser();
      const handleDisconnect = () => {
        log("Browser context closed/disconnected.");
        this.cdpBrowser = null;
        this.sharedCdpFollower = false;
        this.context = null;
        this.page = null;
        if (this.loginPending) {
          this.stopLoginWatcher();
          this.loginPending = false;
          this.headless = this.preferredHeadless;
        }
      };
      this.context.on("close", handleDisconnect);
      this.cdpBrowser?.on("disconnected", handleDisconnect);
    }

    if (!this.page || this.page.isClosed()) {
      if (this.sharedCdpFollower) {
        // Each follower MCP thread gets its own isolated tab inside the shared headless browser
        // so concurrent threads never collide or overwrite each other's Gemini conversations.
        this.page = await this.context.newPage();
      } else {
        const existingPages = this.context.pages().filter((p) => !p.isClosed());
        const geminiTab = existingPages.find((p) => p.url().startsWith("https://gemini.google.com"));
        this.page = geminiTab ?? existingPages[0] ?? (await this.context.newPage());
      }

      this.page.on("close", () => {
        log("Gemini page tab closed.");
        this.page = null;
      });
    }

    const currentUrl = this.page.url();
    const targetUrl = options.initialUrl ?? this.lastConversationUrl ?? GEMINI_APP_URL;
    if (
      !currentUrl.startsWith("https://gemini.google.com") &&
      !currentUrl.startsWith("https://accounts.google.com")
    ) {
      await this.gotoWithRetry(this.page, targetUrl, 45_000);
      await this.page.waitForLoadState("load", { timeout: 10_000 }).catch(() => {});
      await this.sleep(1000);
    }

    if (!this.bindingInstalledOnPage.has(this.page)) {
      await this.page.exposeFunction("__geminiMcpEmit", (event: ObserverEvent) => {
        this.activeObserverListener?.(event);
      });
      this.bindingInstalledOnPage.add(this.page);
    }

    if (options.bringToFront) {
      await this.page.bringToFront().catch(() => {});
    }

    return this.page;
  }

  private async withCrossProcessLaunchLock<T>(fn: () => Promise<T>): Promise<T> {
    const parentDir = path.dirname(this.isolatedProfileDir);
    fs.mkdirSync(parentDir, { recursive: true });
    const lockPath = `${this.isolatedProfileDir}.mcp-launch.lock`;
    const deadline = Date.now() + 12_000;
    let acquired = false;

    while (Date.now() < deadline) {
      try {
        const fd = fs.openSync(lockPath, "wx");
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
        fs.closeSync(fd);
        acquired = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") {
          break;
        }
        // Clean up stale launch lock if older than 20s or owning PID exited.
        try {
          const stat = fs.statSync(lockPath);
          let stale = Date.now() - stat.mtimeMs > 20_000;
          if (!stale) {
            const raw = fs.readFileSync(lockPath, "utf8");
            const parsed = JSON.parse(raw) as { pid?: number };
            if (parsed.pid && parsed.pid > 0) {
              try {
                process.kill(parsed.pid, 0);
              } catch {
                stale = true;
              }
            }
          }
          if (stale) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {
          // Lock disappeared or unreadable; retry.
        }
        await this.sleep(200);
      }
    }

    try {
      return await fn();
    } finally {
      if (acquired) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Ignore cleanup errors.
        }
      }
    }
  }

  private async tryConnectToSharedIsolatedBrowser(): Promise<BrowserContext | null> {
    const activePortFile = path.join(this.isolatedProfileDir, "DevToolsActivePort");
    if (!fs.existsSync(activePortFile)) {
      return null;
    }

    let port = 0;
    try {
      const content = fs.readFileSync(activePortFile, "utf8").trim();
      const firstLine = content.split(/\r?\n/)[0]?.trim();
      port = Number(firstLine);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        return null;
      }
    } catch {
      return null;
    }

    // Verify the local CDP endpoint is actually alive before attempting Playwright attach.
    const endpoint = `http://127.0.0.1:${port}`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      const res = await fetch(`${endpoint}/json/version`, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) return null;
    } catch {
      return null;
    }

    try {
      log(`Attaching to already-running shared Gemini MCP browser via local CDP (${endpoint}).`);
      const browser = await chromium.connectOverCDP(endpoint);
      const ctx = browser.contexts()[0] ?? (await browser.newContext({ viewport: { width: 1280, height: 800 } }));
      this.cdpBrowser = browser;
      this.sharedCdpFollower = true;
      this.activeProfileMode = "shared";
      this.activeProfileDir = this.isolatedProfileDir;
      this.activeChannel = "shared-cdp";
      return ctx;
    } catch (error) {
      log(`Shared browser CDP attach at ${endpoint} failed: ${String(error)}`);
      return null;
    }
  }

  private async launchPersistentBrowser(): Promise<BrowserContext> {
    this.profileFallbackReason = null;
    this.sharedCdpFollower = false;

    // 0. If user explicitly supplied a CDP endpoint (e.g. http://127.0.0.1:9222),
    // attach directly to their running browser and real profile.
    if (this.cdpUrl) {
      try {
        log(`Connecting to user's running browser via CDP: ${this.cdpUrl}`);
        const browser = await chromium.connectOverCDP(this.cdpUrl);
        this.cdpBrowser = browser;
        this.sharedCdpFollower = false;
        this.activeProfileMode = "cdp";
        this.activeProfileDir = this.cdpUrl;
        this.activeChannel = "cdp";
        const ctx = browser.contexts()[0] ?? (await browser.newContext({ viewport: null }));
        return ctx;
      } catch (error) {
        throw new BridgeError(
          "BROWSER_LAUNCH_FAILED",
          `Failed to connect via GEMINI_CDP_URL (${this.cdpUrl}). Start your browser with --remote-debugging-port=9222 or unset GEMINI_CDP_URL. Details: ${String(error)}`,
          { cause: error },
        );
      }
    }

    const baseArgs = [
      "--disable-blink-features=AutomationControlled",
      "--no-first-run",
      "--no-default-browser-check",
      ...(this.headless ? ["--window-size=1280,800"] : []),
    ];

    const isolatedSharedArgs = this.headless
      ? ["--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1"]
      : [];

    const headlessUserAgent =
      process.platform === "darwin"
        ? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
        : process.platform === "linux"
          ? "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
          : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

    const makeOptions = (extraArgs: string[] = []) => ({
      headless: this.headless,
      viewport: this.headless ? { width: 1280, height: 800 } : (null as null),
      ...(this.headless ? { userAgent: headlessUserAgent } : {}),
      ignoreDefaultArgs: ["--enable-automation"],
      args: [...baseArgs, ...extraArgs],
    });

    // Helper: ensure the isolated profile is either attached via shared CDP or free to launch.
    const resolveSharedOrCheckIsolatedLock = async (): Promise<BrowserContext | null> => {
      if (!isProfileDirLocked(this.isolatedProfileDir)) {
        return null;
      }

      if (this.headless) {
        const sharedCtx = await this.tryConnectToSharedIsolatedBrowser();
        if (sharedCtx) {
          return sharedCtx;
        }
      }

      // Brief wait in case another instance is finishing login auto-close or shutting down.
      const waitDeadline = Date.now() + 3_000;
      while (Date.now() < waitDeadline) {
        await this.sleep(400);
        if (!isProfileDirLocked(this.isolatedProfileDir)) {
          return null;
        }
        if (this.headless) {
          const sharedCtx = await this.tryConnectToSharedIsolatedBrowser();
          if (sharedCtx) {
            return sharedCtx;
          }
        }
      }

      throw new BridgeError(
        "PROFILE_LOCKED",
        `The Gemini MCP profile (${this.isolatedProfileDir}) is locked by another running browser instance that does not expose local CDP sharing (likely an older gemini-web-mcp process or an open gemini_login window). Wait for login to finish or close/restart the older gemini-web-mcp process; updated instances share one headless browser automatically across all threads.`,
      );
    };

    return this.withCrossProcessLaunchLock(async () => {
      if (this.executablePath) {
        fs.mkdirSync(this.isolatedProfileDir, { recursive: true });
        const shared = await resolveSharedOrCheckIsolatedLock();
        if (shared) return shared;
        try {
          log(`Launching browser from custom path: ${this.executablePath}`);
          this.activeChannel = "custom";
          this.activeProfileMode = "isolated";
          this.activeProfileDir = this.isolatedProfileDir;
          return await chromium.launchPersistentContext(this.isolatedProfileDir, {
            ...makeOptions(isolatedSharedArgs),
            executablePath: this.executablePath,
          });
        } catch (error) {
          throw new BridgeError(
            "BROWSER_LAUNCH_FAILED",
            `Failed to launch browser at GEMINI_CHROME_PATH (${this.executablePath}): ${String(error)}`,
            { cause: error },
          );
        }
      }

      let lastError: unknown = null;

      // 1. Prefer the user's OS default browser (and real user profile when unlocked & allowed).
      if (!this.explicitChannel) {
        this.detectedDefault = detectDefaultBrowser();
        if (this.detectedDefault) {
          if (this.detectedDefault.isKnownNonChromium) {
            log(
              `OS default browser "${this.detectedDefault.name}" is not Chromium-based; falling back to installed Chromium browsers.`,
            );
          } else {
            const wantUserProfile =
              !this.explicitProfileDir && this.profileModePref !== "isolated";

            if (wantUserProfile && this.detectedDefault.userDataDir) {
              if (this.detectedDefault.userProfileLocked) {
                const reason = `${this.detectedDefault.name} is currently open and locking its User Data folder (${this.detectedDefault.userDataDir}). Close ${this.detectedDefault.name} first to reuse its real profile directly, or launch it with --remote-debugging-port=9222 and set GEMINI_CDP_URL=http://127.0.0.1:9222.`;
                if (this.profileModePref === "user") {
                  throw new BridgeError("BROWSER_LAUNCH_FAILED", reason);
                }
                this.profileFallbackReason = `${reason} Using dedicated persistent profile instead.`;
                log(this.profileFallbackReason);
              } else {
                try {
                  log(
                    `Launching user's default browser "${this.detectedDefault.name}" with real profile: ${this.detectedDefault.userDataDir} (--profile-directory=${this.profileName})`,
                  );
                  const ctx = await chromium.launchPersistentContext(
                    this.detectedDefault.userDataDir,
                    {
                      ...makeOptions([`--profile-directory=${this.profileName}`]),
                      executablePath: this.detectedDefault.executablePath,
                    },
                  );
                  this.activeChannel = `default:${this.detectedDefault.name}`;
                  this.activeProfileMode = "user";
                  this.activeProfileDir = this.detectedDefault.userDataDir;
                  return ctx;
                } catch (error) {
                  lastError = error;
                  const reason = `${this.detectedDefault.name} refused remote debugging on its default User Data folder (${String(error)}).`;
                  if (this.profileModePref === "user") {
                    throw new BridgeError("BROWSER_LAUNCH_FAILED", reason, { cause: error });
                  }
                  this.profileFallbackReason = `${reason} Falling back to dedicated persistent profile (${this.isolatedProfileDir}).`;
                  log(this.profileFallbackReason);
                }
              }
            }

            // Before launching isolated profile, attach if another MCP thread already owns it.
            fs.mkdirSync(this.isolatedProfileDir, { recursive: true });
            const shared = await resolveSharedOrCheckIsolatedLock();
            if (shared) return shared;

            // Launch the user's default browser with the dedicated persistent profile.
            try {
              log(
                `Launching user's default browser "${this.detectedDefault.name}" (${this.detectedDefault.executablePath}) with profile: ${this.isolatedProfileDir}`,
              );
              const ctx = await chromium.launchPersistentContext(this.isolatedProfileDir, {
                ...makeOptions(isolatedSharedArgs),
                executablePath: this.detectedDefault.executablePath,
              });
              this.activeChannel = `default:${this.detectedDefault.name}`;
              this.activeProfileMode = "isolated";
              this.activeProfileDir = this.isolatedProfileDir;
              return ctx;
            } catch (error) {
              lastError = error;
              log(
                `Default browser "${this.detectedDefault.name}" failed to launch via Playwright (${String(error)}); trying fallbacks.`,
              );
            }
          }
        }
      }

      fs.mkdirSync(this.isolatedProfileDir, { recursive: true });
      const shared = await resolveSharedOrCheckIsolatedLock();
      if (shared) return shared;

      // 2. Try explicit channel (if provided) or standard Chromium Playwright channels.
      const channelsToTry = this.explicitChannel
        ? [this.explicitChannel]
        : ["chrome", "msedge", "chrome-beta"];

      for (const channel of channelsToTry) {
        try {
          log(`Launching persistent ${channel} context (profile: ${this.isolatedProfileDir})`);
          const ctx = await chromium.launchPersistentContext(this.isolatedProfileDir, {
            ...makeOptions(isolatedSharedArgs),
            channel,
          });
          this.activeChannel = channel;
          this.activeProfileMode = "isolated";
          this.activeProfileDir = this.isolatedProfileDir;
          return ctx;
        } catch (error) {
          lastError = error;
          log(`Channel "${channel}" unavailable: ${String(error)}`);
        }
      }

      // 3. Fallback: scan common OS browser binaries (Chrome, Chromium, Brave, Edge) when no channel matched.
      if (!this.explicitChannel) {
        for (const candidatePath of this.getCommonBrowserPaths()) {
          if (!fs.existsSync(candidatePath)) continue;
          try {
            log(`Launching persistent browser at detected path: ${candidatePath}`);
            const ctx = await chromium.launchPersistentContext(this.isolatedProfileDir, {
              ...makeOptions(isolatedSharedArgs),
              executablePath: candidatePath,
            });
            this.activeChannel = path.basename(candidatePath);
            this.activeProfileMode = "isolated";
            this.activeProfileDir = this.isolatedProfileDir;
            return ctx;
          } catch (error) {
            lastError = error;
            log(`Detected binary "${candidatePath}" failed: ${String(error)}`);
          }
        }
      }

      throw new BridgeError(
        "BROWSER_LAUNCH_FAILED",
        `Could not find or launch a Chromium-based browser (${channelsToTry.join(", ")}). Install Google Chrome, Microsoft Edge, Brave, or Chromium — or set GEMINI_CHROME_PATH. Details: ${String(lastError)}`,
        { cause: lastError },
      );
    });
  }

  private getCommonBrowserPaths(): string[] {
    if (process.platform === "win32") {
      const roots = [
        process.env.PROGRAMFILES,
        process.env["PROGRAMFILES(X86)"],
        process.env.LOCALAPPDATA,
      ].filter((v): v is string => Boolean(v));
      const relPaths = [
        "Google\\Chrome\\Application\\chrome.exe",
        "Microsoft\\Edge\\Application\\msedge.exe",
        "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
        "Chromium\\Application\\chrome.exe",
      ];
      return roots.flatMap((root) => relPaths.map((rel) => path.join(root, rel)));
    }

    if (process.platform === "darwin") {
      return [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
      ];
    }

    return [
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/brave-browser",
      "/usr/bin/microsoft-edge",
      "/snap/bin/chromium",
    ];
  }

  private async inspectPageState(page: Page): Promise<PageState> {
    const currentUrl = page.url();

    const domState = await page.evaluate(
      ({ inputSelectors, signedOutSelectors, signedInSelectors }) => {
        const isVisible = (el: Element | null): boolean => {
          if (!el) return false;
          const htmlEl = el as HTMLElement;
          const style = window.getComputedStyle(htmlEl);
          if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
            return false;
          }
          const rect = htmlEl.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const inputReady = inputSelectors.some((sel) => {
          const matches = document.querySelectorAll(sel);
          return Array.from(matches).some((el) => isVisible(el));
        });

        const selectorSignedOut = signedOutSelectors.some((sel) => {
          const matches = document.querySelectorAll(sel);
          return Array.from(matches).some((el) => isVisible(el));
        });

        // Also detect plain-text "Sign in" / "تسجيل الدخول" buttons shown on Gemini's signed-out chat page.
        const textSignedOut = Array.from(document.querySelectorAll("a, button")).some((el) => {
          if (!isVisible(el)) return false;
          const txt = (el.textContent ?? "").trim().toLowerCase();
          return txt === "sign in" || txt === "log in" || txt === "تسجيل الدخول";
        });

        const signedInVisible = signedInSelectors.some((sel) => {
          const matches = document.querySelectorAll(sel);
          return Array.from(matches).some((el) => isVisible(el));
        });

        const verificationDetected = Boolean(
          document.querySelector(
            'iframe[src*="recaptcha"], iframe[src*="turnstile"], iframe[src*="hcaptcha"], form#challenge-form',
          ),
        );

        return {
          inputReady,
          signedOutVisible: selectorSignedOut || textSignedOut,
          signedInVisible,
          verificationDetected,
        };
      },
      {
        inputSelectors: [...SELECTORS.input],
        signedOutSelectors: [...SELECTORS.signedOutIndicators],
        signedInSelectors: [...SELECTORS.signedInIndicators],
      },
    );

    const onGoogleAuth = currentUrl.startsWith("https://accounts.google.com");
    const onGemini = currentUrl.startsWith("https://gemini.google.com");
    const loggedIn =
      onGemini &&
      !onGoogleAuth &&
      !domState.signedOutVisible &&
      (domState.signedInVisible || domState.inputReady);

    return {
      currentUrl,
      loggedIn,
      inputReady: onGemini && domState.inputReady,
      verificationDetected: domState.verificationDetected,
    };
  }

  private async assertReadyForPrompts(page: Page): Promise<void> {
    const allowSignedOut = process.env.GEMINI_ALLOW_SIGNED_OUT === "true";

    // Allow brief time for SPA hydration if page just loaded.
    const deadline = Date.now() + 8_000;
    let state = await this.inspectPageState(page);

    while (
      (!state.inputReady || (!allowSignedOut && !state.loggedIn)) &&
      !state.verificationDetected &&
      Date.now() < deadline
    ) {
      if (state.currentUrl.startsWith("https://accounts.google.com")) {
        break;
      }
      await this.sleep(400);
      state = await this.inspectPageState(page);
    }

    if (state.verificationDetected) {
      throw new BridgeError(
        "VERIFICATION_REQUIRED",
        "Google requested human verification/CAPTCHA in the browser window. Please complete it directly in the browser and retry.",
      );
    }

    if (!state.inputReady || (!allowSignedOut && !state.loggedIn)) {
      throw new BridgeError(
        "AUTH_REQUIRED",
        `Gemini Web is not signed in (current URL: ${state.currentUrl}). Run the gemini_login tool to open the Google Sign-In page and sign in to your account.`,
      );
    }
  }

  private async performNewChat(page: Page): Promise<void> {
    const isFreshAppPage = async (): Promise<boolean> => {
      const url = page.url();
      const onBareApp = /^https:\/\/gemini\.google\.com\/app\/?(?:[?#].*)?$/i.test(url);
      if (!onBareApp) return false;
      const turns = await this.countResponseTurns(page).catch(() => -1);
      return turns === 0;
    };

    if (await isFreshAppPage()) {
      await this.assertReadyForPrompts(page);
      return;
    }

    const clicked = await page.evaluate((newChatSelectors) => {
      for (const sel of newChatSelectors) {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (el) {
          const rect = el.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            el.click();
            return true;
          }
        }
      }
      return false;
    }, [...SELECTORS.newChatButton]);

    let cleared = false;
    if (clicked) {
      // Wait for Gemini's SPA router to actually reset to /app and unmount old turns.
      const clearDeadline = Date.now() + 4_500;
      while (Date.now() < clearDeadline) {
        await this.sleep(250);
        if (await isFreshAppPage()) {
          cleared = true;
          break;
        }
      }
    }

    if (!cleared) {
      await this.gotoWithRetry(page, GEMINI_APP_URL, 30_000);
      await page.waitForLoadState("load", { timeout: 10_000 }).catch(() => {});
      await this.sleep(800);
    }

    await this.assertReadyForPrompts(page);
  }

  private validateLocalFiles(files: string[]): string[] {
    if (!Array.isArray(files) || files.length === 0) {
      throw new BridgeError("FILE_UPLOAD_FAILED", "No file paths were provided.");
    }

    const resolved: string[] = [];
    for (const rawPath of files) {
      const trimmed = rawPath.trim();
      if (!trimmed) {
        throw new BridgeError("FILE_UPLOAD_FAILED", "File path cannot be empty.");
      }

      const fullPath = path.resolve(trimmed);
      if (!fs.existsSync(fullPath)) {
        throw new BridgeError(
          "FILE_UPLOAD_FAILED",
          `File not found: ${fullPath}`,
        );
      }

      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) {
        throw new BridgeError(
          "FILE_UPLOAD_FAILED",
          `Path is not a regular file (directories cannot be uploaded): ${fullPath}`,
        );
      }

      try {
        fs.accessSync(fullPath, fs.constants.R_OK);
      } catch (error) {
        throw new BridgeError(
          "FILE_UPLOAD_FAILED",
          `File is not readable: ${fullPath}`,
          { cause: error },
        );
      }

      resolved.push(fullPath);
    }

    return resolved;
  }

  private async countAttachmentPreviews(page: Page): Promise<number> {
    return page.evaluate((previewSelectors) => {
      const matched = new Set<Element>();
      for (const sel of previewSelectors) {
        for (const el of Array.from(document.querySelectorAll(sel))) {
          const rect = (el as HTMLElement).getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            matched.add(el);
          }
        }
      }
      return matched.size;
    }, [...SELECTORS.attachmentPreview]);
  }

  private async attachFilesToPage(page: Page, filePaths: string[]): Promise<void> {
    const initialPreviews = await this.countAttachmentPreviews(page);
    let attached = false;

    // 1. Open Gemini's Upload & tools menu so upload controls and <input type="file"> mount.
    let menuOpened = false;
    for (const sel of SELECTORS.uploadMenuButton) {
      const btn = page.locator(sel).first();
      if ((await btn.count()) > 0 && (await btn.isVisible().catch(() => false))) {
        await btn.click({ timeout: 5_000 }).catch(() => {});
        menuOpened = true;
        await this.sleep(450);
        break;
      }
    }

    // 2. Primary strategy: click the "Upload files" menu item and intercept Playwright's filechooser.
    if (menuOpened) {
      for (const sel of SELECTORS.uploadFilesMenuItem) {
        const item = page.locator(sel).first();
        if ((await item.count()) > 0 && (await item.isVisible().catch(() => false))) {
          try {
            const [fileChooser] = await Promise.all([
              page.waitForEvent("filechooser", { timeout: 6_000 }),
              item.click({ timeout: 5_000 }),
            ]);
            await fileChooser.setFiles(filePaths);
            attached = true;
            log(`Attached ${filePaths.length} file(s) via Gemini upload filechooser.`);
            break;
          } catch (error) {
            log(`Filechooser attempt via "${sel}" fell back: ${String(error)}`);
          }
        }
      }
    }

    // 3. Fallback strategy: set files directly on Gemini's mounted <input type="file"> element(s).
    if (!attached) {
      const mediaExt = /\.(png|jpe?g|webp|gif|bmp|svg|avif|heic|mp4|mov|webm|mkv|avi)$/i;
      const mediaFiles = filePaths.filter((f) => mediaExt.test(f));
      const otherFiles = filePaths.filter((f) => !mediaExt.test(f));

      const imageInput = page.locator('input[type="file"][accept*="image" i]').first();
      const docInput = page.locator('input[type="file"]:not([accept*="image" i])').first();
      const anyInput = page.locator('input[type="file"]').first();

      const hasImageInput = (await imageInput.count()) > 0;
      const hasDocInput = (await docInput.count()) > 0;

      if (hasImageInput && hasDocInput && (mediaFiles.length > 0 || otherFiles.length > 0)) {
        if (mediaFiles.length > 0) {
          await imageInput.setInputFiles(mediaFiles);
          attached = true;
        }
        if (otherFiles.length > 0) {
          await docInput.setInputFiles(otherFiles);
          attached = true;
        }
        log(`Attached ${filePaths.length} file(s) via split media/document file inputs.`);
      } else if ((await anyInput.count()) > 0) {
        await anyInput.setInputFiles(filePaths);
        attached = true;
        log(`Attached ${filePaths.length} file(s) via direct <input type="file">.`);
      }

      // Close any open overlay menu left behind after direct input injection.
      const backdrop = page.locator(".cdk-overlay-backdrop").first();
      if ((await backdrop.count()) > 0 && (await backdrop.isVisible().catch(() => false))) {
        await page.keyboard.press("Escape").catch(() => {});
        await this.sleep(200);
      }
    }

    if (!attached) {
      throw new BridgeError(
        "FILE_UPLOAD_FAILED",
        "Could not locate Gemini's file upload button or <input type=\"file\">. Ensure you are signed in to Gemini Web (signed-out sessions restrict file uploads) or update SELECTORS.uploadMenuButton in src/selectors.ts.",
      );
    }

    // 4. Wait for Gemini to finish uploading & processing attachments.
    await this.waitForUploadsToSettle(page, initialPreviews, filePaths.length);
  }

  private async waitForUploadsToSettle(
    page: Page,
    initialPreviews: number,
    expectedAddedCount: number,
  ): Promise<void> {
    const deadline = Date.now() + 30_000;
    const minWaitUntil = Date.now() + 800;
    let sawProgress = false;
    let stableNoProgressSince: number | null = null;

    while (Date.now() < deadline) {
      const status = await page.evaluate(
        ({ previewSelectors, progressSelectors }) => {
          const isVisible = (el: Element): boolean => {
            const htmlEl = el as HTMLElement;
            const style = window.getComputedStyle(htmlEl);
            if (
              style.display === "none" ||
              style.visibility === "hidden" ||
              style.opacity === "0"
            ) {
              return false;
            }
            const rect = htmlEl.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          };

          const previews = new Set<Element>();
          for (const sel of previewSelectors) {
            for (const el of Array.from(document.querySelectorAll(sel))) {
              if (isVisible(el)) previews.add(el);
            }
          }

          let uploading = false;
          for (const sel of progressSelectors) {
            for (const el of Array.from(document.querySelectorAll(sel))) {
              if (isVisible(el)) {
                uploading = true;
                break;
              }
            }
            if (uploading) break;
          }

          const alertEl = document.querySelector(
            '.mat-mdc-snack-bar-label, [role="alert"], .cdk-overlay-container [role="status"]',
          );
          const alertText =
            alertEl && isVisible(alertEl) ? (alertEl.textContent ?? "").trim() : "";

          return { previewCount: previews.size, uploading, alertText };
        },
        {
          previewSelectors: [...SELECTORS.attachmentPreview],
          progressSelectors: [...SELECTORS.uploadProgress],
        },
      );

      if (
        status.alertText &&
        /(unsupported|couldn't upload|could not upload|failed to upload|too large|exceeds|limit|sign in)/i.test(
          status.alertText,
        )
      ) {
        throw new BridgeError(
          "FILE_UPLOAD_FAILED",
          `Gemini rejected the file upload: ${status.alertText}`,
        );
      }

      if (status.uploading) {
        sawProgress = true;
        stableNoProgressSince = null;
      } else {
        const previewsAdded = status.previewCount - initialPreviews;
        const readyByPreviews = previewsAdded >= expectedAddedCount || (sawProgress && previewsAdded > 0);
        if (readyByPreviews && Date.now() >= minWaitUntil) {
          await this.sleep(400);
          return;
        }
        if (stableNoProgressSince === null) {
          stableNoProgressSince = Date.now();
        }
        // If Gemini's preview selector changed, still allow upload to proceed once quiet for 2.5s.
        if (Date.now() - stableNoProgressSince >= 2500 && Date.now() >= minWaitUntil) {
          return;
        }
      }

      await this.sleep(300);
    }
  }

  private async captureTurnBaseline(page: Page): Promise<{
    turnCount: number;
    userQueryCount: number;
    url: string;
    lastTurnText: string;
  }> {
    return page.evaluate(
      ({ turnSelectors, contentSelectors }) => {
        let matchedTurns: Element[] = [];
        for (const sel of turnSelectors) {
          if (sel === "response-container") {
            const filled = Array.from(document.querySelectorAll(sel)).filter((el) =>
              Boolean(el.querySelector("model-response, message-content, .markdown")),
            );
            if (filled.length > 0) {
              matchedTurns = filled;
              break;
            }
            continue;
          }
          const nodes = Array.from(document.querySelectorAll(sel));
          if (nodes.length > 0) {
            matchedTurns = nodes;
            break;
          }
        }

        let lastTurnText = "";
        if (matchedTurns.length > 0) {
          const lastTurn = matchedTurns[matchedTurns.length - 1];
          for (const sel of contentSelectors) {
            const candidates = Array.from(lastTurn.querySelectorAll(sel)).filter(
              (el) => !el.closest("model-thoughts, thought-section"),
            );
            if (candidates.length > 0) {
              lastTurnText = (candidates[candidates.length - 1].textContent ?? "").trim();
              break;
            }
          }
        }

        return {
          turnCount: matchedTurns.length,
          userQueryCount: document.querySelectorAll("user-query").length,
          url: window.location.href,
          lastTurnText,
        };
      },
      {
        turnSelectors: [...SELECTORS.responseTurns],
        contentSelectors: [...SELECTORS.responseContent],
      },
    );
  }

  private async countResponseTurns(page: Page): Promise<number> {
    return page.evaluate((turnSelectors) => {
      // Prefer counting actual model response elements first; only count response-container
      // when it already contains a model response so loading placeholders don't skew turn counts.
      for (const sel of turnSelectors) {
        if (sel === "response-container") {
          const filled = Array.from(document.querySelectorAll(sel)).filter((el) =>
            Boolean(el.querySelector("model-response, message-content, .markdown")),
          );
          if (filled.length > 0) return filled.length;
          continue;
        }
        const nodes = document.querySelectorAll(sel);
        if (nodes.length > 0) {
          return nodes.length;
        }
      }
      return 0;
    }, [...SELECTORS.responseTurns]);
  }

  private async injectPromptAndSend(page: Page, prompt: string): Promise<void> {
    const normalizedPrompt = prompt.replace(/\r\n/g, "\n");
    const expectedCompactLen = normalizedPrompt.replace(/\s+/g, " ").trim().length;
    const minAcceptedLen = Math.max(1, Math.floor(expectedCompactLen * 0.9));

    const injected = await page.evaluate(
      ({ inputSelectors, text, minLen }) => {
        const isVisible = (el: Element): boolean => {
          const htmlEl = el as HTMLElement;
          const style = window.getComputedStyle(htmlEl);
          if (style.display === "none" || style.visibility === "hidden") return false;
          const rect = htmlEl.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        let target: HTMLElement | null = null;
        for (const sel of inputSelectors) {
          const candidates = Array.from(document.querySelectorAll(sel));
          const visible = candidates.find((el) => isVisible(el));
          if (visible) {
            target = visible as HTMLElement;
            break;
          }
        }

        if (!target) {
          return { ok: false, reason: "INPUT_NOT_FOUND" as const, method: "none", actualLen: 0 };
        }

        const getCompactLen = (el: HTMLElement): number => {
          const raw =
            el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
              ? el.value
              : el.innerText;
          return (raw ?? "").replace(/\s+/g, " ").trim().length;
        };

        target.focus();

        if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
          target.value = text;
          target.dispatchEvent(new Event("input", { bubbles: true }));
          target.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true, method: "textarea", actualLen: getCompactLen(target) };
        }

        // Method 1: Build explicit <p> paragraph blocks per line (Quill's native DOM model)
        // using Trusted-Types-safe replaceChildren() (Gemini CSP blocks innerHTML assignment).
        // Avoids execCommand("insertText") dropping lines after \n and avoids async paste duplication.
        const paragraphs: HTMLParagraphElement[] = [];
        const lines = text.split("\n");
        for (const line of lines) {
          const p = document.createElement("p");
          if (line.length === 0) {
            p.appendChild(document.createElement("br"));
          } else {
            p.textContent = line;
          }
          paragraphs.push(p);
        }
        target.replaceChildren(...paragraphs);

        target.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            cancelable: true,
            inputType: "insertFromPaste",
            data: null,
          }),
        );
        target.dispatchEvent(new Event("change", { bubbles: true }));

        const actualLen = getCompactLen(target);
        return { ok: true, method: "domParagraphs", actualLen };
      },
      { inputSelectors: [...SELECTORS.input], text: normalizedPrompt, minLen: minAcceptedLen },
    );

    if (!injected.ok) {
      throw new BridgeError(
        "INPUT_NOT_FOUND",
        "Could not locate Gemini's prompt input box. Update SELECTORS.input in src/selectors.ts if Google changed the UI.",
      );
    }

    // Method 3: If DOM verification shows truncation (e.g., rich editor rejected synthetic paste/DOM),
    // use Playwright's trusted keyboard input line-by-line with Shift+Enter (never submits mid-prompt).
    if (injected.actualLen < minAcceptedLen) {
      log(
        `DOM injection verified ${injected.actualLen}/${expectedCompactLen} chars via ${injected.method}; falling back to trusted Shift+Enter keyboard insertion.`,
      );
      let focusedViaPlaywright = false;
      for (const sel of SELECTORS.input) {
        const box = page.locator(sel).first();
        if ((await box.count()) > 0 && (await box.isVisible().catch(() => false))) {
          await box.click({ timeout: 3_000 });
          focusedViaPlaywright = true;
          break;
        }
      }
      if (focusedViaPlaywright) {
        const selectAll = process.platform === "darwin" ? "Meta+A" : "Control+A";
        await page.keyboard.press(selectAll);
        await page.keyboard.press("Backspace");
        const lines = normalizedPrompt.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (i > 0) {
            await page.keyboard.press("Shift+Enter");
          }
          if (lines[i].length > 0) {
            await page.keyboard.insertText(lines[i]);
          }
        }
      }
    }

    // Wait briefly for Gemini's reactive UI to enable the Send button.
    const sendDeadline = Date.now() + 4_000;
    let clickedSend = false;

    while (Date.now() < sendDeadline) {
      clickedSend = await page.evaluate((sendSelectors) => {
        for (const sel of sendSelectors) {
          const buttons = Array.from(document.querySelectorAll(sel)) as HTMLButtonElement[];
          for (const btn of buttons) {
            const style = window.getComputedStyle(btn);
            const rect = btn.getBoundingClientRect();
            const visible =
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              rect.width > 0 &&
              rect.height > 0;
            const disabled = btn.disabled || btn.getAttribute("aria-disabled") === "true";
            if (visible && !disabled) {
              btn.click();
              return true;
            }
          }
        }
        return false;
      }, [...SELECTORS.sendButton]);

      if (clickedSend) {
        break;
      }
      await this.sleep(150);
    }

    if (!clickedSend) {
      // Fallback: focus input and press Enter to submit.
      log("Send button not found/enabled in time; falling back to Enter key submission.");
      await page.keyboard.press("Enter");
    }

    // Verify the input actually cleared (handles cold-start SPA hydration swallowing the first click).
    await this.sleep(450);
    const stillHasDraft = await page.evaluate((inputSelectors) => {
      for (const sel of inputSelectors) {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const val =
          el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
            ? el.value
            : el.innerText;
        return val.trim().length > 0;
      }
      return false;
    }, [...SELECTORS.input]);

    if (stillHasDraft) {
      log("Prompt text still present in input after first submit; retrying with trusted Playwright click/Enter.");
      let retried = false;
      for (const sel of SELECTORS.sendButton) {
        const btn = page.locator(sel).first();
        if (
          (await btn.count()) > 0 &&
          (await btn.isVisible().catch(() => false)) &&
          (await btn.isEnabled().catch(() => false))
        ) {
          await btn.click({ timeout: 3_000 }).catch(() => {});
          retried = true;
          break;
        }
      }
      if (!retried) {
        for (const sel of SELECTORS.input) {
          const box = page.locator(sel).first();
          if ((await box.count()) > 0 && (await box.isVisible().catch(() => false))) {
            await box.click({ timeout: 3_000 }).catch(() => {});
            break;
          }
        }
        await page.keyboard.press("Enter");
      }
    }
  }

  private async watchResponse(params: {
    page: Page;
    requestId: string;
    initialTurnCount: number;
    initialUserQueryCount: number;
    initialUrl: string;
    initialLastTurnText: string;
    timeoutMs: number;
    signal?: AbortSignal;
    onChunk?: (delta: string, fullText: string) => void;
  }): Promise<string> {
    const {
      page,
      requestId,
      initialTurnCount,
      initialUserQueryCount,
      initialUrl,
      initialLastTurnText,
      timeoutMs,
      signal,
      onChunk,
    } = params;

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let started = false;
      let lastText = "";
      let lastTextChangedAt = 0;
      let lastEventAt = Date.now();
      let lastEventState: ObserverEvent | null = null;
      let stabilityTimer: ReturnType<typeof setTimeout> | null = null;
      let overallTimer: ReturnType<typeof setTimeout> | null = null;
      let startTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let safetyPollTimer: ReturnType<typeof setInterval> | null = null;
      let safetyPollInFlight = false;

      const cleanup = async (shouldStopGeneration: boolean) => {
        if (stabilityTimer) clearTimeout(stabilityTimer);
        if (overallTimer) clearTimeout(overallTimer);
        if (startTimeoutTimer) clearTimeout(startTimeoutTimer);
        if (safetyPollTimer) clearInterval(safetyPollTimer);
        this.activeObserverListener = null;
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        page.off("close", onPageClose);

        if (!page.isClosed()) {
          await page
            .evaluate(
              ({ stopSelectors, composerSelectors }) => {
                const win = window as unknown as { __geminiMcpStopObserver?: () => void };
                win.__geminiMcpStopObserver?.();
                if (stopSelectors.length > 0) {
                  let scope: ParentNode = document;
                  for (const cSel of composerSelectors) {
                    const found = document.querySelector(cSel);
                    if (found) {
                      scope = found;
                      break;
                    }
                  }
                  for (const sel of stopSelectors) {
                    const btn = scope.querySelector(sel) as HTMLButtonElement | null;
                    if (
                      btn &&
                      !btn.disabled &&
                      !btn.closest('bard-sidenav, side-navigation-v2, nav, [role="navigation"]')
                    ) {
                      const rect = btn.getBoundingClientRect();
                      if (rect.width > 0 && rect.height > 0) {
                        btn.click();
                        break;
                      }
                    }
                  }
                }
              },
              {
                stopSelectors: shouldStopGeneration ? [...SELECTORS.stopButton] : [],
                composerSelectors: [...SELECTORS.composerContainers],
              },
            )
            .catch(() => {});
        }
      };

      const finish = (result: string) => {
        if (settled) return;
        settled = true;
        void cleanup(false).finally(() => resolve(result));
      };

      const fail = (error: BridgeError, stopGen: boolean) => {
        if (settled) return;
        settled = true;
        void cleanup(stopGen).finally(() => reject(error));
      };

      const onAbort = () => {
        fail(new BridgeError("CANCELLED", "Gemini request was cancelled by the caller."), true);
      };

      const onPageClose = () => {
        fail(
          new BridgeError("PAGE_CLOSED", "The Gemini Chrome tab was closed while generating."),
          false,
        );
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      page.on("close", onPageClose);

      overallTimer = setTimeout(() => {
        // If we already captured substantial response text and it has been quiet, return it
        // rather than failing if only the completion indicator lagged.
        if (lastText.trim().length > 0 && lastEventState?.turnCompleteVisible) {
          finish(lastText.trim());
          return;
        }
        const diag = lastEventState
          ? ` (started=${started}, hasNewTurn=${lastEventState.hasNewTurn}, textLength=${lastText.length}, stopVisible=${lastEventState.stopVisible}, turnComplete=${lastEventState.turnCompleteVisible}, url=${page.url()})`
          : ` (started=${started}, no observer events received, url=${page.url()})`;
        fail(
          new BridgeError(
            "GENERATION_TIMEOUT",
            `Gemini did not finish generating within ${Math.round(timeoutMs / 1000)}s.${diag}`,
          ),
          true,
        );
      }, timeoutMs);

      startTimeoutTimer = setTimeout(() => {
        if (!started) {
          const diag = lastEventState
            ? ` (turnCount=${lastEventState.turnCount}, prevTurnCount=${initialTurnCount}, hasNewTurn=${lastEventState.hasNewTurn}, hasNewUserQuery=${lastEventState.hasNewUserQuery}, urlChanged=${lastEventState.urlChanged}, stopVisible=${lastEventState.stopVisible}, thinkingVisible=${lastEventState.thinkingVisible}, url=${page.url()})`
            : ` (no observer events received, prevTurnCount=${initialTurnCount}, url=${page.url()})`;
          fail(
            new BridgeError(
              "SEND_FAILED",
              `Prompt did not trigger a Gemini response within 35s. Verify you are signed in and the Gemini tab is responsive.${diag}`,
            ),
            false,
          );
        }
      }, Math.min(35_000, timeoutMs));

      const scheduleStabilityFinish = (delayMs = STABILITY_DEBOUNCE_MS) => {
        if (stabilityTimer) clearTimeout(stabilityTimer);
        stabilityTimer = setTimeout(() => {
          if (!settled && lastText.trim().length > 0) {
            finish(lastText.trim());
          }
        }, delayMs);
      };

      const handleEvent = (event: ObserverEvent) => {
        if (settled || event.requestId !== requestId) {
          return;
        }

        lastEventAt = Date.now();
        lastEventState = event;

        if (
          event.stopVisible ||
          event.thinkingVisible ||
          event.ariaBusy ||
          event.turnCompleteVisible ||
          event.hasNewUserQuery ||
          event.urlChanged ||
          (event.hasNewTurn && event.text.trim().length > 0)
        ) {
          started = true;
        }

        let textChanged = false;
        if (event.hasNewTurn && event.text !== lastText) {
          textChanged = true;
          const previous = lastText;
          lastText = event.text;
          lastTextChangedAt = Date.now();
          const delta = lastText.startsWith(previous) ? lastText.slice(previous.length) : lastText;
          if (delta.length > 0) {
            try {
              onChunk?.(delta, lastText);
            } catch {
              // Never fail scraping because of a progress callback error.
            }
          }
          if (stabilityTimer) {
            clearTimeout(stabilityTimer);
            stabilityTimer = null;
          }
        }

        const hasUnclosedCodeFence = (txt: string): boolean => {
          const matches = txt.match(/```/g);
          return matches !== null && matches.length % 2 === 1;
        };

        const hasText = lastText.trim().length > 0;
        const unclosedFence = hasUnclosedCodeFence(lastText);
        const stillStreaming = event.stopVisible || event.thinkingVisible || event.ariaBusy;

        if (started && hasText) {
          if (!stillStreaming) {
            // Stop, thinking, and aria-busy are all cleared:
            // - If the turn's footer actions (Copy response / Redo / Feedback) are visible,
            //   generation is definitively complete -> finish quickly.
            // - If footer actions haven't appeared yet, wait longer (and even longer if mid-code-block)
            //   so brief streaming pauses on long multi-file outputs never truncate the response.
            const settleDelayMs = event.turnCompleteVisible
              ? STABILITY_DEBOUNCE_MS
              : unclosedFence
                ? 6_500
                : 3_500;
            if (stabilityTimer === null || textChanged) {
              scheduleStabilityFinish(settleDelayMs);
            }
          } else if (
            event.turnCompleteVisible &&
            !event.thinkingVisible &&
            !event.ariaBusy &&
            !unclosedFence
          ) {
            // Last-resort anti-hang: only if footer actions are genuinely visible (outside code-block),
            // aria-busy is false, and text stops completely for 8s while a stray Stop indicator lingers.
            if (stabilityTimer === null || textChanged) {
              scheduleStabilityFinish(8_000);
            }
          } else if (stabilityTimer) {
            clearTimeout(stabilityTimer);
            stabilityTimer = null;
          }
        }
      };

      this.activeObserverListener = handleEvent;

      const observerConfig = {
        reqId: requestId,
        prevTurnCount: initialTurnCount,
        prevUserQueryCount: initialUserQueryCount,
        prevUrl: initialUrl,
        prevLastTurnText: initialLastTurnText,
        chatSelectors: [...SELECTORS.chatContainer],
        composerSelectors: [...SELECTORS.composerContainers],
        turnSelectors: [...SELECTORS.responseTurns],
        contentSelectors: [...SELECTORS.responseContent],
        stopSelectors: [...SELECTORS.stopButton],
        idleSelectors: [...SELECTORS.idleActionButton],
        generatingSelectors: [...SELECTORS.generatingIndicators],
        turnCompleteSelectors: [...SELECTORS.turnCompleteIndicators],
      };

      const installObserver = () =>
        page.evaluate(
          ({
            reqId,
            prevTurnCount,
            prevUserQueryCount,
            prevUrl,
            prevLastTurnText,
            chatSelectors,
            composerSelectors,
            turnSelectors,
            contentSelectors,
            stopSelectors,
            idleSelectors,
            generatingSelectors,
            turnCompleteSelectors,
          }) => {
            const win = window as unknown as {
              __geminiMcpStopObserver?: () => void;
              __geminiMcpEmit?: (payload: ObserverEvent) => void;
              __geminiMcpSnapshot?: () => ObserverEvent;
            };
            win.__geminiMcpStopObserver?.();

            const isVisible = (el: Element | null): boolean => {
              if (!el) return false;
              const htmlEl = el as HTMLElement;
              const style = window.getComputedStyle(htmlEl);
              if (
                style.display === "none" ||
                style.visibility === "hidden" ||
                style.opacity === "0"
              ) {
                return false;
              }
              const rect = htmlEl.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            };

            const isInSidebar = (el: Element): boolean =>
              Boolean(el.closest('bard-sidenav, side-navigation-v2, nav, [role="navigation"]'));

            const getComposerScope = (): ParentNode => {
              for (const sel of composerSelectors) {
                const found = document.querySelector(sel);
                if (found) return found;
              }
              return document;
            };

            const anyVisibleInComposer = (selectors: string[]): boolean => {
              const scope = getComposerScope();
              for (const sel of selectors) {
                const els = scope.querySelectorAll(sel);
                for (const el of Array.from(els)) {
                  if (!isInSidebar(el) && isVisible(el)) return true;
                }
              }
              return false;
            };

            const anyVisibleWithin = (root: Element, selectors: string[]): boolean => {
              for (const sel of selectors) {
                const els = root.querySelectorAll(sel);
                for (const el of Array.from(els)) {
                  // Ignore buttons inside code-blocks or message-content (e.g. per-snippet "Copy code")
                  // so they never masquerade as the end-of-turn completion bar.
                  if (el.closest("code-block, pre, message-content, model-thoughts, thought-section")) {
                    continue;
                  }
                  if (isVisible(el)) return true;
                }
              }
              return false;
            };

            const domToMarkdown = (root: Node): string => {
              const walk = (node: Node, listDepth = 0): string => {
                if (node.nodeType === Node.TEXT_NODE) {
                  return node.textContent ?? "";
                }
                if (node.nodeType !== Node.ELEMENT_NODE) {
                  return "";
                }

                const el = node as HTMLElement;
                const tag = el.tagName.toLowerCase();

                // Skip decorative / interactive chrome and internal reasoning/thought panels.
                if (
                  tag === "button" ||
                  tag === "svg" ||
                  tag === "style" ||
                  tag === "script" ||
                  tag === "mat-icon" ||
                  tag === "source-footnote" ||
                  tag === "model-thoughts" ||
                  tag === "thought-section" ||
                  tag === "message-actions" ||
                  el.getAttribute("aria-hidden") === "true" ||
                  el.getAttribute("role") === "button"
                ) {
                  return "";
                }

                // Gemini custom <code-block> wrapper.
                if (tag === "code-block") {
                  const headerLang =
                    el.querySelector(".code-block-decoration span, [class*='language']")
                      ?.textContent?.trim() ?? "";
                  const codeEl = el.querySelector("pre code, code, pre");
                  const cls = typeof codeEl?.className === "string" ? codeEl.className : "";
                  const langMatch = cls.match(/language-([\w+-]+)/i);
                  const lang = (langMatch?.[1] || headerLang || "").replace(/\s+/g, "");
                  const codeText = (codeEl?.textContent ?? "").replace(/\n$/, "");
                  return `\n\`\`\`${lang}\n${codeText}\n\`\`\`\n\n`;
                }

                if (tag === "pre") {
                  const codeEl = el.querySelector("code");
                  const cls = typeof codeEl?.className === "string" ? codeEl.className : "";
                  const langMatch = cls.match(/language-([\w+-]+)/i);
                  const lang = langMatch?.[1] ?? "";
                  const codeText = (codeEl?.textContent ?? el.textContent ?? "").replace(/\n$/, "");
                  return `\n\`\`\`${lang}\n${codeText}\n\`\`\`\n\n`;
                }

                if (tag === "code") {
                  const txt = el.textContent ?? "";
                  return `\`${txt}\``;
                }

                if (tag === "br") return "\n";
                if (tag === "hr") return "\n---\n\n";

                const childrenText = () =>
                  Array.from(el.childNodes)
                    .map((child) => walk(child, listDepth))
                    .join("");

                if (/^h[1-6]$/.test(tag)) {
                  const level = Number(tag[1]);
                  const heading = childrenText().trim();
                  return heading ? `\n${"#".repeat(level)} ${heading}\n\n` : "";
                }

                if (tag === "strong" || tag === "b") {
                  const txt = childrenText();
                  return txt.trim() ? `**${txt}**` : txt;
                }

                if (tag === "em" || tag === "i") {
                  const txt = childrenText();
                  return txt.trim() ? `*${txt}*` : txt;
                }

                if (tag === "a") {
                  const href = el.getAttribute("href");
                  const txt = childrenText().trim();
                  if (href && txt) return `[${txt}](${href})`;
                  return txt;
                }

                if (tag === "blockquote") {
                  const inner = childrenText().trim();
                  if (!inner) return "";
                  return (
                    "\n" +
                    inner
                      .split("\n")
                      .map((line) => `> ${line}`)
                      .join("\n") +
                    "\n\n"
                  );
                }

                if (tag === "ul" || tag === "ol") {
                  const items = Array.from(el.children).filter(
                    (c) => c.tagName.toLowerCase() === "li",
                  );
                  const indent = "  ".repeat(listDepth);
                  const lines = items.map((li, index) => {
                    const prefix = tag === "ol" ? `${index + 1}. ` : "- ";
                    const itemText = Array.from(li.childNodes)
                      .map((child) => walk(child, listDepth + 1))
                      .join("")
                      .trim();
                    return `${indent}${prefix}${itemText}`;
                  });
                  return `\n${lines.join("\n")}\n\n`;
                }

                if (tag === "table") {
                  const rows = Array.from(el.querySelectorAll("tr"));
                  if (rows.length === 0) return "";
                  const mdRows = rows.map((row) => {
                    const cells = Array.from(row.querySelectorAll("th, td")).map((cell) =>
                      walk(cell, listDepth).trim().replace(/\n+/g, " ").replace(/\|/g, "\\|"),
                    );
                    return `| ${cells.join(" | ")} |`;
                  });
                  const colCount = rows[0].querySelectorAll("th, td").length;
                  if (colCount > 0 && mdRows.length >= 1) {
                    const sep = `| ${Array(colCount).fill("---").join(" | ")} |`;
                    mdRows.splice(1, 0, sep);
                  }
                  return `\n${mdRows.join("\n")}\n\n`;
                }

                if (tag === "p") {
                  const txt = childrenText().trim();
                  return txt ? `${txt}\n\n` : "";
                }

                return childrenText();
              };

              return walk(root)
                .replace(/\r\n/g, "\n")
                .replace(/\n{3,}/g, "\n\n")
                .trim();
            };

            const extractLatestResponse = (): {
              hasNewTurn: boolean;
              text: string;
              ariaBusy: boolean;
              turnCompleteVisible: boolean;
              turnCount: number;
              hasNewUserQuery: boolean;
              urlChanged: boolean;
            } => {
              const urlChanged = window.location.href !== prevUrl;
              const userQueryCount = document.querySelectorAll("user-query").length;
              const hasNewUserQuery =
                userQueryCount > prevUserQueryCount ||
                (urlChanged && userQueryCount > 0);

              let matchedTurns: Element[] = [];
              for (const sel of turnSelectors) {
                if (sel === "response-container") {
                  const filled = Array.from(document.querySelectorAll(sel)).filter((el) =>
                    Boolean(el.querySelector("model-response, message-content, .markdown")),
                  );
                  if (filled.length > 0) {
                    matchedTurns = filled;
                    break;
                  }
                  continue;
                }
                const found = Array.from(document.querySelectorAll(sel));
                if (found.length > 0) {
                  matchedTurns = found;
                  break;
                }
              }

              const turnCount = matchedTurns.length;
              if (turnCount === 0) {
                return {
                  hasNewTurn: false,
                  text: "",
                  ariaBusy: false,
                  turnCompleteVisible: false,
                  turnCount: 0,
                  hasNewUserQuery,
                  urlChanged,
                };
              }

              const newestTurn = matchedTurns[turnCount - 1];
              let contentNode: Element | null = null;
              for (const sel of contentSelectors) {
                const candidates = Array.from(newestTurn.querySelectorAll(sel)).filter(
                  (el) => !el.closest("model-thoughts, thought-section"),
                );
                if (candidates.length > 0) {
                  contentNode = candidates[candidates.length - 1];
                  break;
                }
              }

              const rawText = (contentNode?.textContent ?? "").trim();
              const isNewTurn =
                turnCount > prevTurnCount ||
                (urlChanged && turnCount > 0) ||
                (hasNewUserQuery && rawText.length > 0 && rawText !== prevLastTurnText);

              if (!isNewTurn) {
                return {
                  hasNewTurn: false,
                  text: "",
                  ariaBusy: false,
                  turnCompleteVisible: false,
                  turnCount,
                  hasNewUserQuery,
                  urlChanged,
                };
              }

              const ariaBusy =
                contentNode?.getAttribute("aria-busy") === "true" ||
                Boolean(newestTurn.querySelector('[aria-busy="true"]'));
              const turnCompleteVisible = anyVisibleWithin(newestTurn, turnCompleteSelectors);
              if (!contentNode) {
                return {
                  hasNewTurn: true,
                  text: "",
                  ariaBusy,
                  turnCompleteVisible,
                  turnCount,
                  hasNewUserQuery,
                  urlChanged,
                };
              }

              return {
                hasNewTurn: true,
                text: domToMarkdown(contentNode),
                ariaBusy,
                turnCompleteVisible,
                turnCount,
                hasNewUserQuery,
                urlChanged,
              };
            };

            const computeSnapshot = (): ObserverEvent => {
              const {
                hasNewTurn,
                text,
                ariaBusy,
                turnCompleteVisible,
                turnCount,
                hasNewUserQuery,
                urlChanged,
              } = extractLatestResponse();
              const stopVisible = anyVisibleInComposer(stopSelectors);
              const idleVisible = anyVisibleInComposer(idleSelectors);
              const thinkingVisible = generatingSelectors.some((sel) => {
                const els = document.querySelectorAll(sel);
                return Array.from(els).some((el) => !isInSidebar(el) && isVisible(el));
              });
              return {
                requestId: reqId,
                text,
                stopVisible,
                idleVisible,
                thinkingVisible,
                ariaBusy,
                turnCompleteVisible,
                hasNewTurn,
                hasNewUserQuery,
                urlChanged,
                turnCount,
              };
            };

            win.__geminiMcpSnapshot = computeSnapshot;

            let lastPayloadKey = "";
            const emitSnapshot = () => {
              const snap = computeSnapshot();
              const key = `${snap.hasNewTurn}|${snap.hasNewUserQuery}|${snap.urlChanged}|${snap.stopVisible}|${snap.thinkingVisible}|${snap.ariaBusy}|${snap.idleVisible}|${snap.turnCompleteVisible}|${snap.text.length}|${snap.text.slice(-40)}`;
              if (key === lastPayloadKey) return;
              lastPayloadKey = key;
              win.__geminiMcpEmit?.(snap);
            };

            let container: Node = document.body;
            for (const sel of chatSelectors) {
              const found = document.querySelector(sel);
              if (found) {
                container = found;
                break;
              }
            }

            const observer = new MutationObserver(() => emitSnapshot());
            observer.observe(container, {
              childList: true,
              subtree: true,
              characterData: true,
              attributes: true,
            });

            const pollId = window.setInterval(emitSnapshot, 250);
            emitSnapshot();

            win.__geminiMcpStopObserver = () => {
              observer.disconnect();
              window.clearInterval(pollId);
              delete win.__geminiMcpStopObserver;
              delete win.__geminiMcpSnapshot;
            };
          },
          observerConfig,
        );

      // Install MutationObserver + safety poll inside the Gemini page.
      void installObserver().catch((error) => {
        fail(
          new BridgeError("INTERNAL_ERROR", `Failed to attach response observer: ${String(error)}`, {
            cause: error,
          }),
          false,
        );
      });

      // Node-side safety poll: immune to Chromium background-tab timer throttling or SPA reloads.
      safetyPollTimer = setInterval(() => {
        if (settled || safetyPollInFlight || page.isClosed()) return;
        const quietMs = Date.now() - lastEventAt;
        if (quietMs < 1500) return;

        safetyPollInFlight = true;
        void (async () => {
          try {
            const snapshot = await page.evaluate(() => {
              const win = window as unknown as { __geminiMcpSnapshot?: () => ObserverEvent };
              return win.__geminiMcpSnapshot ? win.__geminiMcpSnapshot() : null;
            });

            if (snapshot) {
              handleEvent(snapshot);
              // Safety net: only force-finish after a long quiet window if Stop/Thinking/aria-busy are all gone.
              const quietRequiredMs = snapshot.turnCompleteVisible ? 1500 : 5000;
              if (
                !settled &&
                lastText.trim().length > 0 &&
                !snapshot.stopVisible &&
                !snapshot.thinkingVisible &&
                !snapshot.ariaBusy &&
                lastTextChangedAt > 0 &&
                Date.now() - lastTextChangedAt >= quietRequiredMs &&
                stabilityTimer === null
              ) {
                scheduleStabilityFinish(400);
              }
            } else if (!settled) {
              // Page navigated or replaced execution context; re-attach observer cleanly.
              log("Re-attaching Gemini response observer after page context change.");
              await installObserver().catch(() => {});
            }
          } catch {
            // Transient navigation error; next tick will retry.
          } finally {
            safetyPollInFlight = false;
          }
        })();
      }, 1500);
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
