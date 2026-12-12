import assert from "node:assert/strict";
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const repoRoot = dirname(fileURLToPath(import.meta.url));
const supervisor = join(repoRoot, "browserjack-supervisor.mjs");

function snapshot(buildVersion, fingerprint, approved = true) {
  return {
    appVersion: "26.901.41600",
    buildVersion: String(buildVersion),
    pluginVersion: "26.901.41600",
    fingerprint,
    approved,
    extensionId: "a".repeat(32),
    extensionIds: ["a".repeat(32)],
    nativeHostName: "com.openai.codexextension",
    browserClientPath: "/tmp/fake/browser-client.mjs",
    browserServicePath: "/tmp/fake/browser-service.mjs",
    browserClientSha256: "b".repeat(64),
    browserServiceSha256: "c".repeat(64),
    nativeHostSha256: "d".repeat(64),
    availableBackends: "chrome",
    buildFlavor: "prod",
    nativePipeConnectTimeoutMs: "1000",
  };
}

async function makeFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "browserjack-upgrade-process-"));
  const statePath = join(root, "runtime-state.json");
  const loaderPath = join(root, "runtime-loader.mjs");
  const fingerprintModule = join(root, "fake-fingerprint.mjs");
  const runtimeModule = join(root, "fake-runtime.mjs");
  const fakeCli = join(root, "fake-browserjack.mjs");
  const sessionLog = join(root, "sessions.jsonl");
  const doctorMarker = join(root, "doctor-started");
  const smokeMarker = join(root, "smoke-started");
  const initial = snapshot("1000", "a".repeat(64));
  const client = join(root, "ChatGPT.app/Contents/Resources/plugins/openai-bundled/plugins/chrome/scripts/browser-client.mjs");
  const clientBytes = "verified test browser client\n";
  await mkdir(dirname(client), { recursive: true });
  await writeFile(client, clientBytes);
  initial.browserClientSha256 = createHash("sha256").update(clientBytes).digest("hex");

  await writeFile(statePath, JSON.stringify({
    mode: "approved",
    doctorDelayMs: 0,
    doctorFailure: false,
    snapshot: initial,
    runtime: { ...initial, codexHome: root },
  }));

  await writeFile(fingerprintModule, `
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
export { signedBrowserServicePaths } from ${JSON.stringify(pathToFileURL(join(repoRoot, "browserjack-fingerprint.mjs")).href)};

async function state() {
  return JSON.parse(await readFile(process.env.BROWSERJACK_TEST_STATE, "utf8"));
}

function rejectMode(value) {
  if (value === "missing-native-host") throw new Error("native host is missing");
  if (value === "mismatched-native-host") throw new Error("native host signature mismatch");
}

export async function inspectRuntime({ approvalsFile, signedUpdate } = {}) {
  const current = await state();
  rejectMode(current.mode);
  if (signedUpdate && current.rejectSignature) throw new Error("ChatGPT.app strict signature verification failed");
  const path = approvalsFile ?? join(process.env.HOME, "approvals.json");
  const approved = await readFile(path, "utf8")
    .then(s => JSON.parse(s).fingerprint === current.snapshot.fingerprint).catch(() => false);
  return { ...current.snapshot, approved: approved ||
    (current.mode !== "rejected-fingerprint" && current.snapshot.approved !== false) };
}

export async function writeApproval(path, snapshot, beforeCommit) {
  await beforeCommit?.();
  await writeFile(path, JSON.stringify({fingerprint: snapshot.fingerprint}));
}

export async function resolveRuntime(options) {
  const current = await state();
  rejectMode(current.mode);
  if (!(await inspectRuntime(options)).approved) {
    throw new Error("Unapproved browser runtime fingerprint: " + current.snapshot.fingerprint);
  }
  return { ...current.runtime };
}

`);

  await writeFile(runtimeModule, `
export { resolveRuntime } from ${JSON.stringify(pathToFileURL(fingerprintModule).href)};
`);

  await writeFile(loaderPath, `
const fingerprint = ${JSON.stringify(pathToFileURL(fingerprintModule).href)};
const runtime = ${JSON.stringify(pathToFileURL(runtimeModule).href)};

export async function resolve(specifier, context, nextResolve) {
  if (context.parentURL?.endsWith("/scripts/browserjack-supervisor.mjs")) {
    if (specifier === "./browserjack-fingerprint.mjs") return { url: fingerprint, shortCircuit: true };
    if (specifier === "./browserjack-runtime.mjs") return { url: runtime, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`);

  await writeFile(fakeCli, `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import readline from "node:readline";

const args = process.argv.slice(2);
const statePath = process.env.BROWSERJACK_TEST_STATE;
const sessionLog = process.env.BROWSERJACK_TEST_SESSION_LOG;

function state() {
  return JSON.parse(readFileSync(statePath, "utf8"));
}

function log(value) {
  appendFileSync(sessionLog, JSON.stringify(value) + "\\n");
}

if (args.includes("doctor")) {
  const current = state();
  if (process.env.BROWSERJACK_TEST_DOCTOR_MARKER) writeFileSync(process.env.BROWSERJACK_TEST_DOCTOR_MARKER, "started\\n");
  if (current.doctorDelayMs) await delay(current.doctorDelayMs);
  if (current.doctorFailure) {
    process.stderr.write("rejected browser fingerprint\\n");
    process.exit(1);
  }
  if (current.doctorInvalid) {
    process.stdout.write("{}\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ ready: true, checks: [{ id: "live", status: "pass" }] }) + "\\n");
  process.exit(0);
}

if (args[0] !== "run") process.exit(0);
const session = { kind: "session-start", pid: process.pid, sessionId: "browserjack-" + process.pid };
log(session);
process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "child/ready", params: { pid: process.pid } }) + "\\n");

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  log({ kind: "request", pid: process.pid, id: message.id, method: message.method, tool: message.params?.name, args: message.params?.arguments, meta: message.params?._meta, code: message.params?.arguments?.code });
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { instructions: "fake" } }) + "\\n");
  } else if (message.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "js", inputSchema: { type: "object" } }] } }) + "\\n");
  } else if (message.method === "tools/call" && message.params?.arguments?.title === "Verify Local Chrome bridge") {
    writeFileSync(process.env.BROWSERJACK_TEST_SMOKE_MARKER, "started\\n");
    const finish = () => {
      const result = state().smokeFailure
        ? {isError: true, content: [{type: "text", text: "Chrome fixture could not be read"}]}
        : {content: [{type: "text", text: JSON.stringify({title: "Example Domain", chromeAvailable: true})}]};
      process.stdout.write(JSON.stringify({jsonrpc: "2.0", id: message.id, result}) + "\\n");
    };
    void delay(state().smokeDelayMs ?? 0).then(finish);
  } else if (message.method === "tools/call" && message.id !== 99) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "fake browser action" }] } }) + "\\n");
  }
});
`);
  await chmod(fakeCli, 0o755);

  const children = new Set();
  t.after(async () => {
    for (const child of children) await stopProcess(child);
    await rm(root, { recursive: true, force: true });
  });

  return {
    root,
    statePath,
    loaderPath,
    fakeCli,
    sessionLog,
    doctorMarker,
    smokeMarker,
    client,
    children,
  };
}

async function writeState(info, updates) {
  const current = JSON.parse(await readFile(info.statePath, "utf8"));
  await writeFile(info.statePath, JSON.stringify({ ...current, ...updates }));
}

function launch(info, extraEnv = {}) {
  const child = spawn(process.execPath, [
    "--experimental-loader", info.loaderPath,
    supervisor, "--", info.fakeCli, "run",
  ], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NODE_NO_WARNINGS: "1",
      HOME: info.root,
      CHATGPT_APP_PATH: join(info.root, "ChatGPT.app"),
      BROWSERJACK_MANIFEST_PATH: join(info.root, "manifest.json"),
      BROWSERJACK_APPROVAL_FILE: join(info.root, "approvals.json"),
      BROWSERJACK_RUNTIME_POLL_MS: "1000",
      BROWSERJACK_TEST_STATE: info.statePath,
      BROWSERJACK_TEST_SESSION_LOG: info.sessionLog,
      BROWSERJACK_TEST_DOCTOR_MARKER: info.doctorMarker,
      BROWSERJACK_TEST_SMOKE_MARKER: info.smokeMarker,
      BROWSERJACK_AUTO_REVIEW_SIGNED_UPDATES: "false",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = [];
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    for (const line of chunk.split("\n").filter(Boolean)) {
      try { lines.push(JSON.parse(line)); } catch { /* diagnostics are ignored */ }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const run = { child, lines, logPath: info.sessionLog, get stderr() { return stderr; } };
  info.children.add(child);
  return run;
}

function waitFor(predicate, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for simulated upgrade state")), timeoutMs);
    const poll = async () => {
      let value;
      try { value = await predicate(); } catch (error) { clearTimeout(timer); reject(error); return; }
      if (value) { clearTimeout(timer); resolve(value); return; }
      setTimeout(poll, 20);
    };
    poll();
  });
}

function waitForResponse(run, id) {
  return waitFor(() => run.lines.find((message) => message.id === id), 20_000).catch(async (error) => {
    let log = "";
    try { log = await readFile(run.logPath, "utf8"); } catch { /* no log yet */ }
    throw new Error(`${error.message}; stderr=${run.stderr}; lines=${JSON.stringify(run.lines)}; child=${run.child.exitCode}/${run.child.signalCode}; log=${log}`);
  });
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    waitForExit(child),
    new Promise((resolve) => setTimeout(resolve, 2_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

async function readJsonLines(path) {
  let source = "";
  try { source = await readFile(path, "utf8"); } catch (error) { if (error.code !== "ENOENT") throw error; }
  return source.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
}

function send(child, message) {
  child.stdin.write(JSON.stringify(message) + "\n");
}

test("isolated tab cleanup finishes exactly the turn that ran the action", async (t) => {
  const info = await makeFixture(t);
  const bridge = launch(info);
  await waitFor(() => bridge.lines.some(message => message.method === "child/ready"));
  send(bridge.child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitForResponse(bridge, 1);

  const directive = "// Local Chrome: close temporary tabs after this call";
  const code = "read the test page";
  const metadataKey = "x-codex-turn-metadata";
  const request = {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "js", arguments: { code: directive + "\n" + code } },
  };
  send(bridge.child, request);
  const response = await waitForResponse(bridge, 2);
  assert.equal(response.result.content[0].text, "fake browser action");
  assert.match(response.result.content[1].text, /finished the isolated browser turn/);

  const calls = (await readJsonLines(info.sessionLog)).filter(entry => entry.method === "tools/call");
  assert.deepEqual(calls.map(entry => entry.tool), ["js", "turn_ended", "js_reset"]);
  const [action, cleanup, reset] = calls;
  const metadata = action.meta[metadataKey];
  assert.match(metadata.session_id, /^local-chrome-scoped-/);
  assert.equal(action.code, code);
  assert.deepEqual(cleanup.args, {
    hook_event_name: "Stop", session_id: metadata.session_id, turn_id: metadata.turn_id,
  });
  assert.deepEqual(cleanup.meta[metadataKey], metadata);
  assert.deepEqual(reset.meta[metadataKey], metadata);
  assert.deepEqual(reset.args, {});

  const hostMetadata = { session_id: "host-test", turn_id: "host-turn" };
  send(bridge.child, { ...request, id: 3, params: { ...request.params, _meta: { [metadataKey]: hostMetadata } } });
  const refused = await waitForResponse(bridge, 3);
  assert.equal(refused.result.isError, true);
  assert.equal((await readJsonLines(info.sessionLog)).some(entry => entry.id === 3), false);
});

test("idle sleep waits for browser work and passive probes cannot wake it", async (t) => {
  const info = await makeFixture(t);
  const bridge = launch(info, { BROWSERJACK_IDLE_TIMEOUT_MS: "300" });
  const rpc = (id, method, params = {}) => {
    send(bridge.child, { jsonrpc: "2.0", id, method, params });
    return waitForResponse(bridge, id);
  };
  const childRequests = () => readJsonLines(info.sessionLog);
  const resets = async () => (await childRequests()).filter(entry => entry.tool === "js_reset");
  await rpc(1, "initialize");
  await rpc(2, "tools/call", { name: "js", arguments: { code: "open tab" } });
  for (const id of [3, 4, 5]) {
    await new Promise(resolve => setTimeout(resolve, 100));
    await rpc(id, "browserjack/health-watch", { name: "js" });
  }
  await waitFor(() => bridge.stderr.includes("Chrome worker sleeping after 300 ms"));
  assert.equal((await resets()).length, 1);
  const sleeping = await rpc(6, "browserjack/health-watch", { name: "js" });
  assert.equal(sleeping.result.workerSleeping, true);
  assert.equal((await childRequests()).some(entry => entry.id === 6), false);
  await rpc(7, "tools/list");
  assert.equal((await rpc(8, "browserjack/health-watch", { name: "js" })).result.workerSleeping, true);

  const notice = await rpc(9, "tools/call", { name: "js", arguments: { code: "use old handle" } });
  assert.equal(notice.result.isError, true);
  assert.match(notice.result.content[0].text, /This call was not executed.*existing Chrome tab ID/s);
  assert.equal((await childRequests()).some(entry => entry.id === 9), false);
  const resumed = await rpc(10, "tools/call", { name: "js", arguments: { code: "reopen same tab" } });
  assert.equal(resumed.result.content[0].text, "fake browser action");
  assert.equal((await childRequests()).filter(entry => entry.kind === "session-start").length, 1);

  // This fake browser request deliberately never responds.
  send(bridge.child, { jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "js" } });
  await waitFor(() => childRequests().then(entries => entries.some(entry => entry.id === 99)));
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal((await resets()).length, 1);
});

test("a fresh signed-client call wakes the worker without a rejected first call", async (t) => {
  const info = await makeFixture(t);
  const bridge = launch(info, { BROWSERJACK_IDLE_TIMEOUT_MS: "200" });
  const rpc = (id, method, params = {}) => {
    send(bridge.child, { jsonrpc: "2.0", id, method, params });
    return waitForResponse(bridge, id);
  };
  const init = await rpc(1, "initialize");
  assert.match(init.result.instructions, /Current verified browser bootstrap.*one js call/s);
  await waitFor(() => bridge.stderr.includes("Chrome worker sleeping after 200 ms"));
  const repeatedInit = await rpc(2, "initialize");
  assert.match(repeatedInit.result.instructions, /savedTabId/);
  const sleeping = await rpc(3, "browserjack/health-watch", { name: "js" });
  assert.equal(sleeping.result.workerSleeping, true);

  const url = pathToFileURL(join(info.root,
    "ChatGPT.app/Contents/Resources/plugins/openai-bundled/plugins/chrome/scripts/browser-client.mjs")).href;
  const code = `var client = await import(${JSON.stringify(url)}); globalThis.agent = await client.setupBrowserRuntime(); await chrome.tabs.get("42");`;
  const result = await rpc(4, "tools/call", { name: "js", arguments: { code } });
  assert.equal(result.result.content[0].text, "fake browser action");
  const records = await readJsonLines(info.sessionLog);
  assert.equal(records.filter(entry => entry.kind === "request" && entry.id === 4).length, 1);
  assert.equal(records.filter(entry => entry.kind === "session-start").length, 1);
  assert.match(bridge.stderr, /wake call ms=\d+ outcome=ok source=hosted/);
});

test("an unreplied tool call no longer prevents sleep after its deadline", async (t) => {
  const info = await makeFixture(t);
  const bridge = launch(info, { BROWSERJACK_IDLE_TIMEOUT_MS: "200" });
  send(bridge.child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitForResponse(bridge, 1);
  send(bridge.child, {
    jsonrpc: "2.0", id: 99, method: "tools/call",
    params: { name: "js", arguments: { timeout_ms: 300 } },
  });
  await waitFor(() => readJsonLines(info.sessionLog).then(entries => entries.some(entry => entry.id === 99)));
  await new Promise(resolve => setTimeout(resolve, 260));
  assert.doesNotMatch(bridge.stderr, /Chrome worker sleeping/);
  await waitFor(() => bridge.stderr.includes("Chrome worker sleeping after 200 ms"));
  send(bridge.child, { jsonrpc: "2.0", id: 2, method: "browserjack/health-watch", params: { name: "js" } });
  assert.equal((await waitForResponse(bridge, 2)).result.workerSleeping, true);
});

test("compatible generation replacement uses a fresh supervisor and BrowserJack session", async (t) => {
  const info = await makeFixture(t);
  const first = launch(info);
  await waitFor(() => first.lines.some((message) => message.method === "child/ready"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  send(first.child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.match((await waitForResponse(first, 1)).result.instructions, /fake$/);
  send(first.child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  send(first.child, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  await waitForResponse(first, 2);
  send(first.child, {
    jsonrpc: "2.0",
    id: 98,
    method: "tools/call",
    params: {
      name: "js",
      arguments: {
        code: 'await import("file:///tmp/test/.codex/plugins/cache/openai-bundled/chrome/26.901.20858/scripts/browser-client.mjs")',
      },
    },
  });
  const staleImport = await waitForResponse(first, 98);
  assert.equal(staleImport.result?.isError, true);
  assert.match(staleImport.result.content[0].text, /Current verified browser bootstrap/);
  assert.equal((await readJsonLines(info.sessionLog)).some((entry) => entry.kind === "request" && entry.id === 98), false);
  send(first.child, { jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "js", arguments: { code: "old action" } } });
  await waitFor(() => readJsonLines(info.sessionLog).then((entries) => entries.some((entry) => entry.kind === "request" && entry.id === 99)));

  const nextSnapshot = snapshot("1001", "e".repeat(64));
  nextSnapshot.browserClientSha256 = createHash("sha256").update(await readFile(info.client)).digest("hex");
  await writeState(info, {
    mode: "compatible-pending",
    doctorDelayMs: 2_000,
    doctorFailure: false,
    snapshot: nextSnapshot,
    runtime: { ...nextSnapshot, codexHome: info.root },
  });
  // Simulate the native-host registration change that triggers the file watcher.
  await writeFile(join(info.root, "manifest.json"), "{}\n");
  await waitFor(() => readFile(info.doctorMarker, "utf8").then(() => true, () => false));

  send(first.child, { jsonrpc: "2.0", id: 100, method: "tools/call", params: { name: "js", arguments: { code: "must be blocked" } } });
  const blockedDuringValidation = await waitForResponse(first, 100);
  assert.equal(blockedDuringValidation.error?.code, -32001, `${JSON.stringify(blockedDuringValidation)} stderr=${first.stderr}`);
  const firstExit = await waitForExit(first.child);
  assert.equal(firstExit.code, 0);
  assert.equal(first.lines.filter((message) => message.id === 99).length, 1);
  assert.equal(first.lines.filter((message) => message.id === 100).length, 1);
  assert.match(first.lines.find((message) => message.id === 99).error.message, /fresh MCP session/);

  const second = launch(info);
  send(second.child, { jsonrpc: "2.0", id: 10, method: "initialize", params: {} });
  await waitForResponse(second, 10);
  send(second.child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  // Keep the pre-upgrade client path and do not request a fresh tool list.
  const oldPath = pathToFileURL(join(info.root, ".codex/plugins/cache/openai-bundled/chrome/26.901.20858/scripts/browser-client.mjs")).href;
  const action = "globalThis.agent = await client.setupBrowserRuntime(); await tab.title();";
  send(second.child, {
    jsonrpc: "2.0", id: 12, method: "tools/call",
    params: { name: "js", arguments: { code: `var client = await import(${JSON.stringify(oldPath)}); ${action}` } },
  });
  assert.match((await waitForResponse(second, 12)).result?.content?.[0]?.text, /fake browser action/);

  const sessions = (await readJsonLines(info.sessionLog)).filter((entry) => entry.kind === "session-start");
  assert.equal(sessions.length, 2);
  assert.notEqual(first.child.pid, second.child.pid);
  assert.notEqual(sessions[0].pid, sessions[1].pid);
  const secondRequests = (await readJsonLines(info.sessionLog)).filter(
    (entry) => entry.kind === "request" && entry.pid === sessions[1].pid,
  );
  assert.equal(secondRequests.some((entry) => entry.id === 99), false);
  assert.equal(secondRequests.some((entry) => entry.method === "tools/list"), false);
  assert.deepEqual(secondRequests.filter((entry) => entry.id === 12).map((entry) => entry.code),
    [`var client = await import(${JSON.stringify(pathToFileURL(info.client).href)}); ${action}`]);
  await stopProcess(second.child);
});

test("a changed fingerprint stays blocked until its reviewed approval appears", async t => {
  const info = await makeFixture(t);
  const run = launch(info);
  send(run.child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitForResponse(run, 1);

  const update = snapshot("1001", "e".repeat(64), false);
  await writeState(info, { snapshot: update, runtime: { ...update, codexHome: info.root } });
  await writeFile(join(info.root, "manifest.json"), "{}\n");
  await waitFor(() => run.stderr.includes("Unapproved browser runtime fingerprint"));
  send(run.child, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "js", arguments: { code: "blocked" } } });
  assert.equal((await waitForResponse(run, 2)).error?.code, -32001);
  await assert.rejects(readFile(info.doctorMarker), { code: "ENOENT" });

  const exit = waitForExit(run.child);
  await writeState(info, { snapshot: { ...update, approved: true } });
  await writeFile(join(info.root, "approvals.json"), "{}\n");
  await waitFor(() => readFile(info.doctorMarker, "utf8").then(() => true, () => false));
  assert.equal((await exit).code, 0);
});

test("exit code zero without a passing live doctor cannot activate the update", async t => {
  const info = await makeFixture(t);
  const run = launch(info);
  send(run.child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitForResponse(run, 1);
  const update = snapshot("1001", "a".repeat(64));
  await writeState(info, { doctorInvalid: true, snapshot: update, runtime: { ...update, codexHome: info.root } });
  await writeFile(join(info.root, "manifest.json"), "{}\n");
  await waitFor(() => run.stderr.includes("live compatibility test failed"));
  send(run.child, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "js", arguments: { code: "blocked" } } });
  assert.equal((await waitForResponse(run, 2)).error?.code, -32001);
  assert.equal(run.child.exitCode, null);
});

test("missing hosts, mismatches, and rejected fingerprints stay fail-closed", async (t) => {
  const info = await makeFixture(t);
  const cases = [
    ["missing-native-host", 201],
    ["mismatched-native-host", 202],
    ["rejected-fingerprint", 203],
  ];
  for (const [mode, id] of cases) {
    const rejected = snapshot("2000", "f".repeat(64), mode !== "rejected-fingerprint");
    await writeState(info, {
      mode,
      doctorDelayMs: 0,
      doctorFailure: false,
      snapshot: rejected,
      runtime: { ...rejected, codexHome: info.root },
    });
    const run = launch(info);
    await waitFor(() => run.stderr.includes("Local Chrome blocked"));
    send(run.child, { jsonrpc: "2.0", id, method: "tools/call", params: { name: "js", arguments: { code: "blocked" } } });
    const response = await waitForResponse(run, id);
    assert.equal(response.error?.code, -32001);
    assert.equal((await readJsonLines(info.sessionLog)).some((entry) => entry.kind === "request" && entry.id === id), false);
    await assert.rejects(readFile(info.doctorMarker), { code: "ENOENT" });
    assert.equal(run.child.exitCode, null);
    await stopProcess(run.child);
  }
});

test("automatic review records a new fingerprint only after the disposable-tab test passes", async t => {
  const info = await makeFixture(t);
  const optedIn = { BROWSERJACK_AUTO_REVIEW_SIGNED_UPDATES: "true" };
  const run = launch(info, optedIn);
  send(run.child, {jsonrpc: "2.0", id: 1, method: "initialize", params: {}});
  await waitForResponse(run, 1);

  const update = snapshot("1002", "e".repeat(64), false);
  await writeState(info, {
    smokeDelayMs: 1200, snapshot: update,
    runtime: { ...update, codexHome: info.root, browserClientPath: info.client },
  });
  await writeFile(join(info.root, "manifest.json"), "{}\n");
  await waitFor(() => readFile(info.smokeMarker, "utf8").then(() => true, () => false));
  const approvals = join(info.root, "approvals.json");
  await assert.rejects(readFile(approvals), {code: "ENOENT"});
  send(run.child, {jsonrpc: "2.0", id: 2, method: "tools/call", params: {name: "js", arguments: {code: "hosted work"}}});
  assert.equal((await waitForResponse(run, 2)).error?.code, -32001);
  await waitFor(() => run.stderr.includes("Automatic browser runtime review passed"));
  assert.equal((await waitForExit(run.child)).code, 0);
  assert.equal(JSON.parse(await readFile(approvals, "utf8")).fingerprint, update.fingerprint);

  const next = launch(info, optedIn);
  send(next.child, {jsonrpc: "2.0", id: 3, method: "initialize", params: {}});
  assert.ok((await waitForResponse(next, 3)).result);
  send(next.child, {jsonrpc: "2.0", id: 4, method: "tools/call", params: {name: "js", arguments: {code: "hosted work"}}});
  assert.match((await waitForResponse(next, 4)).result?.content?.[0]?.text, /fake browser action/);
});

test("automatic review drops its candidate if the runtime changes during the smoke test", async t => {
  const info = await makeFixture(t);
  const update = snapshot("1002", "e".repeat(64), false);
  await writeState(info, {
    smokeDelayMs: 1200, snapshot: update,
    runtime: { ...update, codexHome: info.root, browserClientPath: info.client },
  });
  const run = launch(info, {BROWSERJACK_AUTO_REVIEW_SIGNED_UPDATES: "true"});
  await waitFor(() => readFile(info.smokeMarker, "utf8").then(() => true, () => false));
  await writeFile(join(info.root, "manifest.json"), "{}\n");
  await waitFor(() => run.stderr.includes("Signed runtime changed during automatic review"));
  await assert.rejects(readFile(join(info.root, "approvals.json")), {code: "ENOENT"});
});

for (const [name, failure, expected] of [
  ["signature failure", {rejectSignature: true}, /strict signature verification failed/],
  ["doctor failure", {doctorFailure: true}, /Live doctor failed/],
  ["Chrome test failure", {smokeFailure: true}, /Chrome smoke test failed/],
]) {
  test(`automatic review leaves the runtime blocked on ${name}`, async t => {
    const info = await makeFixture(t);
    const update = snapshot("1002", "e".repeat(64), false);
    await writeState(info, {
      ...failure, snapshot: update,
      runtime: { ...update, codexHome: info.root, browserClientPath: info.client },
    });
    const run = launch(info, {BROWSERJACK_AUTO_REVIEW_SIGNED_UPDATES: "true"});
    await waitFor(() => run.stderr.includes("automatic browser runtime review failed:"));
    assert.match(run.stderr, expected);
    await assert.rejects(readFile(join(info.root, "approvals.json")), {code: "ENOENT"});
    if (failure.rejectSignature) await assert.rejects(readFile(info.doctorMarker), {code: "ENOENT"});
    if (!failure.smokeFailure) await assert.rejects(readFile(info.smokeMarker), {code: "ENOENT"});
    send(run.child, {jsonrpc: "2.0", id: 5, method: "initialize", params: {}});
    assert.equal((await waitForResponse(run, 5)).error?.code, -32001);
  });
}
