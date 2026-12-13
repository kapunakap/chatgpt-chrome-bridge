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

import { chmod, link, mkdtemp, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetExample, smokePermissionStore } from "./browserjack-smoke-consent.mjs";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "dk-grant-"));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return {dir, file: join(dir, "direct-smoke-example.json"),
    open: () => smokePermissionStore(dir, "a".repeat(64))};
}

test("remember requires successful completion and can be revoked independently", async t => {
  const f = await fixture(t);
  let prompts = 0;
  const first = smokeConsent(true, async () => { prompts++; return "REMEMBER"; }, f.open());
  assert.equal((await first.respond(req,true)).result.action,"accept");
  assert.equal(await f.open().hasPermission(),false);
  assert.equal(await first.complete(),"saved");
  assert.equal((await stat(f.file)).mode & 0o777,0o600);
  first.close();
  const next = smokeConsent(true, async () => {prompts++;return "";},f.open());
  assert.equal((await next.respond(req,true)).result.action,"accept");
  assert.equal(await next.complete(),"remembered");
  assert.equal(prompts,1);
  assert.equal(await smokePermissionStore(f.dir,"b".repeat(64)).hasPermission(),false);
  assert.equal((await smokeConsent(false,undefined,f.open()).respond(req,true)).result.action,"cancel");
  for (const meta of [{origin:"https://other.example"},{persist:"once"},{tool_name:"upload"}]) {
    const other = structuredClone(req);
    Object.assign(other.params._meta,meta);
    assert.equal((await smokeConsent(true,undefined,f.open()).respond(other,true)).result.action,"cancel");
  }
  await forgetExample(f.dir);
  assert.equal(await f.open().hasPermission(),false);
});

test("failed, declined and unsaved runs create no consent", async t => {
  const f=await fixture(t);
  for(const answer of ["REMEMBER","ALLOW",""]) {
    const c=smokeConsent(true,async()=>answer,f.open());
    await c.respond(req,true);
    if(answer==="REMEMBER") c.close();
    await c.complete();
    assert.equal(await f.open().hasPermission(),false);
  }
});

test("unsafe permissions, links and malformed records cannot authorize a request",async t=>{
  const f=await fixture(t), store=f.open();
  await store.remember();
  await chmod(f.dir,0o755);
  assert.equal(await store.hasPermission(),false);
  await chmod(f.dir,0o700);
  await chmod(f.file,0o644);
  assert.equal(await store.hasPermission(),false);
  await chmod(f.file,0o600);
  const copy=join(f.dir,"copy");
  await link(f.file,copy);
  assert.equal(await store.hasPermission(),false);
  await unlink(f.file);
  await symlink(copy,f.file);
  assert.equal(await store.hasPermission(),false);
  await unlink(f.file);
  await writeFile(f.file,"{}",{mode:0o600});
  assert.equal(await store.hasPermission(),false);
});
