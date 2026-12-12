#!/usr/bin/env node

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { inspectRuntime, signedBrowserServicePaths, writeApproval } from "./browserjack-fingerprint.mjs";
import { resolveRuntime } from "./browserjack-runtime.mjs";
import { bootstrapGuidance, addGuidance, missingVersionedClient, startsWithBrowserSetup, useVerifiedBrowserClient, stripReleaseDirective } from "./browserjack-guidance.mjs";
import { consumeInternalResponse, invokeInternalRequest } from "./browserjack-internal-rpc.mjs";
import { idleTimeoutMs, isLocalBrowserMethod, passiveHealthMethod, sleepingHealthResponse } from "./browserjack-idle.mjs";

const defaultManifest = join(
  process.env.HOME || "/unknown",
  "Library/Application Support/Google/Chrome/NativeMessagingHosts/com.openai.codexextension.json",
);
const defaultApp = "/Applications/ChatGPT.app";
const defaultApprovalsFile = join(
  process.env.HOME || "/unknown",
  ".config/chatgpt-browser-bridge/browser-runtime-approvals.json",
);
const defaultPollMs = 5_000;
const defaultFullInspectionMs = 300_000;
const defaultTabCleanupQuietMs = 5 * 60_000;
const browserTurnMetadataKey = "x-codex-turn-metadata";
const maxDiagnosticBytes = 16_384;
// Cold-starting the verified Node REPL can exceed five seconds after a desktop update.
// Keep initialization bounded, but allow one normal runtime startup to complete.
const mcpHandshakeTimeoutMs = 15_000;
const maxPendingMcpMessages = 32;
const maxPendingMcpBytes = 1_048_576;
const mcpInitializationErrorCode = -32002;
const unapprovedFingerprint = "Unapproved browser runtime fingerprint:";

function parseMcpMessage(line) {
  try {
    const value = JSON.parse(line);
    if (value === null || Array.isArray(value) || typeof value !== "object") return null;
    return value;
  } catch {
    return null;
  }
}

function browserTurnMetadata(id, turnId) {
  return {
    installation_id: id,
    session_id: id,
    thread_id: id,
    turn_id: turnId,
    request_kind: "agent",
    turn_started_at_unix_ms: Date.now(),
  };
}

function sameRpcId(left, right) {
  return (typeof left === "string" || typeof left === "number" || left === null) &&
    (typeof right === "string" || typeof right === "number" || right === null) &&
    left === right;
}

const defaultBrowserCallTimeoutMs = 30_000;
export function requestLifetime(request) {
  const timeout = request?.params?.name === "js" && request.params.arguments?.timeout_ms;
  return Number.isSafeInteger(timeout) && timeout > 0 ? timeout : defaultBrowserCallTimeoutMs;
}

export function mcpMessageDisposition(phase, message) {
  if (message?.method === "initialize") return "initialize";
  if (message?.method === "notifications/initialized") return "initialized";
  return phase === "ready" ? "forward" : "buffer";
}

export function pendingMcpMessageFits(count, bytes, line) {
  return count < maxPendingMcpMessages &&
    bytes + Buffer.byteLength(`${line}\n`) <= maxPendingMcpBytes;
}

export function replayInitialization(line, id) {
  const message = parseMcpMessage(line);
  if (!message || message.method !== "initialize") {
    throw new Error("Cannot replay a non-initialize MCP message");
  }
  return JSON.stringify({ ...message, id });
}

export function initializationError(line, reason) {
  const message = parseMcpMessage(line);
  if (message === null || !Object.prototype.hasOwnProperty.call(message, "id")) return null;
  return `${JSON.stringify({
    jsonrpc: "2.0",
    id: message.id,
    error: {
      code: mcpInitializationErrorCode,
      message: `MCP initialization is pending: ${reason}`,
    },
  })}\n`;
}

function numberEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value >= 1_000 && value <= 60_000 ? value : fallback;
}

function durationEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value >= 60_000 && value <= 3_600_000 ? value : fallback;
}

async function statToken(path) {
  try {
    const details = await stat(path);
    return [
      details.dev,
      details.ino,
      details.mode,
      details.size,
      details.mtimeMs,
      details.ctimeMs,
    ].join(":");
  } catch (error) {
    return `error:${error?.code ?? error?.name ?? "unknown"}`;
  }
}

export async function runtimeChangeStamp({
  appPath = defaultApp,
  manifestPath = defaultManifest,
  approvalsFile,
  arch = process.arch,
} = {}) {
  const pluginPath = join(appPath, "Contents/Resources/plugins/openai-bundled/plugins/chrome");
  const paths = [
    appPath,
    join(appPath, "Contents/Info.plist"),
    join(appPath, "Contents/MacOS/ChatGPT"),
    join(appPath, "Contents/_CodeSignature/CodeResources"),
    join(pluginPath, ".codex-plugin/plugin.json"),
    join(pluginPath, "scripts/extension-ids.json"),
    join(pluginPath, "scripts/extension-id.json"),
    join(pluginPath, "scripts/browser-client.mjs"),
    ...signedBrowserServicePaths(appPath),
    join(pluginPath, "extension-host/macos", arch, "ChatGPT for Chrome"),
    manifestPath,
  ];
  if (approvalsFile) paths.push(approvalsFile);
  paths.push(process.env.BROWSERJACK_RUNTIME_REGISTRY ??
    join(homedir(), "Library/Application Support/OpenAI/Codex/chrome-native-hosts-v2.json"));
  let manifestMarker = "";
  try {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (typeof manifest.path === "string" && manifest.path.length > 0) {
      paths.push(manifest.path);
    } else {
      manifestMarker = "manifest-path-missing";
    }
  } catch (error) {
    manifestMarker = `manifest-read:${error?.code ?? error?.name ?? "unknown"}`;
  }

  const uniquePaths = [...new Set(paths)];
  const tokens = await Promise.all(uniquePaths.map(async (path) => (
    `${path}\u0000${await statToken(path)}`
  )));
  return `${manifestMarker}\n${tokens.join("\n")}`;
}

export function runtimeInspectionReason({
  previousStamp = null,
  currentStamp = null,
  blockedRetryable = false,
  blockedRetryAt = 0,
  lastInspectionAt = 0,
  fullInspectionMs = defaultFullInspectionMs,
  now = Date.now(),
} = {}) {
  if (previousStamp === null || currentStamp !== previousStamp) return "change";
  if (blockedRetryable && now >= blockedRetryAt) return "retry";
  return now - lastInspectionAt >= fullInspectionMs ? "periodic" : null;
}

export function canPollRuntime({
  stopping = false,
  transitioning = false,
  inspectionInFlight = false,
} = {}) {
  return !stopping && !transitioning && !inspectionInFlight;
}

export function runtimeGeneration(runtime) {
  return [
    runtime.fingerprint,
    runtime.appVersion,
    runtime.buildVersion,
    runtime.pluginVersion,
    Array.isArray(runtime.extensionIds) ? runtime.extensionIds.join(",") : "",
  ].map((value) => String(value ?? "")).join("\u0000");
}

export function generationChanged(previous, current) {
  return runtimeGeneration(previous) !== runtimeGeneration(current);
}

export function shouldRevalidateRuntime({
  activeSnapshot,
  currentSnapshot,
  blockedGeneration = null,
  blockedRetryable = false,
  blockedRetryAt = 0,
  now = Date.now(),
}) {
  const currentGeneration = runtimeGeneration(currentSnapshot);
  if (generationChanged(activeSnapshot, currentSnapshot) && blockedGeneration !== currentGeneration) {
    return true;
  }
  return blockedRetryable &&
    blockedGeneration === currentGeneration &&
    now >= blockedRetryAt;
}

export async function applySuccessfulRevalidation(
  previousSnapshot,
  latestSnapshot,
  { requestOuterRestart, restartChildInProcess },
) {
  if (generationChanged(previousSnapshot, latestSnapshot)) {
    await requestOuterRestart();
    return "restart-outer";
  }
  await restartChildInProcess();
  return "restart-child";
}

export function blockedResponse(line, reason) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return null;
  }
  if (message === null || Array.isArray(message) || typeof message !== "object") return null;
  if (!Object.prototype.hasOwnProperty.call(message, "id")) return null;
  return `${JSON.stringify({
    jsonrpc: "2.0",
    id: message.id,
    error: {
      code: -32001,
      message: `Local Chrome is unavailable: ${reason}`,
    },
  })}\n`;
}

function diagnosticText(value) {
  return String(value ?? "").trim().slice(-maxDiagnosticBytes);
}

function probeFailureText(probe) {
  const stderr = diagnosticText(probe.stderr);
  if (stderr) return stderr;
  try {
    const report = JSON.parse(probe.stdout);
    const live = Array.isArray(report.checks)
      ? report.checks.find((check) => check?.id === "live")
      : null;
    if (typeof live?.summary === "string") return diagnosticText(live.summary);
  } catch {
    // Fall through to the bounded raw output.
  }
  return diagnosticText(probe.stdout);
}

function doctorPassed(probe) {
  if (probe.code !== 0) return false;
  try {
    const report = JSON.parse(probe.stdout);
    return report.ready === true && Array.isArray(report.checks) &&
      report.checks.some(check => check?.id === "live" && check.status === "pass");
  } catch {
    return false;
  }
}

export function isTransientBrowserFailure(value) {
  const text = diagnosticText(value).toLowerCase();
  if (!text) return false;
  if (/(sandbox_apply|strict signature|byte-identical|unexpected|unsupported|protocol|interface|extension metadata)/u.test(text)) {
    return false;
  }
  return /(user unavailable|no browser|no .*backend|chrome .*unavailable|chrome .*not connected|browser .*not connected|native messaging.*(unavailable|connect|running)|connection.*chrome|(?:live doctor|runtime handshake) timed out)/u.test(text);
}

export function retryDelay(attempt) {
  return [2_000, 5_000, 15_000, 30_000, 60_000][Math.min(attempt, 4)];
}

function runtimeEnvironment(base, runtime) {
  const env = {
    ...base,
    BROWSERJACK_VALIDATED_RUNTIME_JSON: JSON.stringify(runtime),
    BROWSERJACK_RUNTIME_FINGERPRINT: runtime.fingerprint,
    BROWSERJACK_EXPERIMENT_NATIVE_HOST_NAME: runtime.nativeHostName,
    BROWSERJACK_EXPERIMENT_EXTENSION_ID: runtime.extensionId,
    NODE_REPL_TRUSTED_SERVICES: JSON.stringify({ browser: runtime.browserServicePath }),
    BROWSER_USE_CODEX_APP_VERSION: runtime.appVersion,
    BROWSER_USE_CODEX_APP_BUILD_VERSION: runtime.buildVersion,
    BROWSER_USE_CODEX_APP_BUILD_FLAVOR: runtime.buildFlavor,
    NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS: runtime.nativePipeConnectTimeoutMs,
    BROWSER_USE_AVAILABLE_BACKENDS: runtime.availableBackends,
    BROWSER_USE_TINYSKY_ENABLED: runtime.tinyskyEnabled ?? "0",
  };
  return env;
}

export function runDoctor(cliPath, env, timeoutMs = 45_000, signal) {
  return runCheck([cliPath, "doctor", "--live", "--json"], env, "live doctor", timeoutMs, signal);
}

function runCheck(args, env, label, timeoutMs, signal) {
  return new Promise((resolveCheck) => {
    if (signal?.aborted) {
      resolveCheck({ code: 1, stdout: "", stderr: `${label} was interrupted` });
      return;
    }
    const child = spawn(process.execPath, args, {
      env,
      cwd: env.CODEX_HOME || process.cwd(),
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let finished = false;
    let timer;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolveCheck(result);
    };
    const abort = () => {
      if (label === "Chrome smoke test") child.kill("SIGTERM");
      else killGroup(child, "SIGTERM");
    };
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout = `${stdout}${chunk}`.slice(-maxDiagnosticBytes); });
    child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-maxDiagnosticBytes); });
    child.once("error", (error) => finish({ code: 1, stdout, stderr: error.message }));
    child.once("close", (code, signal) => finish({
      code: typeof code === "number" ? code : 1,
      signal,
      stdout,
      stderr,
    }));
    timer = setTimeout(() => {
      // The smoke runner handles SIGTERM and cleans up its own browser child.
      if (label === "Chrome smoke test") abort();
      else killGroup(child, "SIGKILL");
      finish({ code: 124, stdout, stderr: `${stderr}\n${label} timed out` });
    }, timeoutMs);
  });
}

function killGroup(child, signal) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The child may already have exited.
  }
}

export async function reviewRuntimeUpdate(snapshot, runtimePaths, cliPath, baseEnv, signal) {
  signal?.throwIfAborted();
  const generation = runtimeGeneration(snapshot);
  const originalStamp = await runtimeChangeStamp(runtimePaths);
  const inspectCandidate = async () => {
    const current = await inspectRuntime({ ...runtimePaths, signedUpdate: true });
    if (runtimeGeneration(current) !== generation || await runtimeChangeStamp(runtimePaths) !== originalStamp) {
      throw new Error("Signed runtime changed during automatic review");
    }
    return current;
  };
  const candidate = await inspectCandidate();
  const staged = await mkdtemp(join(tmpdir(), "local-chrome-review-"));
  try {
    const approvalsFile = join(staged, "approvals.json");
    await writeApproval(approvalsFile, candidate);
    const runtime = await resolveRuntime({ ...runtimePaths, approvalsFile });
    if (runtimeGeneration(runtime) !== generation || await runtimeChangeStamp(runtimePaths) !== originalStamp) {
      throw new Error("Signed runtime changed during automatic review");
    }
    if (runtime.runtimeSource === "v2-registry") {
      const resources = await realpath(join(runtimePaths.appPath, "Contents/Resources"));
      if (![runtime.nodePath, runtime.nodeReplPath, ...runtime.nodeModuleDirs].every(path => path.startsWith(resources + "/"))) {
        throw new Error("Automatic review requires node and node_repl from the signed app");
      }
    }
    const env = runtimeEnvironment({
      ...baseEnv,
      BROWSERJACK_APPROVAL_FILE: approvalsFile,
      BROWSERJACK_VERIFIED_BUILDS_FILE: join(staged, "verified-builds.json"),
    }, runtime);
    const doctor = await runDoctor(cliPath, env, 45_000, signal);
    if (!doctorPassed(doctor)) {
      throw new Error(`Live doctor failed: ${probeFailureText(doctor)}`);
    }
    signal?.throwIfAborted();
    await inspectCandidate();
    const smoke = await runCheck([
      fileURLToPath(new URL("./browserjack-mcp-smoke.mjs", import.meta.url)),
      "--candidate-cli", cliPath,
    ], env, "Chrome smoke test", 53_000, signal);
    if (smoke.code !== 0 || !/^example_title=Example Domain$/m.test(smoke.stdout)) {
      throw new Error(`Chrome smoke test failed: ${smoke.code === 124 ? "timed out" : probeFailureText(smoke)}`);
    }
    await writeApproval(runtimePaths.approvalsFile, candidate, async () => {
      signal?.throwIfAborted();
      await inspectCandidate();
    });
    return { ...candidate, approved: true };
  } finally {
    await rm(staged, { recursive: true, force: true }).catch(() => {});
  }
}

async function stopChild(child) {
  if (!child) return;
  killGroup(child, "SIGTERM");
  let exited = false;
  const exit = once(child, "exit").then(() => {
    exited = true;
  }).catch(() => {});
  await Promise.race([
    exit,
    new Promise((resolveStop) => setTimeout(resolveStop, 2_000)),
  ]);
  if (!exited) killGroup(child, "SIGKILL");
}

function parseInvocation() {
  const args = process.argv.slice(2);
  const separator = args.indexOf("--");
  if (separator === -1 || !args[separator + 1]) {
    throw new Error("Supervisor invocation requires -- BROWSERJACK_CLI run");
  }
  const cliPath = args[separator + 1];
  const cliArgs = args.slice(separator + 2);
  if (cliArgs[0] !== "run") throw new Error("Supervisor can only wrap BrowserJack run");
  return { cliPath, cliArgs };
}

async function main() {
  const { cliPath, cliArgs } = parseInvocation();
  const appPath = process.env.CHATGPT_APP_PATH || defaultApp;
  const manifestPath = process.env.BROWSERJACK_MANIFEST_PATH || defaultManifest;
  const approvalsFile = process.env.BROWSERJACK_APPROVAL_FILE || defaultApprovalsFile;
  const runtimePaths = { appPath, manifestPath, approvalsFile };
  const autoReview = process.env.BROWSERJACK_AUTO_REVIEW_SIGNED_UPDATES === "true";
  const shutdown = new AbortController();
  const pollMs = numberEnv("BROWSERJACK_RUNTIME_POLL_MS", defaultPollMs);
  const fullInspectionMs = durationEnv("BROWSERJACK_RUNTIME_FULL_INSPECTION_MS", defaultFullInspectionMs);
  const idleMs = idleTimeoutMs(process.env.BROWSERJACK_IDLE_TIMEOUT_MS);
  const tabCleanupQuietMs = durationEnv("BROWSERJACK_TAB_CLEANUP_QUIET_MS", defaultTabCleanupQuietMs);
  const requestExpiryGraceMs = Math.min(15_000, idleMs || 15_000);
  const baseEnv = { ...process.env };
  const requests = new Map();
  const cleanups = new WeakMap();
  const guidance = bootstrapGuidance(appPath);

  let activeSnapshot;
  let activeRuntime;
  let activeChild = null;
  let blockedReason = null;
  let blockedGeneration = null;
  let blockedRetryable = false;
  let blockedRetryAt = 0;
  let retryAttempt = 0;
  let transitioning = false;
  let stopping = false;
  let protocolPhase = "awaiting-init";
  let sessionInitializeLine = null;
  let handshake = null;
  let handshakeTimer = null;
  let pendingTimer = null;
  let pendingMessages = [];
  let pendingBytes = 0;
  let suppressInitializedNotifications = 0;
  let replaySequence = 0;
  let childWriteChain = Promise.resolve();
  let childOutputChain = Promise.resolve();
  let poll = null;
  let input = null;
  let runtimeStamp = null;
  let inspectionInFlight = false;
  let lastInspectionAt = 0;
  let idleDeadline = 0;
  let idleTimer = null;
  let requestExpiryTimer = null;
  let idleReset = null;
  let workerSleeping = false;
  let explainWake = false;

  function protocolLog(message) {
    process.stderr.write(`browserjack: ${message}\n`);
  }

  function clearHandshakeTimer() {
    if (handshakeTimer) clearTimeout(handshakeTimer);
    handshakeTimer = null;
  }

  function clearPendingTimer() {
    if (pendingTimer) clearTimeout(pendingTimer);
    pendingTimer = null;
  }

  function clearIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  }

  function canSleep() {
    return idleDeadline > 0 && !stopping && !transitioning && !blockedReason && activeChild &&
      protocolPhase === "ready" && !idleReset && !workerSleeping && !requests.size && !pendingMessages.length && !cleanups.get(activeChild).pending.size;
  }

  function armIdleTimer() {
    clearIdleTimer();
    if (!canSleep()) return;
    idleTimer = setTimeout(beginIdleReset, Math.max(0, idleDeadline - performance.now()));
    idleTimer.unref();
  }

  function noteBrowserActivity() {
    idleDeadline = idleMs ? performance.now() + idleMs : 0;
    armIdleTimer();
  }

  function armRequestExpiry() {
    if (requestExpiryTimer) clearTimeout(requestExpiryTimer);
    requestExpiryTimer = null;
    let first = Infinity;
    for (const entry of requests.values()) first = Math.min(first, entry.expires);
    if (!Number.isFinite(first)) return;
    requestExpiryTimer = setTimeout(() => {
      const now = performance.now();
      for (const [id, entry] of requests) {
        if (entry.expires <= now) requests.delete(id);
      }
      armRequestExpiry();
      armHostedTabCleanup();
      armIdleTimer();
    }, Math.min(2_147_483_647, Math.max(1, first - performance.now())));
    requestExpiryTimer.unref();
  }

  function forgetRequests() {
    requests.clear();
    armRequestExpiry();
  }

  function finishIdleReset() {
    if (!idleReset) return;
    const reset = idleReset;
    idleReset = null;
    clearTimeout(reset.timer);
    reset.finish();
  }

  function beginIdleReset() {
    idleTimer = null;
    if (!canSleep()) return;
    if (performance.now() < idleDeadline) {
      armIdleTimer();
      return;
    }
    const child = activeChild;
    const id = `browserjack-idle-reset-${randomUUID()}`;
    const done = Promise.withResolvers();
    const reset = {
      id,
      done: done.promise,
      finish: done.resolve,
      timer: setTimeout(() => {
        if (idleReset === reset) void setBlocked("idle reset timed out", true);
      }, mcpHandshakeTimeoutMs),
    };
    idleReset = reset;
    void writeChildLine(child, JSON.stringify({
      jsonrpc: "2.0", id, method: "tools/call", params: { name: "js_reset", arguments: {} },
    })).catch(() => {
      if (idleReset === reset) void setBlocked("idle reset transport failed", true);
    });
  }

  function isActivity(request) {
    return request?.method !== passiveHealthMethod &&
      (request?.method === "tools/call" || isLocalBrowserMethod(request?.method)) &&
      ["js", "js_reset", "js_add_node_module_dir"].includes(request.params?.name);
  }

  function resetNotice(id) {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [{
          type: "text",
          text: "The Chrome worker slept and lost its JavaScript variables. This call was not executed. " +
            "Retry once with the verified bootstrap below, then your existing Chrome tab ID and the original action in the same call.\n" +
            guidance,
        }],
      },
    };
  }

  function writeInitializationError(line, reason) {
    const response = initializationError(line, reason);
    if (response) process.stdout.write(response);
  }

  function rejectPendingMessages(reason) {
    clearPendingTimer();
    const queued = pendingMessages;
    pendingMessages = [];
    pendingBytes = 0;
    for (const item of queued) writeInitializationError(item.line, reason);
  }

  function armPendingTimer() {
    if (pendingTimer || pendingMessages.length === 0) return;
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      if (protocolPhase === "ready" || pendingMessages.length === 0) return;
      rejectPendingMessages("initialization timed out");
      protocolLog("dropped buffered MCP requests after initialization timeout");
    }, mcpHandshakeTimeoutMs);
  }

  function queuePendingMessage(line, message, releaseMetadata = null) {
    const bytes = Buffer.byteLength(`${line}\n`);
    if (!pendingMcpMessageFits(pendingMessages.length, pendingBytes, line)) {
      writeInitializationError(line, "initialization queue is full");
      protocolLog(`rejected ${typeof message?.method === "string" ? message.method : "message"} while initialization queue was full`);
      return false;
    }
    pendingMessages.push({ line, message, bytes, releaseMetadata });
    pendingBytes += bytes;
    armPendingTimer();
    return true;
  }

  function writeChildLine(child, line) {
    return new Promise((resolveWrite, rejectWrite) => {
      if (!child?.stdin || child.stdin.destroyed) {
        rejectWrite(new Error("BrowserJack child stdin is unavailable"));
        return;
      }
      const onError = (error) => {
        child.stdin.off("drain", onDrain);
        rejectWrite(error);
      };
      const onDrain = () => {
        child.stdin.off("error", onError);
        resolveWrite();
      };
      child.stdin.once("error", onError);
      if (child.stdin.write(`${line}\n`)) {
        child.stdin.off("error", onError);
        resolveWrite();
      } else {
        child.stdin.once("drain", onDrain);
      }
    });
  }

  function queueChildLine(child, line, releaseMetadata = null) {
    let request = parseMcpMessage(line);
    const browserActivity = isActivity(request);
    let hostedTurn = null;
    if (!idleMs && request?.method === "tools/call" && request.params?.name === "js" &&
        Object.hasOwn(request, "id") && !releaseMetadata &&
        !Object.hasOwn(request.params._meta ?? {}, browserTurnMetadataKey) &&
        !Object.hasOwn(request.params._meta ?? {}, "codex/connection-lease")) {
      // BrowserJack normally supplies a process-local session for these calls.
      // Own the fallback here so we can finish its turn without borrowing a host identity.
      const cleanup = cleanups.get(child);
      hostedTurn = cleanup.hostedTurn ??= browserTurnMetadata(cleanup.hostedSessionId, randomUUID());
      cleanup.hostedDue = performance.now() + tabCleanupQuietMs;
      request = {
        ...request,
        params: { ...request.params, _meta: { ...request.params._meta, [browserTurnMetadataKey]: hostedTurn } },
      };
      line = JSON.stringify(request);
    }
    if (request?.method && Object.hasOwn(request, 'id')) {
      // A timed-out tunnel request can lose its reply while the shared child
      // stays alive. Release its bookkeeping after the local tool deadline.
      const now = performance.now();
      requests.set(request.id, {
        request,
        releaseMetadata,
        hostedTurn,
        expires: now + requestLifetime(request) + requestExpiryGraceMs,
        wakeStartedAt: workerSleeping && browserActivity ? now : null,
      });
      armRequestExpiry();
    }
    if (browserActivity) {
      workerSleeping = false;
      noteBrowserActivity();
    }
    if (isLocalBrowserMethod(request?.method)) line = JSON.stringify({ ...request, method: "tools/call" });
    childWriteChain = childWriteChain
      .catch(() => {})
      .then(() => writeChildLine(child, line));
    return childWriteChain;
  }

  function armHandshakeTimer(child, expected) {
    clearHandshakeTimer();
    handshakeTimer = setTimeout(() => {
      if (handshake !== expected || activeChild !== child) return;
      const reason = `${expected.kind} MCP initialization timed out`;
      clearHandshakeTimer();
      handshake = null;
      protocolPhase = "awaiting-init";
      if (expected.kind === "external") writeInitializationError(expected.line, "initialization timed out");
      rejectPendingMessages("initialization timed out");
      protocolLog(reason);
      void setBlocked(reason, true);
    }, mcpHandshakeTimeoutMs);
  }

  async function flushPendingMessages(child) {
    if (protocolPhase !== "ready" || activeChild !== child) return;
    while (pendingMessages.length > 0 && protocolPhase === "ready" && activeChild === child) {
      const item = pendingMessages.shift();
      pendingBytes -= item.bytes;
      const method = item.message?.method;
      if (method === "notifications/initialized" && suppressInitializedNotifications > 0) {
        suppressInitializedNotifications -= 1;
        continue;
      }
      if (method === "initialize") {
        await beginExternalHandshake(child, item.line);
        return;
      }
      await queueChildLine(child, item.line, item.releaseMetadata);
    }
    if (pendingMessages.length === 0) clearPendingTimer();
  }

  async function completeHandshake(child, response) {
    const expected = handshake;
    if (!expected || activeChild !== child || !sameRpcId(response.id, expected.id)) return false;
    clearHandshakeTimer();
    handshake = null;
    requests.delete(response.id);
    armRequestExpiry();
    if (expected.kind === "external") {
      const reply = addGuidance(response, { method: "initialize" }, guidance);
      process.stdout.write(`${JSON.stringify(reply)}\n`);
    }
    if (response.error) {
      protocolPhase = "awaiting-init";
      rejectPendingMessages("initialization failed");
      const reason = `${expected.kind} MCP initialization failed`;
      protocolLog(reason);
      if (expected.kind === "replay") void setBlocked(reason, true);
      return true;
    }

    if (expected.kind === "external") sessionInitializeLine = expected.line;
    suppressInitializedNotifications += 1;
    await queueChildLine(child, JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    }));
    protocolPhase = "ready";
    protocolLog(`${expected.kind} MCP initialization completed`);
    await flushPendingMessages(child);
    armHostedTabCleanup();
    if (!idleDeadline && !workerSleeping) noteBrowserActivity();
    else armIdleTimer();
    return true;
  }

  async function beginExternalHandshake(child, line) {
    const message = parseMcpMessage(line);
    if (!message || message.method !== "initialize" || !Object.prototype.hasOwnProperty.call(message, "id")) {
      queuePendingMessage(line, message);
      return;
    }
    if (handshake) {
      queuePendingMessage(line, message);
      return;
    }
    protocolPhase = "initializing";
    const expected = {
      kind: "external",
      id: message.id,
      line,
    };
    handshake = expected;
    armHandshakeTimer(child, expected);
    try {
      await queueChildLine(child, line);
    } catch (error) {
      clearHandshakeTimer();
      handshake = null;
      protocolPhase = "awaiting-init";
      writeInitializationError(line, "initialization transport failed");
      rejectPendingMessages("initialization transport failed");
      void setBlocked(`MCP initialization transport failed: ${error.message}`, true);
    }
  }

  async function beginReplayHandshake(child) {
    const original = parseMcpMessage(sessionInitializeLine);
    if (!original || original.method !== "initialize") {
      protocolPhase = "awaiting-init";
      return;
    }
    const replayId = `browserjack-supervisor-init-${++replaySequence}`;
    const expected = {
      kind: "replay",
      id: replayId,
      line: replayInitialization(sessionInitializeLine, replayId),
    };
    protocolPhase = "replaying";
    handshake = expected;
    armHandshakeTimer(child, expected);
    try {
      await queueChildLine(child, expected.line);
    } catch (error) {
      clearHandshakeTimer();
      handshake = null;
      protocolPhase = "awaiting-init";
      rejectPendingMessages("initialization replay transport failed");
      void setBlocked(`MCP initialization replay transport failed: ${error.message}`, true);
    }
  }

  async function handleChildLine(child, line) {
    if (activeChild !== child) return;
    const message = parseMcpMessage(line);
    if (idleReset && !message?.method && message?.id === idleReset.id) {
      if (message.result && !message.error && message.result.isError !== true) {
        workerSleeping = true;
        explainWake = true;
        idleDeadline = 0;
        protocolLog(`Chrome worker sleeping after ${idleMs} ms of inactivity`);
      } else {
        protocolLog("Chrome worker idle reset failed");
        noteBrowserActivity();
      }
      finishIdleReset();
      armIdleTimer();
      return;
    }
    if (message && handshake && !Object.prototype.hasOwnProperty.call(message, "method")) {
      if (await completeHandshake(child, message)) return;
    }
    const cleanup = cleanups.get(child);
    if (consumeInternalResponse(message, cleanup.pending, cleanup.reservedIds)) {
      armHostedTabCleanup();
      return;
    }
    const entry = requests.get(message?.id);
    const request = entry?.request;
    if (message && !message.method) {
      requests.delete(message.id);
      if (entry?.hostedTurn && cleanup.hostedTurn === entry.hostedTurn) {
        cleanup.hostedDue = performance.now() + tabCleanupQuietMs;
      }
      armRequestExpiry();
      if (entry?.wakeStartedAt != null) {
        const elapsed = Math.round(performance.now() - entry.wakeStartedAt);
        const outcome = message.error || message.result?.isError === true ? "error" : "ok";
        const source = request.method === "tools/call" ? "hosted" : "local";
        protocolLog(`Chrome worker wake call ms=${elapsed} outcome=${outcome} source=${source}`);
      }
    }
    if (entry?.releaseMetadata && message && !message.method) {
      void finishBrowserCall(child, addGuidance(message, request, guidance), entry.releaseMetadata)
        .then(reply => process.stdout.write(`${JSON.stringify(reply)}\n`))
        .finally(armIdleTimer);
    } else {
      process.stdout.write(message ? `${JSON.stringify(addGuidance(message, request, guidance))}\n` : `${line}\n`);
    }
    if (request && !message?.method) {
      if (isActivity(request)) noteBrowserActivity();
      else armIdleTimer();
      armHostedTabCleanup();
    }
  }

  function armHostedTabCleanup() {
    const child = activeChild;
    if (!child) return;
    const cleanup = cleanups.get(child);
    clearTimeout(cleanup.hostedTimer);
    if (!cleanup.hostedTurn || cleanup.hostedCleanup || stopping || blockedReason || transitioning ||
        protocolPhase !== "ready" || pendingMessages.length || requests.size || cleanup.pending.size) return;
    cleanup.hostedTimer = setTimeout(() => {
      if (child !== activeChild || stopping || blockedReason || transitioning ||
          protocolPhase !== "ready" || pendingMessages.length || requests.size || cleanup.pending.size) return;
      const metadata = cleanup.hostedTurn;
      cleanup.hostedTurn = null;
      cleanup.hostedCleanup = finishSignedChromeTurn(child, metadata).then(ok => {
        protocolLog(ok ? "Finished inactive Local Chrome tab cleanup" : "Inactive Local Chrome tab cleanup did not complete");
      }).finally(() => {
        cleanup.hostedCleanup = null;
        armIdleTimer();
      });
    }, Math.max(1, cleanup.hostedDue - performance.now()));
    cleanup.hostedTimer.unref();
  }

  async function finishSignedChromeTurn(child, metadata) {
    const cleanup = cleanups.get(child);
    try {
      const message = await invokeInternalRequest({
        child,
        pending: cleanup.pending,
        reservedIds: cleanup.reservedIds,
        timeoutMs: 6_000,
        request: {
          jsonrpc: "2.0",
          id: `browserjack-release-${randomUUID()}`,
          method: "tools/call",
          params: {
            name: "turn_ended",
            arguments: { hook_event_name: "Stop", session_id: metadata.session_id, turn_id: metadata.turn_id },
            _meta: { [browserTurnMetadataKey]: metadata },
          },
        },
      });
      return message.result != null && !message.error && message.result.isError !== true;
    } catch {
      return false;
    }
  }

  async function finishBrowserCall(child, reply, metadata) {
    const released = await finishSignedChromeTurn(child, metadata);
    // Each isolated call has a unique REPL. End the browser turn first so
    // Chrome can release user tabs and close temporary tabs before reset.
    if (released) {
      const cleanup = cleanups.get(child);
      try {
        const reset = await invokeInternalRequest({
          child,
          pending: cleanup.pending,
          reservedIds: cleanup.reservedIds,
          timeoutMs: 5_000,
          request: {
            jsonrpc: "2.0",
            id: `browserjack-worker-reset-${randomUUID()}`,
            method: "tools/call",
            params: {
              name: "js_reset",
              arguments: {},
              _meta: { [browserTurnMetadataKey]: metadata },
            },
          },
        });
        if (!reset.result || reset.error || reset.result.isError) throw new Error("Reset rejected");
        protocolLog("Isolated worker cleanup completed");
      } catch {
        protocolLog("Isolated worker cleanup failed");
      } finally {
        armHostedTabCleanup();
      }
    }
    protocolLog(released ? "Finished scoped Chrome browser work" : "Scoped Chrome tab cleanup did not complete");
    if (!reply.result) return reply;
    const text = released
      ? "Local Chrome finished the isolated browser turn and requested normal Chrome tab cleanup."
      : "Local Chrome could not confirm that it released the tab.";
    return { ...reply, result: { ...reply.result, content: [...(reply.result.content ?? []), { type: "text", text }] } };
  }

  function writeBlockedResponse(line) {
    const response = blockedResponse(line, blockedReason || "runtime revalidation is pending");
    if (response) process.stdout.write(response);
  }

  function startChild(runtime) {
    clearIdleTimer();
    // A sleeping worker can also lose its parent on a runtime update or crash.
    // The notice still applies to the next external JavaScript call.
    workerSleeping = false;
    idleDeadline = 0;
    const child = spawn(process.execPath, [cliPath, ...cliArgs], {
      cwd: runtime.codexHome,
      env: runtimeEnvironment(baseEnv, runtime),
      shell: false,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const cleanup = {
      pending: new Map(),
      reservedIds: new Set(),
      hostedSessionId: `local-chrome-${randomUUID()}`,
      hostedTurn: null,
      hostedTimer: null,
      hostedDue: 0,
      hostedCleanup: null,
    };
    cleanups.set(child, cleanup);
    protocolPhase = sessionInitializeLine ? "replaying" : "awaiting-init";
    handshake = null;
    clearHandshakeTimer();
    const childLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    childLines.on("line", (line) => {
      childOutputChain = childOutputChain
        .then(() => handleChildLine(child, line))
        .catch((error) => {
          if (!stopping && activeChild === child) {
            void setBlocked(`BrowserJack output handling failed: ${error.message}`, true);
          }
        });
    });
    let stderrTail = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-maxDiagnosticBytes);
      process.stderr.write(chunk);
    });
    child.stdin.on("error", () => {});
    child.once("error", (error) => {
      if (!stopping && activeChild === child) {
        activeChild = null;
        void setBlocked(`BrowserJack child could not start: ${error.message}`, true);
      }
    });
    child.once("exit", (code, signal) => {
      childLines.close();
      clearTimeout(cleanup.hostedTimer);
      for (const waiter of cleanup.pending.values()) waiter.reject(new Error("BrowserJack exited"));
      cleanup.pending.clear();
      cleanup.reservedIds.clear();
      if (activeChild !== child || stopping || transitioning) return;
      activeChild = null;
      clearHandshakeTimer();
      handshake = null;
      protocolPhase = "awaiting-init";
      const detail = diagnosticText(stderrTail);
      const reason = `BrowserJack child exited${signal ? ` with ${signal}` : ` with code ${code ?? 1}`}${detail ? `: ${detail}` : ""}`;
      void setBlocked(reason, !detail || isTransientBrowserFailure(detail));
    });
    activeChild = child;
    if (sessionInitializeLine) void beginReplayHandshake(child);
  }

  async function startInspectedRuntime(snapshot) {
    activeRuntime = await resolveRuntime(runtimePaths);
    if (stopping) return;
    if (runtimeGeneration(activeRuntime) !== runtimeGeneration(snapshot) ||
        runtimeStamp !== await runtimeChangeStamp(runtimePaths)) {
      runtimeStamp = null;
      await setBlocked("runtime files changed during startup", true);
      return;
    }
    if (!stopping) startChild(activeRuntime);
  }

  async function setBlocked(reason, retryable = false) {
    if (stopping) return;
    blockedReason = reason;
    clearIdleTimer();
    finishIdleReset();
    for (const { request } of requests.values()) {
      const response = blockedResponse(JSON.stringify(request), reason);
      if (response) process.stdout.write(response);
    }
    forgetRequests();
    blockedRetryable = retryable;
    blockedRetryAt = retryable ? Date.now() + retryDelay(retryAttempt) : 0;
    if (retryable) retryAttempt = Math.min(retryAttempt + 1, 4);
    else retryAttempt = 0;
    if (!transitioning) blockedGeneration = activeSnapshot ? runtimeGeneration(activeSnapshot) : null;
    clearHandshakeTimer();
    handshake = null;
    protocolPhase = "awaiting-init";
    rejectPendingMessages(reason);
    const child = activeChild;
    activeChild = null;
    await stopChild(child);
    process.stderr.write(`browserjack: Local Chrome blocked until runtime revalidation succeeds: ${reason}\n`);
  }

  async function requestOuterRestart(latest) {
    if (stopping) return;
    const reason = 'validated browser generation changed; retry in a fresh MCP session';
    rejectPendingMessages(reason);
    for (const { request } of requests.values()) {
      const response = blockedResponse(JSON.stringify(request), reason);
      if (response) process.stdout.write(response);
    }
    forgetRequests();
    stopping = true;
    clearIdleTimer();
    finishIdleReset();
    if (poll) {
      clearInterval(poll);
      poll = null;
    }
    clearHandshakeTimer();
    clearPendingTimer();
    handshake = null;
    pendingMessages = [];
    pendingBytes = 0;
    input?.close();
    process.stdin.pause();
    const child = activeChild;
    activeChild = null;
    await stopChild(child);
    process.stderr.write(
      `browserjack: compatible ChatGPT.app ${latest.appVersion} build ${latest.buildVersion} validated; ` +
      "exiting supervisor to request a fresh outer tunnel-client and BrowserJack stdio session\n",
    );
    process.exitCode = 0;
  }

  async function revalidate(snapshot) {
    if (transitioning || stopping) return;
    transitioning = true;
    const nextGeneration = runtimeGeneration(snapshot);
    if (blockedGeneration !== nextGeneration) retryAttempt = 0;
    blockedGeneration = nextGeneration;
    blockedRetryable = false;
    blockedRetryAt = 0;
    try {
      if (!snapshot.approved) {
        if (!autoReview) {
          await setBlocked(`${unapprovedFingerprint} ${snapshot.fingerprint}. Run bash scripts/review-browserjack-update.sh.`);
          return;
        }
        try {
          await setBlocked("reviewing the signed browser update", true);
          const reviewed = await reviewRuntimeUpdate(snapshot, runtimePaths, cliPath, baseEnv, shutdown.signal);
          protocolLog(`Automatic browser runtime review passed for build ${reviewed.buildVersion} (${reviewed.fingerprint})`);
          await requestOuterRestart(reviewed);
        } catch (error) {
          if (!stopping) {
            const detail = diagnosticText(error.message);
            const retryable = isTransientBrowserFailure(detail) ||
              /signed runtime changed|approval file is locked|failed: .*timed out|Chrome smoke.*(?:ERR_|timeout)/iu.test(detail);
            await setBlocked(`automatic browser runtime review failed: ${detail}`, retryable);
          }
        }
        return;
      }
      let candidateRuntime;
      try {
        candidateRuntime = await resolveRuntime(runtimePaths);
      } catch (error) {
        await setBlocked(`signed runtime resolution failed: ${error.message}`, true);
        return;
      }
      if (runtimeGeneration(candidateRuntime) !== nextGeneration) {
        runtimeStamp = null;
        await setBlocked("ChatGPT.app changed during runtime resolution", true);
        return;
      }

      const probe = await runDoctor(cliPath, runtimeEnvironment(baseEnv, candidateRuntime), 45_000, shutdown.signal);
      if (stopping) return;
      if (!doctorPassed(probe)) {
        const detail = probeFailureText(probe);
        await setBlocked(
          `live compatibility test failed${detail ? `: ${detail}` : ""}`,
          probe.code === 124 || isTransientBrowserFailure(detail),
        );
        return;
      }

      const latest = await inspectRuntime(runtimePaths);
      if (!latest.approved || runtimeGeneration(latest) !== nextGeneration) {
        runtimeStamp = null;
        await setBlocked("ChatGPT.app changed again during live revalidation", true);
        return;
      }
      await applySuccessfulRevalidation(activeSnapshot, latest, {
        requestOuterRestart: () => requestOuterRestart(latest),
        restartChildInProcess: async () => {
          const oldChild = activeChild;
          activeChild = null;
          await stopChild(oldChild);
          activeSnapshot = latest;
          activeRuntime = candidateRuntime;
          blockedReason = null;
          blockedGeneration = null;
          blockedRetryable = false;
          blockedRetryAt = 0;
          retryAttempt = 0;
          startChild(candidateRuntime);
          process.stderr.write(
            `browserjack: restarted BrowserJack in-process for unchanged ChatGPT.app ${latest.appVersion} build ${latest.buildVersion}\n`,
          );
        },
      });
    } catch (error) {
      await setBlocked(`runtime revalidation failed: ${error.message}`);
    } finally {
      transitioning = false;
    }
  }

  async function checkForRuntimeUpdate() {
    if (!canPollRuntime({ stopping, transitioning, inspectionInFlight })) return;
    inspectionInFlight = true;
    let performedInspection = false;
    try {
      const now = Date.now();
      const currentStamp = await runtimeChangeStamp(runtimePaths);
      const reason = runtimeInspectionReason({
        previousStamp: runtimeStamp,
        currentStamp,
        blockedRetryable,
        blockedRetryAt,
        lastInspectionAt,
        fullInspectionMs,
        now,
      });
      if (!reason) {
        runtimeStamp = currentStamp;
        return;
      }

      performedInspection = true;
      const current = await inspectRuntime(runtimePaths);
      const verifiedStamp = await runtimeChangeStamp(runtimePaths);
      if (verifiedStamp !== currentStamp) {
        runtimeStamp = null;
        await setBlocked("runtime files changed during inspection", true);
        return;
      }
      runtimeStamp = verifiedStamp;

      if (!activeSnapshot) {
        activeSnapshot = current;
        if (current.approved) {
          blockedReason = null;
          blockedGeneration = null;
          blockedRetryable = false;
          blockedRetryAt = 0;
          retryAttempt = 0;
          await startInspectedRuntime(current);
        } else {
          await revalidate(current);
        }
        return;
      }

      const receivedApproval = current.approved && blockedReason &&
        (blockedReason.startsWith(unapprovedFingerprint) || blockedReason.startsWith("automatic browser runtime review failed:"));
      const lostApproval = !current.approved && !blockedReason;
      if (receivedApproval || lostApproval || reason === "retry" || shouldRevalidateRuntime({
        activeSnapshot,
        currentSnapshot: current,
        blockedGeneration,
        blockedRetryable,
        blockedRetryAt,
        now,
      })) {
        await revalidate(current);
      }
    } catch (error) {
      performedInspection = true;
      await setBlocked(`runtime inspection failed: ${error.message}`, true);
    } finally {
      if (performedInspection) lastInspectionAt = Date.now();
      inspectionInFlight = false;
    }
  }

  const handleSignal = (signal) => {
    if (stopping) return;
    stopping = true;
    shutdown.abort();
    clearIdleTimer();
    finishIdleReset();
    forgetRequests();
    clearInterval(poll);
    input?.close();
    const child = activeChild;
    activeChild = null;
    process.exitCode = signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143;
    process.stdin.pause();
    void stopChild(child);
  };
  process.once("SIGINT", () => handleSignal("SIGINT"));
  process.once("SIGTERM", () => handleSignal("SIGTERM"));
  process.once("SIGHUP", () => handleSignal("SIGHUP"));
  try {
    runtimeStamp = await runtimeChangeStamp(runtimePaths);
    activeSnapshot = await inspectRuntime(runtimePaths);
    if (stopping) return;
    if (activeSnapshot.approved) {
      await startInspectedRuntime(activeSnapshot);
    } else {
      await revalidate(activeSnapshot);
    }
  } catch (error) {
    if (!stopping) await setBlocked(`initial signed runtime resolution failed: ${error.message}`, true);
  } finally {
    lastInspectionAt = Date.now();
  }
  if (stopping) return;
  input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  poll = setInterval(checkForRuntimeUpdate, pollMs);
  poll.unref();
  try {
    for await (let line of input) {
      if (!line) continue;
      let message = parseMcpMessage(line);
      const method = message?.method;
      if (idleReset) await idleReset.done;
      // Finish the old browser turn before sending work for a new turn.
      if (activeChild && (method === "tools/call" || method === "initialize")) {
        const cleanup = cleanups.get(activeChild).hostedCleanup;
        if (cleanup) await cleanup;
      }
      if (blockedReason || transitioning || !activeChild || activeChild.stdin.destroyed) {
        writeBlockedResponse(line);
        continue;
      }
      if (workerSleeping && method === passiveHealthMethod && Object.hasOwn(message, "id")) {
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: sleepingHealthResponse() })}\n`);
        continue;
      }
      const child = activeChild;
      let releaseMetadata = null;
      if (method === "tools/call" && message.params?.name === "js") {
        const scoped = stripReleaseDirective(message);
        if (scoped !== message && Object.hasOwn(message, "id")) {
          const meta = scoped.params._meta;
          if (meta && Object.hasOwn(meta, browserTurnMetadataKey)) {
            process.stdout.write(`${JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: { isError: true, content: [{
                type: "text",
                text: "This browser session is managed by the host. Local Chrome cannot release it after an individual browser call.",
              }] },
            })}\n`);
            continue;
          }
          releaseMetadata = browserTurnMetadata(`local-chrome-scoped-${randomUUID()}`, "isolated");
          message = {
            ...scoped,
            params: {
              ...scoped.params,
              _meta: { ...meta, [browserTurnMetadataKey]: releaseMetadata },
            },
          };
          line = JSON.stringify(message);
        }
        const updated = await useVerifiedBrowserClient(message, appPath, activeRuntime?.browserClientSha256);
        const missingClient = updated === null || await missingVersionedClient(updated);
        if (blockedReason || transitioning || activeChild !== child || child.stdin.destroyed) {
          writeBlockedResponse(line);
          continue;
        }
        if (missingClient) {
          if (Object.hasOwn(message, 'id')) process.stdout.write(`${JSON.stringify({jsonrpc: '2.0', id: message.id, result: {isError: true, content: [{type: 'text', text: `Cached browser client could not be resolved safely. ${guidance}`}]}})}\n`);
          continue;
        }
        if (updated !== message) {
          message = updated;
          line = JSON.stringify(message);
          protocolLog("Used the current verified browser client for an older cache path");
        }
      }
      if (explainWake && method === "tools/call" && message.params?.name === "js" && Object.hasOwn(message, "id")) {
        if (!startsWithBrowserSetup(message, appPath)) {
          explainWake = false;
          protocolLog("Chrome wake needs fresh browser setup");
          process.stdout.write(`${JSON.stringify(resetNotice(message.id))}\n`);
          continue;
        }
      }
      if (method === "tools/call" && ["js", "js_reset"].includes(message.params?.name)) explainWake = false;
      if (method === "initialize") {
        if (protocolPhase === "awaiting-init" || protocolPhase === "ready") {
          await beginExternalHandshake(child, line);
        } else {
          queuePendingMessage(line, message);
        }
        continue;
      }
      if (method === "notifications/initialized") {
        if (suppressInitializedNotifications > 0) {
          suppressInitializedNotifications -= 1;
          protocolLog("suppressed duplicate notifications/initialized");
        } else if (protocolPhase === "ready") {
          await queueChildLine(child, line);
        }
        continue;
      }
      if (protocolPhase !== "ready") {
        queuePendingMessage(line, message, releaseMetadata);
        continue;
      }
      await queueChildLine(child, line, releaseMetadata);
    }
  } finally {
    stopping = true;
    shutdown.abort();
    clearIdleTimer();
    finishIdleReset();
    forgetRequests();
    clearInterval(poll);
    input.close();
    const child = activeChild;
    activeChild = null;
    await stopChild(child);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`browserjack supervisor: ${error.message}\n`);
    process.exitCode = 1;
  });
}
