import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bootstrapGuidance, addGuidance, missingVersionedClient, startsWithBrowserSetup, useVerifiedBrowserClient, stripReleaseDirective } from './browserjack-guidance.mjs';

test('reset and tool listing carry stable guidance without changing schemas', () => {
  const guidance = bootstrapGuidance('/Applications/ChatGPT.app');
  assert.match(guidance, /file:\/\/\/Applications\/ChatGPT.app/);
  assert.doesNotMatch(guidance, /chrome\/26\./);
  assert.match(guidance, /chrome\.user\.openTabs\(\)/);
  assert.match(guidance, /chrome\.user\.claimTab\(match\)/);
  assert.match(guidance, /chrome\.tabs\.list\(\) lists the tabs this session already controls/);
  const schema = {type: 'object', properties: {code: {type: 'string'}}};
  const listing = addGuidance({id: 2, result: {tools: [{name: 'js', inputSchema: schema}]}}, {method: 'tools/list'}, guidance);
  assert.deepEqual(listing.result.tools[0].inputSchema, schema);
  assert.ok(listing.result.tools[0].description.includes(guidance));
  const reset = {id: 3, result: {content: [{type: 'text', text: 'reset'}]}};
  assert.equal(addGuidance(reset, {method: 'tools/call', params: {name: 'js_reset'}}, guidance).result.content.length, 2);
  const failed = {result: {isError: true}};
  assert.equal(addGuidance(failed, {method: 'tools/call', params: {name: 'js_reset'}}, guidance), failed);
});

test('a session tab listing explains how to find existing user tabs even with cached tool descriptions', () => {
  const response = {id: 2, result: {content: [{type: 'text', text: '[]'}]}};
  const request = code => ({method: 'tools/call', params: {name: 'js', arguments: {code}}});
  const result = addGuidance(response, request('nodeRepl.write(await chrome.tabs.list());'));
  assert.deepEqual(result.result.content[0], response.result.content[0]);
  assert.match(result.result.content[1].text, /chrome\.user\.openTabs\(\)/);
  assert.match(result.result.content[1].text, /chrome\.user\.claimTab\(match\)/);
  assert.equal(addGuidance(response, request('await tab.title();')), response);
  assert.equal(addGuidance(response, request('await chrome.user.openTabs();')), response);
});

test('isolated tab cleanup is requested only by an exact leading directive', () => {
  const request = code => ({ method: 'tools/call', params: { name: 'js', arguments: { code, timeout_ms: 9_000 } } });
  const directive = '// Local Chrome: release existing tab after this call';
  const body = 'var browser = await agent.browsers.get("chrome");';
  const cleanup = '// Local Chrome: close temporary tabs after this call';
  assert.deepEqual(stripReleaseDirective(request(cleanup + '\n' + body)), request(body));
  assert.deepEqual(stripReleaseDirective(request(directive + '\n' + body)), request(body));
  assert.deepEqual(stripReleaseDirective(request(directive + '\r\n' + body)), request(body));
  const ordinary = request(body);
  const lateComment = request(body + '\n' + directive);
  const literal = request(JSON.stringify(directive) + '\n' + body);
  assert.equal(stripReleaseDirective(ordinary), ordinary);
  assert.equal(stripReleaseDirective(lateComment), lateComment);
  assert.equal(stripReleaseDirective(literal), literal);
});

test('new-tab calls get cleanup guidance even with an older tool description', () => {
  const response = {result: {isError: true, content: [{type: 'text', text: 'navigation failed'}]}};
  const request = {method: 'tools/call', params: {name: 'js', arguments: {code: 'await chrome.tabs.new();'}}};
  const result = addGuidance(response, request, '');
  assert.deepEqual(result.result.content[0], response.result.content[0]);
  assert.match(result.result.content[1].text, /close temporary tabs after this call/);
  assert.match(result.result.content[1].text, /Pre-existing user tabs stay open/);
});

test('removed versioned imports are rejected while present and unrelated imports pass', async () => {
  const request = code => ({method: 'tools/call', params: {name: 'js', arguments: {code}}});
  const code = 'await import("file:///tmp/test/.codex/plugins/cache/openai-bundled/chrome/26.901.20858/scripts/browser-client.mjs")';
  assert.equal(await missingVersionedClient(request(code), async () => false), true);
  assert.equal(await missingVersionedClient(request(code), async () => true), false);
  assert.equal(await missingVersionedClient(request('await import("node:path")'), async () => false), false);
});

test('only a leading import from the real cache maps to the verified client', async t => {
  const home = await mkdtemp(join(tmpdir(), 'browserjack-import-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const app = join(home, 'ChatGPT.app');
  const client = join(app, 'Contents/Resources/plugins/openai-bundled/plugins/chrome/scripts/browser-client.mjs');
  const cached = join(home, '.codex/plugins/cache/openai-bundled/chrome/26.901.20858/scripts/browser-client.mjs');
  const clientBytes = 'verified browser client\n';
  const hash = createHash('sha256').update(clientBytes).digest('hex');
  await mkdir(dirname(client), {recursive: true});
  await writeFile(client, clientBytes);
  const action = '; globalThis.agent = await client.setupBrowserRuntime(); await chrome.tabs.get("42");';
  const request = code => ({
    id: 9, method: 'tools/call',
    params: {name: 'js', arguments: {code, timeout_ms: 9000}, _meta: {test: true}},
  });
  const original = request(`var client = await import('${pathToFileURL(cached).href}')${action}`);
  const expected = request(`var client = await import(${JSON.stringify(pathToFileURL(client).href)})${action}`);
  assert.deepEqual(await useVerifiedBrowserClient(original, app, hash, home), expected);
  assert.equal(startsWithBrowserSetup(expected, app), true);
  assert.equal(await useVerifiedBrowserClient(original, app, 'a'.repeat(64), home), null);

  await mkdir(dirname(cached), {recursive: true});
  await writeFile(cached, 'old browser client');
  assert.deepEqual(await useVerifiedBrowserClient(original, app, hash, home), expected);
  const unrelated = [
    request(`await import('${pathToFileURL(cached.replace(home + '/', '/outside/')).href}');`),
    request(`// comment\n${original.params.arguments.code}`),
    request(`await import(\`${pathToFileURL(cached).href}\\\${someVariable}\`);`),
    request(`await import("file://bad-host${cached}");`),
    request('await import("node:path");'),
  ];
  for (const call of unrelated) assert.equal(await useVerifiedBrowserClient(call, app, hash, home), call);
});

test('wake accepts actual setup through the signed client and rejects stale handles', () => {
  const app = '/Applications/ChatGPT.app';
  const path = app + '/Contents/Resources/plugins/openai-bundled/plugins/chrome/scripts/browser-client.mjs';
  const request = code => ({method: 'tools/call', params: {name: 'js', arguments: {code}}});
  const setup = `var client = await import("file://${path}"); globalThis.agent = await client.setupBrowserRuntime();`;
  assert.equal(startsWithBrowserSetup(request(setup + ' await chrome.tabs.get("42");'), app), true);
  assert.equal(startsWithBrowserSetup(request(`const { setupBrowserRuntime } = await import('${path}');\nconst agent = await setupBrowserRuntime();`), app), true);
  assert.equal(startsWithBrowserSetup(request('// ' + setup + '\nawait tab.title();'), app), false);
  assert.equal(startsWithBrowserSetup(request(setup.replace(path, '/tmp/browser-client.mjs')), app), false);
  assert.equal(startsWithBrowserSetup(request(setup.replace('client.setupBrowserRuntime', 'oldClient.setupBrowserRuntime')), app), false);
});
