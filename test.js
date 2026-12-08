import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { GeminiBrowserDriver } from "./dist/browser.js";
import { FifoQueue } from "./dist/queue.js";
import { SELECTORS } from "./dist/selectors.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.join(__dirname, "dist", "index.js");

async function testFifoQueue() {
  const queue = new FifoQueue();
  const order = [];

  const job1 = queue.enqueue(async () => {
    order.push("start-1");
    await new Promise((r) => setTimeout(r, 40));
    order.push("end-1");
    return 1;
  });

  const ac = new AbortController();
  const job2 = queue.enqueue(
    async () => {
      order.push("should-not-run");
      return 2;
    },
    { signal: ac.signal },
  );
  ac.abort();

  const job3 = queue.enqueue(async () => {
    order.push("start-3");
    await new Promise((r) => setTimeout(r, 15));
    order.push("end-3");
    return 3;
  });

  const [r1, r2, r3] = await Promise.allSettled([job1, job2, job3]);
  assert.equal(r1.status, "fulfilled");
  assert.equal(r1.value, 1);
  assert.equal(r2.status, "rejected");
  assert.equal(r3.status, "fulfilled");
  assert.equal(r3.value, 3);
  assert.deepEqual(order, ["start-1", "end-1", "start-3", "end-3"]);
  console.log("[PASS] FIFO queue serialization & cancellation verified.");

  // Regression check: stopButton selectors must NEVER contain broad substring `*="Stop"`
  // which falsely matches sidebar titles like "Claude Desktop" ("De[stop]").
  for (const sel of SELECTORS.stopButton) {
    assert.ok(
      !/aria-label\*="Stop"\s*i?\]/i.test(sel) && !/mattooltip\*="Stop"\s*i?\]/i.test(sel),
      `Unsafe overly broad stopButton selector detected: ${sel}`,
    );
  }
  // Regression check: turnCompleteIndicators must NEVER match bare `button[aria-label="Copy" i]`
  // which falsely matches per-snippet Copy buttons inside <code-block> during long responses.
  for (const sel of SELECTORS.turnCompleteIndicators) {
    assert.ok(
      !/^button\[aria-label="Copy"\s*i?\]$/i.test(sel.trim()),
      `Unsafe code-block Copy selector in turnCompleteIndicators: ${sel}`,
    );
  }
  console.log("[PASS] stopButton & turnCompleteIndicators selectors verified against false-positives.");
}

async function testMcpServer() {
  const args = process.argv.slice(2);
  const wantLogin = args.includes("--login");
  const liveIdx = args.indexOf("--live");
  const livePrompt = liveIdx !== -1 ? args[liveIdx + 1] || "Reply with exactly: OK" : null;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    stderr: "pipe",
  });

  const client = new Client({ name: "gemini-web-mcp-test", version: "1.0.0" });
  await client.connect(transport);

  try {
    const instructions = client.getInstructions();
    assert.ok(
      instructions && instructions.includes("internal working input"),
      "Expected MCP server instructions for agent-first collaboration",
    );
    console.log("[PASS] MCP server instructions verified (agent-first collaboration mode).");

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "ask_gemini",
      "gemini_login",
      "gemini_new_chat",
      "gemini_status",
      "gemini_upload_files",
    ]);
    const askTool = tools.find((t) => t.name === "ask_gemini");
    assert.ok(askTool?.inputSchema?.properties?.responseMode, "ask_gemini missing responseMode schema");
    console.log(`[PASS] MCP tools registered: ${names.join(", ")}`);

    // Verify fast validation on invalid file paths before touching browser.
    const badFileRes = await client.callTool({
      name: "gemini_upload_files",
      arguments: { files: [path.join(__dirname, "__does_not_exist__.txt")] },
    });
    assert.equal(badFileRes.isError, true);
    assert.match(badFileRes.content[0].text, /\[FILE_UPLOAD_FAILED\]/);
    console.log("[PASS] gemini_upload_files rejects missing files cleanly.");

    const badAskFileRes = await client.callTool({
      name: "ask_gemini",
      arguments: {
        prompt: "Describe this file",
        files: [path.join(__dirname, "__does_not_exist__.txt")],
      },
    });
    assert.equal(badAskFileRes.isError, true);
    assert.match(badAskFileRes.content[0].text, /\[FILE_UPLOAD_FAILED\]/);
    console.log("[PASS] ask_gemini rejects missing file attachments cleanly.");

    const statusRes = await client.callTool({
      name: "gemini_status",
      arguments: { launch: false },
    });
    assert.ok(!statusRes.isError, "gemini_status returned an error");
    const statusJson = JSON.parse(statusRes.content[0].text);
    assert.equal(statusJson.browserRunning, false);
    assert.equal(statusJson.headless, true);
    assert.equal(statusJson.loginPending, false);
    assert.equal(statusJson.queue.pending, 0);
    console.log(
      `[PASS] gemini_status OK (headless: ${statusJson.headless}, browserChannel: ${statusJson.browserChannel}, profileMode: ${statusJson.profileMode}, defaultBrowser: ${statusJson.detectedDefaultBrowser?.name ?? "none"}, userProfileLocked: ${statusJson.detectedDefaultBrowser?.userProfileLocked ?? false}, userDataDir: ${statusJson.detectedDefaultBrowser?.userDataDir ?? "none"})`,
    );

    if (wantLogin) {
      console.log("[INFO] Opening Chrome for interactive Google login (up to 120s)...");
      const loginRes = await client.callTool({
        name: "gemini_login",
        arguments: { waitForLoginSeconds: 120 },
      });
      console.log("[RESULT] gemini_login:", loginRes.content[0].text);
    }

    if (livePrompt) {
      console.log(`[INFO] Sending live prompt to Gemini Web: ${JSON.stringify(livePrompt)}`);
      const askRes = await client.callTool({
        name: "ask_gemini",
        arguments: { prompt: livePrompt, timeoutSeconds: 120 },
      });
      if (askRes.isError) {
        console.error("[FAIL] ask_gemini error:", askRes.content[0].text);
        process.exitCode = 1;
      } else {
        console.log("[PASS] ask_gemini response:\n" + askRes.content[0].text);
      }
    }
  } finally {
    await client.close();
  }
}

async function testMultiInstanceSharedBrowser() {
  const sharedProfile = path.join(os.tmpdir(), `gemini-mcp-shared-test-${Date.now()}`);
  const leader = new GeminiBrowserDriver({
    profileDir: sharedProfile,
    profileMode: "isolated",
    headless: true,
  });
  const follower = new GeminiBrowserDriver({
    profileDir: sharedProfile,
    profileMode: "isolated",
    headless: true,
  });

  try {
    // 1. Leader launches headless Chromium on sharedProfile.
    const leaderStatus = await leader.getStatus({ launch: true });
    assert.equal(leaderStatus.browserRunning, true);
    assert.equal(leaderStatus.headless, true);
    assert.equal(leaderStatus.profileMode, "isolated");

    // 2. Second MCP instance (follower) targets the EXACT SAME profileDir simultaneously:
    //    must attach via local shared CDP instead of crashing with exitCode=21!
    const followerStatus = await follower.getStatus({ launch: true });
    assert.equal(followerStatus.browserRunning, true);
    assert.equal(followerStatus.pageOpen, true);
    assert.equal(followerStatus.profileMode, "shared");
    assert.equal(followerStatus.browserChannel, "shared-cdp");

    // 3. Closing follower disconnects cleanly and leaves leader running untouched.
    await follower.close();
    const leaderStillAlive = await leader.getStatus({ launch: false });
    assert.equal(leaderStillAlive.browserRunning, true);
    assert.equal(leaderStillAlive.pageOpen, true);

    // 4. Closing leader frees profile so follower can seamlessly become the new leader.
    await leader.close();
    const promotedStatus = await follower.getStatus({ launch: true });
    assert.equal(promotedStatus.browserRunning, true);
    assert.equal(promotedStatus.profileMode, "isolated");

    console.log("[PASS] Multi-instance shared headless browser (leader/follower + failover) verified.");
  } finally {
    await follower.close().catch(() => {});
    await leader.close().catch(() => {});
    try {
      fs.rmSync(sharedProfile, { recursive: true, force: true });
    } catch {}
  }
}

await testFifoQueue();
await testMcpServer();
await testMultiInstanceSharedBrowser();
