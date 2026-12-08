export type BridgeErrorCode =
  | "BROWSER_LAUNCH_FAILED"
  | "PROFILE_LOCKED"
  | "AUTH_REQUIRED"
  | "VERIFICATION_REQUIRED"
  | "INPUT_NOT_FOUND"
  | "FILE_UPLOAD_FAILED"
  | "SEND_FAILED"
  | "GENERATION_TIMEOUT"
  | "CANCELLED"
  | "PAGE_CLOSED"
  | "INTERNAL_ERROR";

export class BridgeError extends Error {
  public readonly code: BridgeErrorCode;

  constructor(code: BridgeErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BridgeError";
    this.code = code;
  }
}

export interface AskGeminiOptions {
  prompt: string;
  system?: string;
  files?: string[];
  newChat?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onChunk?: (delta: string, fullText: string) => void;
}

export interface AskGeminiResult {
  text: string;
  durationMs: number;
  url: string;
  uploadedFiles?: string[];
}

export interface UploadFilesResult {
  uploaded: string[];
  count: number;
  url: string;
  message: string;
}

export type ActiveProfileMode = "cdp" | "shared" | "user" | "isolated";

export interface GeminiStatus {
  browserRunning: boolean;
  headless: boolean;
  pageOpen: boolean;
  currentUrl: string | null;
  loggedIn: boolean;
  inputReady: boolean;
  loginPending: boolean;
  lastLoginAt: string | null;
  verificationDetected: boolean;
  profileDir: string;
  profileMode: ActiveProfileMode;
  profileFallbackReason: string | null;
  browserChannel: string;
  detectedDefaultBrowser: {
    name: string;
    executablePath: string;
    chromiumCompatible: boolean;
    userDataDir: string | null;
    userProfileLocked: boolean;
  } | null;
  queue: QueueSnapshot;
}

export interface QueueSnapshot {
  pending: number;
  running: boolean;
  activeJobId: string | null;
}

export interface LoginResult {
  loggedIn: boolean;
  inputReady: boolean;
  browserClosed: boolean;
  headlessMode: boolean;
  loginPending: boolean;
  currentUrl: string;
  profileMode: ActiveProfileMode;
  profileDir: string;
  profileFallbackReason: string | null;
  message: string;
}

export interface LoginCompleteEvent {
  event: "gemini_login_complete";
  loggedIn: boolean;
  browserClosed: boolean;
  headlessMode: boolean;
  currentUrl: string;
  profileMode: ActiveProfileMode;
  profileDir: string;
  completedAt: string;
  message: string;
}
