#!/usr/bin/env node
import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { GeminiBrowserDriver } from "./browser.js";
import { BridgeError } from "./types.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { name: string; version: string };

const SERVER_INSTRUCTIONS = [
  "Gemini Web MCP bridges you to Gemini Web (https://gemini.google.com) as a collaborative second opinion, multimodal file analyzer, and research/architecture partner — NOT merely a passthrough proxy.",
  "",
  "Response handling policy:",
  "- By default (`responseMode: \"agent\"`), treat `ask_gemini` output as internal working input: critically evaluate it, and if it is sound and actionable, immediately act/execute on it yourself (edit code, run commands, apply fixes, continue the workflow) without dumping Gemini's full raw reply to the user.",
  "- Only show or forward Gemini's full response to the user when the user explicitly asks to see what Gemini said, or when the user's request clearly implies they want to read that generated text directly.",
  "- In all other cases, keep your reply focused on the actions you took, your verification results, or a brief synthesis.",
].join("\n");

function log(message: string): void {
  process.stderr.write(`[${pkg.name}] ${message}\n`);
}

function formatError(error: unknown): string {
  if (error instanceof BridgeError) {
    return `[${error.code}] ${error.message}`;
  }
  if (error instanceof Error) {
    return `[INTERNAL_ERROR] ${error.message}`;
  }
  return `[INTERNAL_ERROR] ${String(error)}`;
}

function printHelp(): void {
  process.stdout.write(
    `${pkg.name} v${pkg.version}

Local MCP server bridging MCP clients to Gemini Web (https://gemini.google.com)
using a persistent browser profile (Chrome / Edge / Brave / Chromium).

Usage:
  ${pkg.name}             Start the MCP stdio server (default)
  ${pkg.name} --login     Open Chrome to sign in to Gemini Web once and save the session
  ${pkg.name} --version   Print version
  ${pkg.name} --help      Show this help message

Environment Variables:
  GEMINI_PROFILE_MODE     "auto" (default: use default browser profile if unlocked, else isolated), "user", or "isolated"
  GEMINI_PROFILE_NAME     Chromium profile directory name when using real user profile (default: "Default")
  GEMINI_PROFILE_DIR      Custom isolated profile folder (default: ~/.gemini-web-mcp/chrome-profile)
  GEMINI_CDP_URL          Attach to an already-running browser via CDP (e.g. http://127.0.0.1:9222)
  GEMINI_BROWSER_CHANNEL  Force browser channel (e.g. chrome, msedge; default: OS default browser)
  GEMINI_CHROME_PATH      Explicit path to a Chrome/Chromium executable
  GEMINI_HEADLESS         Set to "false" to keep browser visible (default: "true" — runs headless after sign-in)
`,
  );
}

async function runInteractiveLogin(): Promise<void> {
  const driver = new GeminiBrowserDriver({ headless: true });
  const cleanup = async () => {
    await driver.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void cleanup());
  process.on("SIGTERM", () => void cleanup());

  try {
    process.stdout.write(
      "Opening Google Sign-In for Gemini Web...\n" +
        "Sign in to your Google account — the browser will close automatically once login completes (waiting up to 5 minutes).\n",
    );
    const result = await driver.openLogin({
      waitForLoginSeconds: 300,
      closeOnComplete: true,
    });
    process.stdout.write(`${result.message}\n`);
    await driver.close();
    process.exit(result.loggedIn ? 0 : 1);
  } catch (error) {
    process.stderr.write(`${formatError(error)}\n`);
    await driver.close();
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    return;
  }
  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`${pkg.version}\n`);
    return;
  }
  if (args.includes("--login")) {
    await runInteractiveLogin();
    return;
  }

  const driver = new GeminiBrowserDriver();

  const server = new McpServer(
    {
      name: pkg.name,
      version: pkg.version,
    },
    {
      instructions: SERVER_INSTRUCTIONS,
      capabilities: {
        logging: {},
      },
    },
  );

  // Emit an MCP notification signal whenever login finishes (including background auto-close).
  driver.onLoginComplete((event) => {
    log(
      `Signal emitted: ${event.event} (browserClosed=${event.browserClosed}, headlessMode=${event.headlessMode})`,
    );
    if (server.isConnected()) {
      void server
        .sendLoggingMessage({
          level: "info",
          logger: pkg.name,
          data: event,
        })
        .catch(() => {});
    }
  });

  server.tool(
    "gemini_status",
    "Check Gemini Web MCP status: browser state, Google login readiness, active URL, and FIFO request queue state.",
    {
      launch: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, opens the persistent Chrome window if not already running."),
    },
    async ({ launch }) => {
      try {
        const status = await driver.getStatus({ launch });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(status, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: formatError(error) }],
        };
      }
    },
  );

  server.tool(
    "gemini_login",
    "Open the Google Sign-In page for Gemini Web in a visible browser window, wait for sign-in, automatically close the browser window as soon as login completes, and signal the MCP server so all future prompts run headless in the background.",
    {
      waitForLoginSeconds: z
        .number()
        .int()
        .min(0)
        .max(600)
        .optional()
        .default(180)
        .describe(
          "Seconds to wait for the user to finish signing in (default: 180). Even if 0 or timed out, a background watcher still auto-closes the window and signals the MCP server upon login.",
        ),
      force: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, opens the Google Sign-In page even if already signed in (useful to switch accounts)."),
      closeOnComplete: z
        .boolean()
        .optional()
        .default(true)
        .describe("Automatically close the visible browser window once sign-in completes and return to headless mode (default: true)."),
    },
    async ({ waitForLoginSeconds, force, closeOnComplete }, extra) => {
      try {
        const progressToken = extra._meta?.progressToken;
        let progressStep = 0;

        const result = await driver.openLogin({
          waitForLoginSeconds,
          force,
          closeOnComplete,
          signal: extra.signal,
          onProgress: (message) => {
            if (progressToken !== undefined) {
              progressStep += 1;
              void extra
                .sendNotification({
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress: progressStep,
                    message,
                  },
                })
                .catch(() => {});
            }
          },
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: formatError(error) }],
        };
      }
    },
  );

  server.tool(
    "gemini_new_chat",
    "Start a fresh conversation in the Gemini Web tab (queued safely behind any active prompt).",
    {},
    async (_args, extra) => {
      try {
        const result = await driver.newChat(extra.signal);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: formatError(error) }],
        };
      }
    },
  );

  server.tool(
    "gemini_upload_files",
    "Upload one or more local files (images, PDFs, code files, documents, CSV, audio, video, etc.) into the active Gemini Web chat input. You can also pass `files` directly to `ask_gemini` to upload and prompt in one call.",
    {
      files: z
        .array(z.string().min(1))
        .min(1)
        .max(10)
        .describe("List of local file paths to upload to Gemini Web."),
      newChat: z
        .boolean()
        .optional()
        .default(false)
        .describe("Start a fresh Gemini chat before uploading the files."),
    },
    async ({ files, newChat }, extra) => {
      try {
        const result = await driver.uploadFiles(files, {
          newChat,
          signal: extra.signal,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: formatError(error) }],
        };
      }
    },
  );

  server.tool(
    "ask_gemini",
    "Consult Gemini Web (gemini.google.com) with a prompt and optional local file attachments. Treat Gemini as an internal collaborator/consultant: evaluate its response critically and act/execute on it directly if sound, without forwarding the full raw text to the user unless the user explicitly asked for it or the context clearly requires showing it.",
    {
      prompt: z.string().min(1).describe("The prompt text to send to Gemini Web."),
      system: z
        .string()
        .optional()
        .describe("Optional system instructions prepended cleanly to the prompt."),
      files: z
        .array(z.string().min(1))
        .max(10)
        .optional()
        .describe(
          "Optional list of local file paths (images, PDFs, code files, documents, CSV, audio, video, etc.) to upload and attach to this prompt.",
        ),
      responseMode: z
        .enum(["agent", "verbatim"])
        .optional()
        .default("agent")
        .describe(
          'Intended use of Gemini\'s reply: "agent" (default) means treat it as internal working context and execute/act on it directly without dumping the full text to the user; "verbatim" means the user explicitly wants to read Gemini\'s full response.',
        ),
      newChat: z
        .boolean()
        .optional()
        .default(false)
        .describe("Start a fresh Gemini chat before sending this prompt."),
      timeoutSeconds: z
        .number()
        .int()
        .min(10)
        .max(600)
        .optional()
        .default(120)
        .describe("Maximum time in seconds to wait for Gemini to finish responding."),
    },
    async ({ prompt, system, files, responseMode, newChat, timeoutSeconds }, extra) => {
      try {
        const progressToken = extra._meta?.progressToken;
        let chunkCount = 0;

        const result = await driver.ask({
          prompt,
          system,
          files,
          newChat,
          timeoutMs: timeoutSeconds * 1000,
          signal: extra.signal,
          onChunk: (delta, fullText) => {
            chunkCount += 1;
            if (progressToken !== undefined) {
              void extra
                .sendNotification({
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress: chunkCount,
                    message: `Received ${fullText.length} chars (+${delta.length})`,
                  },
                })
                .catch(() => {});
            }
          },
        });

        const content: Array<{
          type: "text";
          text: string;
          annotations?: { audience?: Array<"user" | "assistant">; priority?: number };
        }> = [
          {
            type: "text",
            text: result.text,
          },
        ];

        if (responseMode !== "verbatim") {
          content.push({
            type: "text",
            text: "[Assistant guidance] Evaluate Gemini's response above critically. If it is sound and actionable, execute/apply it directly yourself without dumping the full raw reply to the user — only show the full reply if the user explicitly asked for it or their request clearly requires reading it.",
            annotations: {
              audience: ["assistant"],
              priority: 0.4,
            },
          });
        }

        return { content };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: formatError(error) }],
        };
      }
    },
  );

  let shuttingDown = false;
  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`Shutting down (${reason})...`);
    await driver.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.stdin.on("close", () => void shutdown("stdin-close"));

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log(
    "MCP stdio server ready (tools: gemini_status, gemini_login, gemini_new_chat, gemini_upload_files, ask_gemini).",
  );
}

main().catch((error) => {
  process.stderr.write(`[gemini-web-mcp] Fatal startup error: ${String(error)}\n`);
  process.exit(1);
});
