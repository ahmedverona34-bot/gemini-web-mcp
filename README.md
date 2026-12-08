# Gemini Web MCP (`gemini-web-mcp`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 18.18](https://img.shields.io/badge/node-%3E%3D18.18.0-brightgreen.svg)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/Protocol-MCP-purple.svg)](https://modelcontextprotocol.io/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6.svg)](https://www.typescriptlang.org/)

A zero-extension, cross-platform **Model Context Protocol (MCP)** server that connects **Antigravity**, **T3 Code**, **Claude Desktop**, **Cursor**, or any MCP-compatible AI client directly to **Gemini Web (`https://gemini.google.com`)** via Playwright.

Runs **headless in the background by default**, supports **local file uploads** (PDFs, images, code, spreadsheets, audio, video), and safely shares a single local browser instance across multiple concurrent agent threads.

---

## Key Features

- **Headless by Default — Zero Open Browser Windows:** Normal prompts (`ask_gemini`, `gemini_new_chat`, `gemini_upload_files`) run invisibly in the background. A visible browser window only opens during one-time Google Sign-In and **closes automatically** the instant login completes, emitting an MCP `gemini_login_complete` signal.
- **No Chrome Extension Required:** Automatically detects your OS default Chromium-based browser (**Chrome, Edge, Brave, Helium, Vivaldi, Opera, Arc, or Chromium**) across **Windows, macOS, and Linux**, with automatic fallback if your default browser is non-Chromium (e.g., Firefox or Safari).
- **One-Time Sign-In with Account Chooser & Session Sync:** Opens Google's `AccountChooser` directly so you can pick your account quickly. When signing in through your unlocked real browser profile, the authenticated Gemini session is mirrored in-memory into `~/.gemini-web-mcp/chrome-profile` so you can immediately reopen your main browser without locking conflicts.
- **Multi-Thread / Multi-Session Safe:** Multiple MCP server instances spawned by different threads automatically coordinate via a local ephemeral CDP endpoint bound strictly to `127.0.0.1`. Each thread gets its own isolated Gemini tab inside one shared headless browser, with automatic leader failover on exit.
- **Multimodal File Uploads:** Attach up to 10 local files per request (PDFs, screenshots, source files, CSV/Excel, audio, video) directly in `ask_gemini` or via `gemini_upload_files`.
- **Reliable Multi-Line Injection & Markdown Scraping:** Uses Trusted-Types-safe paragraph injection (preserving newlines and `system` prompts without premature submission), `MutationObserver` + `aria-busy` streaming detection, end-of-turn footer verification, and unclosed code-fence protection so long multi-file responses never truncate mid-block.
- **Strict FIFO Queue & Progress Streaming:** Concurrent calls inside a session serialize cleanly with timeout and `AbortSignal` cancellation support, emitting MCP `notifications/progress` updates when requested.
- **Agent-First Collaboration Mode:** Ships with MCP `SERVER_INSTRUCTIONS` and `responseMode: "agent" | "verbatim"` so calling agents treat Gemini Web as an internal collaborator/reviewer and act directly on good responses rather than dumping raw output verbatim unless requested.

---

## Architecture

```text
┌─────────────────────┐   ┌─────────────────────┐
│  MCP Client Thread 1│   │  MCP Client Thread 2│
│ (Antigravity/Cursor)│   │ (Claude Desktop/T3) │
└──────────┬──────────┘   └──────────┬──────────┘
           │ stdio (JSON-RPC)        │ stdio (JSON-RPC)
           ▼                         ▼
┌─────────────────────┐   ┌─────────────────────┐
│ gemini-web-mcp      │   │ gemini-web-mcp      │
│ (Leader Instance)   │   │ (Follower Instance) │
└──────────┬──────────┘   └──────────┬──────────┘
           │ launches                │ attaches via 127.0.0.1 CDP
           ▼                         ▼
┌───────────────────────────────────────────────┐
│   Shared Headless Chromium (Persistent Dir)   │
│     ~/.gemini-web-mcp/chrome-profile          │
│                                               │
│   [ Tab 1: Thread 1 Chat ]  [ Tab 2: Thread 2 ]
└──────────────────────┬────────────────────────┘
                       │ HTTPS
                       ▼
           https://gemini.google.com/app
```

---

## Quick Start

### Prerequisites

- **Node.js** `>= 18.18.0`
- Any Chromium-based browser installed (**Google Chrome**, **Microsoft Edge**, **Brave**, **Helium**, **Vivaldi**, **Chromium**, etc.)

### 1. Clone & Build

```bash
git clone https://github.com/ahmedverona34-bot/gemini-web-mcp.git
cd gemini-web-mcp
npm install
npm run build
```

Optional global CLI link (recommended so MCP configs don't need machine-specific paths):

```bash
npm link
```

### 2. Sign In Once to Google / Gemini

Run the interactive one-time login command (or call the `gemini_login` tool directly from your AI client):

```bash
gemini-web-mcp --login
# or without npm link:
npm run login
```

A visible browser window opens on Google Sign-In (`AccountChooser`). Once you sign in and Gemini loads, **the window closes automatically** and saves your session for headless background use.

### 3. Configure Your MCP Client

#### Option A: Using global `gemini-web-mcp` (after `npm link`)

Add this to your MCP config (`mcp_config.json`, Claude Desktop config, Cursor MCP settings, etc.):

```json
{
  "mcpServers": {
    "gemini-web": {
      "command": "gemini-web-mcp"
    }
  }
}
```

#### Option B: Pointing directly to the built entry point

```json
{
  "mcpServers": {
    "gemini-web": {
      "command": "node",
      "args": ["/absolute/path/to/gemini-web-mcp/dist/index.js"]
    }
  }
}
```

---

## MCP Tools

| Tool | Parameters | Description |
| :--- | :--- | :--- |
| `gemini_status` | `{ launch?: boolean }` | Reports browser state, headless mode, login readiness, active URL, profile mode (`isolated` / `shared` / `user` / `cdp`), default browser info, and FIFO queue snapshot. |
| `gemini_login` | `{ waitForLoginSeconds?: number, force?: boolean, closeOnComplete?: boolean }` | Opens Google Sign-In in a visible browser window, waits for sign-in (default `180s` + background watcher), closes the browser automatically on completion, and emits an MCP `gemini_login_complete` signal. |
| `ask_gemini` | `{ prompt: string, files?: string[], system?: string, responseMode?: "agent" \| "verbatim", newChat?: boolean, timeoutSeconds?: number }` | Sends a prompt (with optional system instructions and up to 10 local file attachments) to Gemini Web and returns the complete Markdown response. Defaults to `responseMode: "agent"`. |
| `gemini_upload_files` | `{ files: string[], newChat?: boolean }` | Uploads one or more local files into the active Gemini Web composer without submitting yet. |
| `gemini_new_chat` | `{}` | Starts a fresh Gemini Web conversation (safely queued behind any active request). |

### Example Tool Calls

**Ask a question with local file attachments:**

```json
{
  "prompt": "Review this architecture diagram and source file for potential bottlenecks.",
  "files": ["./docs/architecture.png", "./src/server.ts"],
  "newChat": true,
  "responseMode": "agent"
}
```

**Request Gemini's full reply verbatim:**

```json
{
  "prompt": "Summarize the attached PDF in 5 bullet points.",
  "files": ["./report.pdf"],
  "newChat": true,
  "responseMode": "verbatim"
}
```

---

## Environment Variables

Everything works out of the box with auto-detection. Override only when needed:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `GEMINI_HEADLESS` | `true` | Runs headless in the background after login. Set to `"false"` to keep the browser window visible. |
| `GEMINI_PROFILE_MODE` | `auto` | `"auto"` (uses default browser's real `User Data` when unlocked, otherwise falls back to isolated profile), `"user"` (require real profile), or `"isolated"` (always use `~/.gemini-web-mcp/chrome-profile`). |
| `GEMINI_PROFILE_NAME` | `Default` | Chromium profile subfolder inside `User Data` (e.g., `Default`, `Profile 1`). |
| `GEMINI_PROFILE_DIR` | `~/.gemini-web-mcp/chrome-profile` | Custom directory for the isolated persistent browser profile. |
| `GEMINI_CDP_URL` | *(unset)* | Attach directly to an already-running browser launched with `--remote-debugging-port=9222` (e.g., `http://127.0.0.1:9222`). |
| `GEMINI_BROWSER_CHANNEL` | *(auto-detect)* | Force a specific Playwright browser channel (`chrome`, `msedge`, `chrome-beta`). |
| `GEMINI_CHROME_PATH` | *(auto-detect)* | Explicit path to any Chromium-based browser executable. |
| `GEMINI_ALLOW_SIGNED_OUT` | `false` | Set to `"true"` to allow prompts on Gemini's signed-out chat landing page (useful for smoke testing). |

---

## When to Use `gemini-web-mcp`

- **Best suited for:**
  - **Multimodal & large file analysis:** Upload large PDFs, UI screenshots, diagrams, CSVs, audio, or video directly to Gemini Web and receive a concise distilled result instead of stuffing raw content into your host agent's context window.
  - **Web-grounded research:** Leverage Gemini Web's built-in search for up-to-date answers in a single tool call.
  - **Architecture & edge-case reviews:** Get a fast second opinion on design tradeoffs or tricky bugs.
  - **Quota / model offloading:** Pair a lightweight or rate-limited host agent with Gemini Web for heavy reasoning tasks.
- **Not ideal for:**
  - Trivial local code edits your host model can already write directly (forwarding code through an external tool adds round-trip latency and double-counts tokens in the host context).

---

## Project Structure

```text
gemini-web-mcp/
├── package.json            # Package manifest & CLI bin (`gemini-web-mcp`)
├── tsconfig.json           # Strict ESM TypeScript configuration
├── LICENSE                 # MIT License
├── README.md
├── test.js                 # Unit, MCP stdio, multi-instance & live E2E tests
└── src/
    ├── index.ts            # CLI entry (--login, --help, --version) & MCP stdio server
    ├── browser.ts          # Headless lifecycle, shared CDP leader/follower, DOM injector & scraper
    ├── default-browser.ts  # Cross-platform OS default browser & profile lock detection
    ├── queue.ts            # Strict FIFO async queue with AbortSignal cancellation
    ├── selectors.ts        # Centralized semantic DOM selectors for gemini.google.com
    └── types.ts            # Shared TypeScript interfaces & typed BridgeError codes
```

---

## Development & Testing

```bash
# Type-check & compile TypeScript -> dist/
npm run build

# Run unit tests, MCP stdio checks & multi-instance shared browser tests
npm test

# Interactive sign-in test
node test.js --login

# Send a live prompt end-to-end
node test.js --live "Reply with exactly: OK"
```

---

## Security & Privacy

- **Local-Only Execution:** All MCP communication runs over local `stdio`, and shared multi-instance CDP binds strictly to `127.0.0.1` on an ephemeral port.
- **No Plaintext Credential Storage:** Authentication cookies stay inside Chromium's own OS-encrypted persistent profile directory (`~/.gemini-web-mcp/chrome-profile`).
- **No Captcha / Anti-Bot Bypass:** If Google presents a sign-in or human verification challenge, the server stops and reports `AUTH_REQUIRED` or `VERIFICATION_REQUIRED` so you can complete it directly in a visible browser window.

---

## Troubleshooting

- **`[AUTH_REQUIRED]`:** Run `gemini-web-mcp --login` (or call `gemini_login` in your MCP client) once to authenticate.
- **`[PROFILE_LOCKED]`:** Another older `gemini-web-mcp` process or open `gemini_login` window is holding `~/.gemini-web-mcp/chrome-profile`. Wait for login to finish or restart any stale `gemini-web-mcp` process; updated instances share one headless browser automatically.
- **`[BROWSER_LAUNCH_FAILED]`:** Ensure a Chromium-based browser (Chrome, Edge, Brave, Chromium, Helium) is installed, or set `GEMINI_CHROME_PATH`.
- **Gemini UI changes:** All DOM selectors live in one place — update [src/selectors.ts](src/selectors.ts) and rebuild with `npm run build`.

---

## License

[MIT](LICENSE)
