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

async function ask(signal) {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await terminal.question(
      "Allow ongoing browser access to https://example.com on this Mac? Type ALLOW to approve, or Enter to decline: ",
      { signal },
    );
  } finally {
    terminal.close();
  }
}

export function smokeConsent(interactive, question = ask) {
  let prompted = false;
  const stop = new AbortController();
  return {
    close() { stop.abort(); },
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
        const reply = await question(signal);
        if (signal.aborted) return cancel;
        return { ...envelope, result: reply === "ALLOW" ?
          { action: "accept", content: {} } : { action: "decline" } };
      } catch {
        return cancel;
      }
    },
  };
}
