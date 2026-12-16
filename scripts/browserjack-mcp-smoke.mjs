#!/usr/bin/env node

import { forgetExample, smokeConsent, smokePermissionStore } from "./browserjack-smoke-consent.mjs";
import { inspectRuntime } from "./browserjack-fingerprint.mjs";
import { homedir } from "node:os";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const launcher = process.env.BROWSERJACK_COMMAND ?? resolve(repoRoot, "scripts/browserjack-current.sh");
const args = process.argv.slice(2);
const forget = args.length === 1 && args[0] === "--forget-example";
if (!forget && args.length && (args.length !== 2 || args[0] !== "--candidate-cli")) {
  throw new Error("Usage: browserjack-mcp-smoke.mjs [--candidate-cli PATH | --forget-example]");
}
const candidateCli = args[1];
const candidateRuntime = candidateCli ? JSON.parse(process.env.BROWSERJACK_VALIDATED_RUNTIME_JSON) : null;
const interactive = !candidateCli && Boolean(process.stdin.isTTY && process.stderr.isTTY);
const consentDir = resolve(homedir(), ".config/chatgpt-browser-bridge");
let store = null;
if (forget) {
  await forgetExample(consentDir);
  console.log("Removed the direct smoke test permission for https://example.com.");
  process.exit(0);
}
if (interactive && !process.env.BROWSERJACK_COMMAND &&
    !process.env.CHATGPT_APP_PATH && !process.env.BROWSERJACK_MANIFEST_PATH) {
  const runtime = await inspectRuntime();
  if (!runtime.approved) throw Error("Browser runtime approval required");
  store = smokePermissionStore(consentDir, runtime.fingerprint);
}
const consent = smokeConsent(interactive, undefined, store);
const timeoutMs = interactive ? 120_000 : 45_000;
const child = spawn(candidateCli ? process.execPath : launcher, candidateCli ? [candidateCli, "run"] : ["run"], {
  cwd: candidateRuntime?.codexHome ?? repoRoot,
  detached: true,
  env: process.env,
  shell: false,
  stdio: ["pipe", "pipe", "pipe"],
});

let stderr = "";
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => {
  stderr = `${stderr}${chunk}`.slice(-16_384);
});

const pending = new Map();
const lines = createInterface({ input: child.stdout });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message || typeof message !== "object") return;
  // Server requests have an independent ID space, even during tools/call.
  if (Object.hasOwn(message, "method")) {
    if (typeof message.id === "string" || Number.isSafeInteger(message.id)) {
      void consent.respond(message, pending.has(3)).then(response => {
        if (child.stdin.writable && !child.stdin.destroyed) send(response);
      });
    }
    return;
  }
  const waiter = pending.get(message.id);
  if (waiter) {
    pending.delete(message.id);
    waiter.resolve(message);
  }
});

function send(message) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

function request(id, method, params) {
  return new Promise((resolveRequest, rejectRequest) => {
    pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function rejectPending(error) {
  for (const waiter of pending.values()) waiter.reject(error);
  pending.clear();
}

process.once("SIGTERM", () => rejectPending(new Error("Chrome smoke test was interrupted")));

child.once("error", (error) => rejectPending(new Error(`BrowserJack process failed to start: ${error.message}`)));
child.once("exit", (code, signal) => {
  if (pending.size === 0) return;
  rejectPending(new Error(`BrowserJack exited before completing MCP smoke (${signal ?? `code ${code ?? 1}`})`));
});

const timeout = setTimeout(() => {
  rejectPending(new Error("BrowserJack MCP smoke test timed out"));
  if (child.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The child may already have exited.
    }
  }
}, timeoutMs);

try {
  const initialized = await request(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: interactive ? { elicitation: {} } : {},
    clientInfo: { name: "chatgpt-browser-bridge-smoke", version: "1" },
  });
  if (initialized.error) throw new Error(`MCP initialize failed: ${initialized.error.message}`);

  send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  const toolsResponse = await request(2, "tools/list", {});
  const tools = toolsResponse.result?.tools ?? [];
  if (!tools.some((tool) => tool.name === "js")) throw new Error("BrowserJack did not expose the js tool");

  const instructions = initialized.result?.instructions ?? "";
  const browserClientUrl = candidateRuntime
    ? pathToFileURL(candidateRuntime.browserClientPath).href
    : instructions.match(/file:\/\/\S+browser-client\.mjs/)?.[0];
  if (!browserClientUrl) throw new Error("BrowserJack did not expose its verified browser-client URL");

  const sessionId = `bridge-smoke-${randomUUID()}`;
  const smokeUrl = `https://example.com/#${sessionId}`;
  const code = `
    var smokeStage = 'import-client';
    var smokeTab;
    try {
    var smokeClient = await import(${JSON.stringify(browserClientUrl)});
    smokeStage = 'setup-runtime';
    globalThis.agent = await smokeClient.setupBrowserRuntime();
    smokeStage = 'list-browsers';
    var smokeBackends = await agent.browsers.list();
    if (!smokeBackends.some((backend) => backend.family === "chrome")) {
      await new Promise((resolveRetry) => setTimeout(resolveRetry, 2000));
      smokeBackends = await agent.browsers.list();
    }
    var smokeBackendSummary = smokeBackends.map((backend) => ({
      family: backend.family,
      name: backend.name,
      type: backend.type,
    }));
    var smokeChrome;
    smokeStage = 'get-chrome';
    try {
      smokeChrome = await agent.browsers.get("chrome");
    } catch (error) {
      throw new Error(
        "Chrome unavailable; backends=" + JSON.stringify(smokeBackendSummary) +
        "; cause=" + String(error),
      );
    }
    smokeStage = 'browser-documentation';
    await smokeChrome.documentation();
    smokeStage = 'create-tab';
    smokeTab = await smokeChrome.tabs.new();
    smokeStage = 'navigate-example';
    await smokeTab.goto(${JSON.stringify(smokeUrl)});
    smokeStage = 'wait-dom';
    await smokeTab.playwright.waitForLoadState({ state: "domcontentloaded", timeoutMs: 10000 });
    smokeStage = 'read-title';
    var smokeTitle = await smokeTab.title();
    if (await smokeTab.url() !== ${JSON.stringify(smokeUrl)}) throw new Error('Wrong smoke tab URL');
    smokeStage = 'close-tab';
    await smokeTab.close();
    smokeTab = undefined;
    nodeRepl.write(JSON.stringify({
      chromeAvailable: smokeBackends.some((backend) => backend.family === "chrome" || backend.type === "extension"),
      title: smokeTitle,
    }));
    } catch (error) { throw new Error('smoke_stage=' + smokeStage + ': ' + String(error)); }
    finally { if (smokeTab) { try { await smokeTab.close(); } catch { nodeRepl.write('smoke_cleanup_failed=true'); } } }
  `;
  const toolResponse = await request(3, "tools/call", {
    name: "js",
    arguments: { code, title: "Verify Local Chrome bridge" },
    _meta: {
      "x-codex-turn-metadata": {
        installation_id: sessionId,
        session_id: sessionId,
        thread_id: sessionId,
        turn_id: "turn-1",
        request_kind: "agent",
        turn_started_at_unix_ms: Date.now(),
      },
    },
  });
  if (toolResponse.error || toolResponse.result?.isError === true) {
    const failure = JSON.stringify(toolResponse.error ?? toolResponse.result ?? {});
    throw new Error(`BrowserJack browser smoke call failed: ${failure}`);
  }

  const text = toolResponse.result?.content?.find(block => block?.type === "text")?.text;
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    throw new Error("Chrome smoke did not return a JSON result");
  }
  if (report?.title !== "Example Domain" || report?.chromeAvailable !== true) {
    throw new Error("Chrome smoke did not return the expected fixture title and backend");
  }

  console.log("example_consent=" + await consent.complete());
  console.log("mcp_initialized=true");
  console.log("js_tool_discovered=true");
  console.log("chrome_backend_available=true");
  console.log("example_title=Example Domain");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  if (stderr) console.error(`browserjack_stderr=${stderr}`);
  process.exitCode = 1;
} finally {
  consent.close();
  clearTimeout(timeout);
  child.stdin.end();
  lines.close();
  const forcedStop = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    }
  }, 2_500);
  forcedStop.unref();
  if (child.pid) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      // Child already exited.
    }
  }
}
