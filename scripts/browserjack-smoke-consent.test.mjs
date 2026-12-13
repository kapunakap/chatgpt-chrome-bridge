import { test } from "node:test";
import assert from "node:assert/strict";
import { smokeConsent } from "./browserjack-smoke-consent.mjs";

const origin = "https://example.com";
const req = { jsonrpc: "2.0", id: 3, method: "elicitation/create", params: {
  mode: "form", message: "Allow Browser use to access https://example.com?",
  requestedSchema: { type: "object", properties: {} },
  _meta: { origin, persist: "always", tool_name: "access_browser_origin", tool_params: {origin},
    codex_sensitive_action:true, codex_approval_kind:"mcp_tool_call", codex_request_type:"approval_request" },
} };
test("only an explicit local decision accepts one exact form", async () => {
  const client = smokeConsent(true, async () => "ALLOW");
  assert.deepEqual(await client.respond(req, true), {jsonrpc:"2.0",id:3,result:{action:"accept",content:{}}});
  assert.equal((await client.respond(req,true)).result.action,"cancel");
  for (const answer of ["", "y", "allow", " ALLOW"]) {
    assert.equal((await smokeConsent(true,async()=>answer).respond(req,true)).result.action,"decline");
  }
});
test("other origins, tools, fields, durations and noninteractive requests fail closed",async()=>{
  let prompts=0;
  const prompt=async()=>{prompts++;return "ALLOW";};
  const c=smokeConsent(true,prompt);
  for (const change of [{origin:"https://example.com.evil"},{persist:"unknown"},{tool_name:"other"},
    {tool_params:{origin,path:"/"}},{tool_params:{origin:"https://other.example"}}]) {
    const other=structuredClone(req);
    Object.assign(other.params._meta,change);
    assert.equal((await c.respond(other,true)).result.action,"cancel");
  }
  for (const change of [{mode:"url"},{url:origin},{message:"Allow?"},{requestedSchema:{type:"object",properties:{password:{}}}}]) {
    assert.equal((await c.respond({...req,params:{...req.params,...change}},true)).result.action,"cancel");
  }
  assert.equal((await c.respond(req,false)).result.action,"cancel");
  assert.equal((await smokeConsent(false,prompt).respond(req,true)).result.action,"cancel");
  assert.equal((await c.respond({...req,method:"sampling/createMessage"},true)).error.code,-32601);
  assert.equal(prompts,0);
});
test("terminal failure and late decisions cannot grant access",async()=>{
  assert.equal((await smokeConsent(true,async()=>{throw Error();}).respond(req,true)).result.action,"cancel");
  const c=smokeConsent(true,async()=>{c.close();return "ALLOW";});
  assert.equal((await c.respond(req,true)).result.action,"cancel");
});
