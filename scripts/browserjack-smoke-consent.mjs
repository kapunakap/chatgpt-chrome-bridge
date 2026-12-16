import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

const origin = "https://example.com";
const emptyObject = value => value !== null && typeof value === "object" &&
  !Array.isArray(value) && Object.keys(value).length === 0;

// This client is only for the direct smoke check. The hosted bridge and
// DevKit session owner never receive these terminal decisions.
export function isSmokeConsent(params) {
  const meta = params?._meta;
  const schema = params?.requestedSchema;
  return params?.mode === "form" && params.message === "Allow Browser use to access https://example.com?" &&
    !Object.hasOwn(params, "url") && schema?.type === "object" &&
    Object.keys(schema).length === 2 && emptyObject(schema.properties) &&
    meta?.codex_approval_kind === "mcp_tool_call" && meta.codex_request_type === "approval_request" &&
    meta.codex_sensitive_action === true && meta.tool_name === "access_browser_origin" &&
    meta.origin === origin && meta.tool_params?.origin === origin &&
    Object.keys(meta.tool_params).length === 1 && meta.persist === "always";
}

const fileName = "direct-smoke-example.json";
async function checkDirectory(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw Error("Unsafe smoke consent directory");
  }
}

export async function forgetExample(directory) {
  try {
    await checkDirectory(directory);
    await unlink(join(directory, fileName));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

// One private, revocable decision for the direct smoke client. The only
// reusable value is an exact match for this user, origin, tool and runtime.
export function smokePermissionStore(directory, fingerprint) {
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) throw Error("Invalid runtime fingerprint");
  const file = join(directory, fileName);
  const uid = process.getuid();
  const expected = JSON.stringify({version: 1, uid, fingerprint, origin,
    tool: "access_browser_origin", client: "chatgpt-browser-bridge-smoke", persist: "always"}) + "\n";
  return {
    async hasPermission() {
      try {
        await checkDirectory(directory);
        const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = await handle.stat();
          if (!info.isFile() || info.uid !== uid || (info.mode & 0o777) !== 0o600 ||
              info.nlink !== 1 || info.size !== Buffer.byteLength(expected)) return false;
          return await handle.readFile("utf8") === expected;
        } finally { await handle.close(); }
      } catch { return false; }
    },
    async remember() {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await checkDirectory(directory);
      const temp = join(directory, ".smoke-" + randomUUID());
      const handle = await open(temp, "wx", 0o600);
      try {
        try { await handle.writeFile(expected); await handle.sync(); }
        finally { await handle.close(); }
        await rename(temp, file);
      } finally { await unlink(temp).catch(() => {}); }
    },
  };
}

async function ask(signal, canRemember) {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await terminal.question(
      "Allow ongoing browser access to https://example.com on this Mac? " +
      (canRemember ? "Type REMEMBER to save for this signed smoke test, " : "") +
      "ALLOW to approve without saving locally, or Enter to decline: ",
      { signal },
    );
  } finally {
    terminal.close();
  }
}

export function smokeConsent(interactive, question = ask, store = null) {
  let remember = false;
  let source = "none";
  let prompted = false;
  const stop = new AbortController();
  return {
    close() { stop.abort(); },
    async complete() {
      if (remember && !stop.signal.aborted) {
        remember = false;
        await store.remember();
        source = "saved";
      }
      return source;
    },
    async respond(request, duringSmoke) {
      const envelope = { jsonrpc: "2.0", id: request.id };
      if (request.method !== "elicitation/create") {
        return { ...envelope, error: { code: -32601, message: "Unsupported client request" } };
      }
      const cancel = { ...envelope, result: { action: "cancel" } };
      if (!interactive || !duringSmoke || prompted || stop.signal.aborted ||
          request.jsonrpc !== "2.0" || !isSmokeConsent(request.params)) return cancel;
      prompted = true;
      try {
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(60_000)]);
        const saved = store && await store.hasPermission();
        if (signal.aborted) return cancel;
        if (saved) {
          source = "remembered";
          return { ...envelope, result: { action: "accept", content: {} } };
        }
        const reply = await question(signal, Boolean(store));
        if (signal.aborted) return cancel;
        remember = Boolean(store) && reply === "REMEMBER";
        const accepted = remember || reply === "ALLOW";
        source = accepted ? "interactive" : "declined";
        return { ...envelope, result: accepted ?
          { action: "accept", content: {} } : { action: "decline" } };
      } catch {
        return cancel;
      }
    },
  };
}
