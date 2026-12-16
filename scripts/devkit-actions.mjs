#!/usr/bin/env node
/**
 * Current-user-only, explicitly opt-in, narrow DevKit endpoint for the
 * existing BrowserJack stdio session. No generic JS, MCP or CDP API.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";

const TAB_ID = /^[a-zA-Z0-9_.:-]{1,128}$/;
const REQUEST_ID = /^[a-zA-Z0-9_-]{1,128}$/;
export const INTERACTION_PROTOCOL = "2";
// Leave time for the DevKit agent (4.5s) and cloud route (6s) to return errors.
export const ACTION_TIMEOUT_MS = 3_500;
const RESPONSE_LIMIT = 14_000;
const REQUEST_LIMIT = 30_000;
export function publicOrigin(value) {
  if (typeof value !== "string" || value.length > 2048) throw Error("INVALID_URL");
  let url;
  try { url = new URL(value); } catch { throw Error("INVALID_URL"); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !/^[a-z0-9.-]+$/.test(host) || !host.includes(".") || host.endsWith(".") ||
      host.endsWith(".local") || host.endsWith(".internal") ||
      host === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
      /[\x00-\x20\x7f\\]/.test(value)) throw Error("URL_NOT_ALLOWED");
  if (url.href.length > 2048 ||
      (url.hash && !/^#[a-zA-Z0-9_-]{1,128}$/.test(url.hash))) throw Error("URL_NOT_ALLOWED");
  // Permit public search, filtering and paging. Do not carry tokens or redirect URLs.
  for (const [key, term] of url.searchParams) {
    if (!/^(q|query|search|page|offset|limit|sort|order|filter|lang|category|tab|view|id)$/i.test(key) ||
        !/^[\p{L}\p{M}\p{N} _.,-]{1,256}$/u.test(term) ||
        /(?:[A-Za-z0-9_-]{32,}|(?:bearer|password|token|secret|api[_-]?key)\b)/i.test(term)) throw Error("URL_NOT_ALLOWED");
  }
  return url.origin;
}
function assertOrigin(value) {
  const origin = publicOrigin(value);
  if (origin !== value) throw Error("INVALID_ORIGIN");
  return origin;
}
const labels = value => typeof value === "string" && /^[^\x00-\x1f\x7f]{1,160}$/.test(value) && value === value.trim();
const exact = (obj, fields) => Object.keys(obj).sort().join(",") === fields;
const bounded = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;

const simpleSelector = value => typeof value === "string" && value.trim() === value &&
  /^[a-zA-Z0-9.#_\- \[\]="' >]{1,512}$/.test(value) && !value.includes(">>");

function validAction(a) {
  if (!a || typeof a !== "object" || Array.isArray(a)) return false;
  switch (a.kind) {
    case "navigate": return exact(a,"kind,url") && Boolean(publicOrigin(a.url));
    case "reload": return exact(a,"kind");
    case "double_click": return exact(a,"kind,label,role") && labels(a.label) &&
      ["button","radio","tab","menuitem"].includes(a.role);
    case "wait_visible": return exact(a,"kind,label,role") && labels(a.label) &&
      ["heading","button","link","textbox","checkbox","combobox","tab","radio","menuitem"].includes(a.role);
    case "set_checked": return exact(a,"checked,kind,label") && labels(a.label) && typeof a.checked === "boolean";
    case "click": return exact(a,"kind,label,role") && labels(a.label) &&
      ["button","link","radio","tab","menuitem"].includes(a.role);
    case "click_selector": return exact(a,"kind,selector") && simpleSelector(a.selector);
    case "press": return (exact(a,"key,kind") || (exact(a,"key,kind,selector") && simpleSelector(a.selector))) &&
      ["Tab","Shift+Tab","ArrowDown","ArrowUp","ArrowLeft","ArrowRight","Escape","Enter","Space","Home","End"].includes(a.key);
    case "scroll": return exact(a,"direction,kind,pixels") &&
      ["up","down","left","right"].includes(a.direction) && bounded(a.pixels,1,1500);
    case "select": return exact(a,"kind,label,option") && labels(a.label) && labels(a.option);
    case "upload": return exact(a,"fileId,kind,label") && labels(a.label) &&
      typeof a.fileId === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(a.fileId);
    case "download": return exact(a,"kind,label") && labels(a.label);
    case "close": return exact(a,"kind");
    default: return false;
  }
}

async function compactCapture(message) {
  const images = message?.result?.content?.filter(item => item.type === "image") ?? [];
  if (images.length !== 1 || !["image/jpeg","image/png"].includes(images[0].mimeType) ||
      typeof images[0].data !== "string" || images[0].data.length > 8_000_000) throw Error("INVALID_BROWSER_RESULT");
  const directory = await mkdtemp(join(tmpdir(), "devkit-capture-"));
  try {
    const input = join(directory,"screen");
    const output = join(directory,"preview.jpg");
    await writeFile(input, Buffer.from(images[0].data,"base64"), {mode:0o600,flag:"wx"});
    for (const size of [680,420,260,160]) {
      await promisify(execFile)("/usr/bin/sips", ["-Z", String(size), "-s","format","jpeg","-s","formatOptions","56",input,"--out",output], {timeout:1000});
      const data = await readFile(output,"base64");
      if (data.startsWith("/9j/") && data.length <= 18000) return data;
    }
    throw Error("RESPONSE_TOO_LARGE");
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
}

export function validateDevKitAction(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("INVALID_REQUEST");
  const keys = Object.keys(value).sort();
  if (value.op === "action" || value.op === "screenshot") {
    if (typeof value.tabId !== "string" || !TAB_ID.test(value.tabId)) throw Error("INVALID_REQUEST");
    const target = {op:value.op, origin:assertOrigin(value.origin), tabId:value.tabId};
    if (value.op === "action" && exact(value,"action,op,origin,requestId,tabId") &&
        typeof value.requestId === "string" && REQUEST_ID.test(value.requestId) && validAction(value.action)) {
      if (value.action.kind === "navigate" && publicOrigin(value.action.url) !== target.origin)
        throw Error("URL_NOT_ALLOWED");
      return {...target,requestId:value.requestId,action:value.action};
    }
    if (value.op === "screenshot") {
      if (exact(value,"op,origin,tabId")) return target;
      if (exact(value,"fullPage,op,origin,tabId") && typeof value.fullPage === "boolean") {
        return {...target,fullPage:value.fullPage};
      }
      const clip = value.clip;
      if ((exact(value,"clip,op,origin,tabId") || (exact(value,"clip,fullPage,op,origin,tabId") && value.fullPage === false)) && clip && exact(clip,"height,width,x,y") &&
          bounded(clip.x,0,10000) && bounded(clip.y,0,10000) &&
          bounded(clip.width,1,1200) && bounded(clip.height,1,1200)) return {...target,clip};
    }
    throw Error("INVALID_REQUEST");
  }
  if (value.op === "tabs_list" && keys.join(",") === "op,origins" &&
      Array.isArray(value.origins) && value.origins.length > 0 && value.origins.length <= 10 &&
      value.origins.every(origin => typeof origin === "string" && origin === publicOrigin(origin))) {
    return { op: "tabs_list", origins: [...new Set(value.origins)] };
  }
  if (value.op === "read" &&
      keys.every(k=>["op","origin","tabId","offset","selector"].includes(k)) &&
      (value.offset === undefined || bounded(value.offset,0,1000000)) &&
      (value.selector === undefined || simpleSelector(value.selector))
      && typeof value.tabId === "string" && TAB_ID.test(value.tabId)) {
    return { op: "read", tabId: value.tabId, origin: assertOrigin(value.origin), ...(value.offset !== undefined ? {offset:value.offset} : {}), ...(value.selector ? {selector:value.selector} : {}) };
  }
  if (value.op === "navigate" && keys.join(",") === "op,requestId,url"
      && typeof value.requestId === "string" && REQUEST_ID.test(value.requestId)) {
    publicOrigin(value.url);
    return { op: "navigate", requestId: value.requestId, url: value.url };
  }
  if ((value.op === "click" || value.op === "fill") &&
      (value.op === "click" ? exact(value,"label,op,origin,requestId,tabId") :
        exact(value,"label,op,origin,requestId,tabId,value") ||
        (exact(value,"label,op,origin,requestId,selector,tabId,value") && simpleSelector(value.selector))) &&
      typeof value.tabId === "string" && TAB_ID.test(value.tabId) &&
      typeof value.requestId === "string" && REQUEST_ID.test(value.requestId) &&
      typeof value.label === "string" && /^[^\x00-\x1f\x7f]{1,160}$/.test(value.label) && value.label.trim() === value.label) {
    const target = { tabId: value.tabId, origin: assertOrigin(value.origin), label: value.label, requestId: value.requestId };
    if (value.op === "click") return { op: "click", ...target };
    if (typeof value.value === "string" && value.value.length <= 2000 &&
        /^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/.test(value.value)) return { op: "fill", ...target, value: value.value, ...(value.selector ? {selector:value.selector}:{}) };
  }
  throw Error("INVALID_REQUEST");
}
export function fixedBrowserActionRequest(id, action, { deadlineAt = Date.now() + ACTION_TIMEOUT_MS } = {}) {
  const safe = validateDevKitAction(action);
  if (safe.action?.kind === "upload") {
    safe.file = join(homedir(),".config","devkit-chrome-uploads",safe.action.fileId,"upload.txt");
  }
  if (!Number.isSafeInteger(deadlineAt)) throw Error("INVALID_DEADLINE");
  // The ONLY injected value is a JSON literal of schema-validated fields.
  const code = `
await (async () => {
  const request = ${JSON.stringify(safe)};
  const deadlineAt = ${deadlineAt};
  const requireTime = () => {
    if (Date.now() >= deadlineAt) throw Error("ACTION_DEADLINE_EXCEEDED");
  };
  requireTime();
  let runtime = globalThis.agent;
  let bootstrappedRuntime = false;
  if (typeof runtime?.browsers?.get !== "function") {
    const client = await import("file:///Applications/ChatGPT.app/Contents/Resources/plugins/openai-bundled/plugins/chrome/scripts/browser-client.mjs");
    runtime = await client.setupBrowserRuntime();
    globalThis.agent = runtime;
    bootstrappedRuntime = true;
  }
  // Keep one explicit browser binding. Never silently switch browser/profile.
  let binding = globalThis.__devkitChromeBinding;
  if (!binding || binding.runtime !== runtime) {
    const candidates = (await runtime.browsers.list()).filter(item => item.family === "chrome");
    if (candidates.length !== 1) throw Error("BROWSER_SELECTION_REQUIRED");
    requireTime();
    const browser = await runtime.browsers.get(candidates[0].id);
    if (bootstrappedRuntime) await browser.nameSession("🔎 DevKit Chrome");
    binding = { runtime, browser, ownedTabs: new Map() };
    globalThis.__devkitChromeBinding = binding;
  }
  const chrome = binding.browser;
  const origin = input => {
    try {
      const url = new URL(input);
      return url.protocol === "https:" && !url.username && !url.password ? url.origin : "";
    } catch { return ""; }
  };
  let result;
  if (request.op === "tabs_list") {
    requireTime();
    const [userTabs, ownedTabs] = await Promise.all([chrome.user.openTabs(), chrome.tabs.list()]);
    const seen = new Set();
    const tabs = [...userTabs, ...ownedTabs].filter(tab => {
      if (!request.origins.includes(origin(tab.url)) || seen.has(String(tab.id))) return false;
      seen.add(String(tab.id));
      return true;
    });
    result = { tabs: tabs.slice(0, 20).map(tab => ({
      id: String(tab.id).slice(0, 128), origin: origin(tab.url),
      title: String(tab.title ?? "").slice(0, 200),
    })) };
  } else if (["read", "click", "fill", "action", "screenshot"].includes(request.op)) {
    requireTime();
    const owned = binding.ownedTabs.get(request.tabId);
    let tab = owned;
    if (!tab) {
      const [controlled, userTabs] = await Promise.all([chrome.tabs.list(), chrome.user.openTabs()]);
      const matches = item => String(item.id) === request.tabId;
      const current = controlled.find(matches);
      requireTime();
      if (current) {
        if (origin(current.url) !== request.origin) throw Error("TAB_ORIGIN_DENIED");
        tab = await chrome.tabs.get(request.tabId);
      } else {
        const selected = userTabs.find(matches);
        if (!selected || origin(selected.url) !== request.origin) throw Error("TAB_ORIGIN_DENIED");
        tab = await chrome.user.claimTab(selected);
      }
    }
    if (origin(await tab.url()) !== request.origin) throw Error("TAB_ORIGIN_DENIED");
    requireTime();
    if (request.op === "action" || request.op === "screenshot") {
      const title = String(await tab.title()).slice(0,200);
      const check = async () => {
        if (origin(await tab.url()) !== request.origin) throw Error("TAB_ORIGIN_CHANGED");
        requireTime();
      };
      const timeoutMs = () => Math.max(1,deadlineAt - Date.now());
      const target = async locator => {
        if (await locator.count() !== 1 || !await locator.isVisible()) throw Error("AMBIGUOUS_TARGET");
        await check();
        return locator;
      };
      await check();
      result = {tabId:request.tabId,origin:request.origin,title};
      if (request.op === "screenshot") {
        const image = await tab.screenshot(request.clip ? {clip:request.clip} : request.fullPage ? {fullPage:true} : {});
        await check();
        await nodeRepl.emitImage(image);
      } else {
        const a = request.action;
        switch (a.kind) {
          case "navigate":
          case "reload": {
            await check();
            if (a.kind === "navigate") await tab.goto(a.url);
            else await tab.reload();
            await check();
            result.title = String(await tab.title()).slice(0,200);
            break;
          }
          case "wait_visible": {
            const field = tab.playwright.getByRole(a.role,{name:a.label,exact:true});
            await field.waitFor({state:"visible",timeoutMs:timeoutMs()});
            await target(field);
            break;
          }
          case "set_checked": {
            const field = await target(tab.playwright.getByRole("checkbox",{name:a.label,exact:true})
              .and(tab.playwright.locator('input[type=checkbox]:enabled:not([aria-disabled=true])')));
            await field.setChecked(a.checked,{timeoutMs:timeoutMs()});
            await check();
            if (await field.evaluate(el => el.checked) !== a.checked) throw Error("INTERACTION_RECEIPT_MISSING");
            break;
          }
          case "click_selector":
          case "double_click":
          case "click": {
            const field = await target(a.kind === "click_selector"
              ? tab.playwright.locator("css=" + a.selector).and(tab.playwright.locator('button:enabled, a[href], [role="button"], [role="tab"], [role="radio"], [role="menuitem"]'))
              : tab.playwright.getByRole(a.role,{name:a.label,exact:true}));
            const permitted = await field.evaluate(element => {
              if (element.closest('button[type="submit"],button[type="reset"],[aria-disabled="true"]') ||
                  (element.form && ["submit","reset"].includes(element.type)) ||
                  element.closest("form button:not([type])")) return false;
              if (element.matches("input[type=file],input[type=password],input[type=image]")) return false;
              const link = element.closest("a[href]");
              return !link || (!link.hasAttribute("download") && new URL(link.href).origin === location.origin);
            });
            if (!permitted) throw Error("INTERACTION_TARGET_NOT_ALLOWED");
            await check();
            if (a.kind === "double_click") await field.dblclick({timeoutMs:timeoutMs()});
            else await field.click({timeoutMs:timeoutMs()});
            break;
          }
          case "select": {
            const field = await target(tab.playwright.getByRole("combobox",{name:a.label,exact:true}).and(tab.playwright.locator("select:enabled")));
            await field.selectOption({label:a.option},{timeoutMs:timeoutMs()});
            break;
          }
          case "press": {
            const field = await target(a.selector
              ? tab.playwright.locator("css=" + a.selector).and(tab.playwright.locator('button:enabled,input[type=text]:enabled,textarea:enabled,select:enabled,[role="tab"]'))
              : tab.playwright.locator(":focus:not(input[type=password]):not(input[type=file])"));
            if (["Enter","Space"].includes(a.key) && await field.evaluate(element =>
              Boolean(element.closest("form,a[href],input[type=file],input[type=password]")))) {
              throw Error("INTERACTION_TARGET_NOT_ALLOWED");
            }
            await check();
            await field.press(a.key,{timeoutMs:timeoutMs()});
            break;
          }
          case "scroll": {
            const viewport = await tab.playwright.evaluate(() => ({x:Math.floor(innerWidth/2),y:Math.floor(innerHeight/2)}));
            await check();
            const amount = ["down","right"].includes(a.direction) ? a.pixels : -a.pixels;
            const horizontal = ["left","right"].includes(a.direction);
            await tab.cua.scroll({...viewport,scrollX:horizontal?amount:0,scrollY:horizontal?0:amount});
            break;
          }
          case "upload": {
            const control = await target(tab.playwright.getByLabel(a.label,{exact:true}).and(tab.playwright.locator('input[type="file"]:enabled')));
            const [chooser] = await Promise.all([tab.playwright.waitForEvent("filechooser",{timeoutMs:timeoutMs()}),control.click({timeoutMs:timeoutMs()})]);
            await check();
            await chooser.setFiles([request.file]);
            break;
          }
          case "download": {
            const link = await target(tab.playwright.getByRole("link",{name:a.label,exact:true}));
            const href = await link.evaluate(element => element.href);
            if (origin(href) !== request.origin) throw Error("DOWNLOAD_ORIGIN_DENIED");
            await check();
            await Promise.all([tab.playwright.waitForEvent("download",{timeoutMs:timeoutMs()}),link.click({timeoutMs:timeoutMs()})]);
            break;
          }
          case "close":
            if (!owned) throw Error("TAB_NOT_OPENED_BY_DEVKIT");
            await tab.close();
            binding.ownedTabs.delete(request.tabId);
            break;
          default: throw Error("INVALID_REQUEST");
        }
        if (a.kind !== "close") await check();
        result.performed = true;
        result.kind = a.kind;
      }
    } else if (request.op === "read") {
      const element = request.selector ? tab.playwright.locator("css=" + request.selector) : undefined;
      if (element && (await element.count() !== 1 || !await element.isVisible())) throw Error("AMBIGUOUS_TARGET");
      if (origin(await tab.url()) !== request.origin) throw Error("TAB_ORIGIN_CHANGED");
      requireTime();
      const [title, snapshot] = await Promise.all([tab.title(), element
        ? element.innerText({timeoutMs: Math.max(1,deadlineAt-Date.now())})
        : tab.playwright.domSnapshot()]);
      if (typeof snapshot !== "string" || /^(?:Error:|Tool error:|Browser Use rejected this action)/i.test(snapshot.trimStart())) {
        throw Error("INVALID_BROWSER_SNAPSHOT");
      }
      if (origin(await tab.url()) !== request.origin) throw Error("TAB_ORIGIN_CHANGED");
      result = { tabId: request.tabId, origin: request.origin,
        title: String(title).slice(0, 200), text: String(snapshot).slice(request.offset ?? 0, (request.offset ?? 0) + 8000) };
    } else {
      const click = request.op === "click";
      const selector = click
        ? 'input[type="checkbox" i]:enabled:not([aria-disabled="true"])'
        : ':is(input[type="text" i], input:not([type]), textarea):enabled:not([readonly], [aria-disabled="true"], [autocomplete*="password" i], [autocomplete*="one-time-code" i], [autocomplete*="cc-" i])';
      const labelled = tab.playwright.getByRole(click ? "checkbox" : "textbox", { name: request.label, exact: true })
        .and(tab.playwright.locator(selector));
      const field = request.selector ? labelled.and(tab.playwright.locator("css=" + request.selector)) : labelled;
      const eligible = await field.count() === 1 && await field.isVisible() && (click || await field.evaluate(element => {
        const identity = [element.id, element.getAttribute("name"), element.getAttribute("aria-label"),
          element.getAttribute("placeholder"), element.getAttribute("autocomplete"),
          ...Array.from(element.labels ?? [], label => label.textContent)].filter(Boolean).join(" ").toLowerCase();
        return !/password|passwd|passcode|credential|secret|api.?key|one.?time.?code|credit.?card|security.?code|(?:^|[^a-z])(?:otp|pin|cvv|cvc|cc-[a-z]+)(?:$|[^a-z])/.test(identity);
      }));
      if (!eligible) {
        nodeRepl.write(JSON.stringify({error:"INTERACTION_TARGET_NOT_ALLOWED"}));
        return;
      }
      if (origin(await tab.url()) !== request.origin) throw Error("TAB_ORIGIN_CHANGED");
      requireTime();
      const timeout = Math.max(1, deadlineAt - Date.now());
      let receipt;
      if (click) {
        await field.click({timeout});
        const checked = await field.evaluate(element => element.checked);
        if (typeof checked !== "boolean") throw Error("INTERACTION_RECEIPT_MISSING");
        receipt = {checked};
      } else {
        await field.fill(request.value, {timeout});
        if (!await field.evaluate((element, expected) => element.value === expected, request.value))
          throw Error("INTERACTION_RECEIPT_MISSING");
        receipt = {valueMatches:true};
      }
      const title = await tab.title();
      if (origin(await tab.url()) !== request.origin) throw Error("TAB_ORIGIN_CHANGED");
      result = {tabId:request.tabId,origin:request.origin,title:String(title).slice(0,200),...receipt};
    }
  } else if (request.op === "navigate") {
    requireTime();
    const tab = await chrome.tabs.new();
    try {
      requireTime();
      await tab.goto(request.url);
    } catch (error) {
      await tab.close().catch(() => undefined);
      throw error;
    }
    if (origin(await tab.url()) !== origin(request.url)) {
      await tab.close().catch(() => undefined);
      throw Error("NAVIGATION_REDIRECTED");
    }
    // The requested opened page must survive the bridge's internal tool turn.
    await tab.markDeliverable();
    binding.ownedTabs.set(String(tab.id), tab);
    result = { tabId: String(tab.id), origin: origin(await tab.url()),
      title: String(await tab.title()).slice(0, 200) };
  }
  nodeRepl.write(JSON.stringify(result));
})();`;
  return { jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "js", arguments: { code, title: "DevKit approved Chrome action" } } };
}
export function browserActionResult(message, op) {
  if (message?.error || message?.result?.isError === true) throw Error("BROWSER_ACTION_FAILED");
  if (message?.result?.structuredContent && Object.hasOwn(message.result.structuredContent, "error")) throw Error("BROWSER_ACTION_FAILED");
  const items = message?.result?.content;
  if (!Array.isArray(items)) throw Error("INVALID_BROWSER_RESULT");
  const candidates = [];
  for (const item of items) {
    if (item?.type !== "text" || typeof item.text !== "string") continue;
    if (/^(?:Error:|Tool error:|Browser Use rejected this action)/i.test(item.text.trimStart())) throw Error("BROWSER_ACTION_FAILED");
    try {
      const value = JSON.parse(item.text);
      if (value && typeof value === "object" && !Array.isArray(value) &&
          (Object.hasOwn(value, "error") || Object.hasOwn(value, "tabs") || Object.hasOwn(value, "tabId"))) candidates.push(value);
    } catch { /* ignore diagnostic text */ }
  }
  if (candidates.length !== 1) throw Error("INVALID_BROWSER_RESULT");
  const data = candidates[0];
  if (Object.hasOwn(data, "error")) {
    if ((op === "click" || op === "fill") && Object.keys(data).length === 1 && data.error === "INTERACTION_TARGET_NOT_ALLOWED")
      throw Error(data.error);
    throw Error("INVALID_BROWSER_RESULT");
  }
  if (op === "tabs_list") {
    if (!Array.isArray(data.tabs) || data.tabs.length > 20) throw Error("INVALID_BROWSER_RESULT");
    if (!data.tabs.every(tab =>
      tab && typeof tab.id === "string" && TAB_ID.test(tab.id) &&
      typeof tab.origin === "string" && typeof tab.title === "string" && assertOrigin(tab.origin)
    )) throw Error("INVALID_BROWSER_RESULT");
    return { tabs: data.tabs.map(tab => ({ id: tab.id, origin: tab.origin,
      title: tab.title.slice(0, 200) })) };
  }
  if (typeof data.tabId !== "string" || !TAB_ID.test(data.tabId) ||
      typeof data.origin !== "string" || typeof data.title !== "string") throw Error("INVALID_BROWSER_RESULT");
  assertOrigin(data.origin);
  if (op === "read" && typeof data.text !== "string") throw Error("INVALID_BROWSER_RESULT");
  if (op === "read" && /^(?:Error:|Tool error:|Browser Use rejected this action)/i.test(data.text.trimStart())) throw Error("INVALID_BROWSER_RESULT");
  if (op === "action" && (data.performed !== true || typeof data.kind !== "string")) throw Error("INVALID_BROWSER_RESULT");
  if (op === "click" && typeof data.checked !== "boolean") throw Error("INVALID_BROWSER_RESULT");
  if (op === "fill" && data.valueMatches !== true) throw Error("INVALID_BROWSER_RESULT");
  return { tabId: data.tabId, origin: data.origin.slice(0, 256),
    title: data.title.slice(0, 200),
    ...(op === "read" ? { text: data.text.slice(0, 8000) } : {}),
    ...(op === "action" ? {performed:true,kind:data.kind} : {}),
    ...(op === "click" ? { checked: data.checked } : {}),
    ...(op === "fill" ? { valueMatches: true } : {}),
  };
}
async function safePath(path) {
  const parentPath = dirname(path);
  await mkdir(parentPath, { recursive: true, mode: 0o700 });
  const parent = await lstat(parentPath);
  if (!parent.isDirectory() || parent.isSymbolicLink() ||
    parent.uid !== process.getuid() || (parent.mode & 0o077) !== 0) throw Error("INSECURE_SOCKET_PARENT");
  try {
    const item = await lstat(path);
    if (!item.isSocket() || item.uid !== process.getuid()) throw Error("INSECURE_SOCKET_PATH");
    const exists = await new Promise(resolve => {
      const test = createConnection(path);
      test.setTimeout(200, () => { test.destroy(); resolve(true); });
      test.once("connect", () => { test.destroy(); resolve(true); });
      test.once("error", err => resolve(err.code !== "ENOENT" && err.code !== "ECONNREFUSED"));
    });
    if (exists) throw Error("SOCKET_ALREADY_LIVE");
    await unlink(path);
  } catch (error) { if (error?.code !== "ENOENT") throw error; }
}
export function createDevKitActionHandler({ invoke, actionTimeoutMs = ACTION_TIMEOUT_MS }) {
  if (!Number.isInteger(actionTimeoutMs) || actionTimeoutMs < 1 || actionTimeoutMs > ACTION_TIMEOUT_MS) throw Error("INVALID_ACTION_TIMEOUT");
  const attempts = new Map(); // Includes unknown outcomes; never replay an uncertain write.
  let queue = Promise.resolve(); // BrowserJack is a single-process REPL
  return socket => {
    const chunks = [];
    let bytes = 0;
    const deadlineAt = Date.now() + actionTimeoutMs;
    let closed = false, replied = false, unknownOutcome, expire;
    const deadline = new Promise(resolve => { expire = resolve; });
    const reply = result => {
      if (closed || replied) return;
      replied = true;
      clearTimeout(timer);
      const encoded = JSON.stringify(result);
      socket.end(Buffer.byteLength(encoded + "\n") <= (result.mimeType === "image/jpeg" ? 21000 : RESPONSE_LIMIT) ? encoded + "\n" : '{"error":"RESPONSE_TOO_LARGE"}\n');
    };
    const timer = setTimeout(() => {
      const result = { error: unknownOutcome ?? "ACTION_DEADLINE_EXCEEDED" };
      expire(result);
      reply(result);
    }, actionTimeoutMs);
    socket.once("close", () => { closed = true; clearTimeout(timer); expire({ error: "CLIENT_DISCONNECTED" }); });
    socket.on("error", () => undefined);
    socket.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > REQUEST_LIMIT) socket.destroy();
      else chunks.push(chunk);
    });
    socket.once("end", () => {
      const work = queue.then(async () => {
        let action, fingerprint;
        try {
          if (closed || replied || Date.now() >= deadlineAt) throw Error("ACTION_DEADLINE_EXCEEDED");
          action = validateDevKitAction(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          if (["navigate","click","fill","action"].includes(action.op)) {
            fingerprint = createHash("sha256").update(JSON.stringify(action)).digest("hex");
            const previous = attempts.get(action.requestId);
            if (previous) {
              if (previous.fingerprint !== fingerprint) throw Error("REQUEST_CONFLICT");
              return previous.result;
            }
            if (attempts.size >= 100) throw Error(action.op === "navigate" ? "NAVIGATION_SESSION_LIMIT" : "INTERACTION_SESSION_LIMIT");
            // Save before dispatch: even a failed/lost response must not rerun the write.
            unknownOutcome = action.op === "navigate" ? "NAVIGATION_OUTCOME_UNKNOWN" : "INTERACTION_OUTCOME_UNKNOWN";
            attempts.set(action.requestId, { fingerprint, result: { error: unknownOutcome } });
          }
          const response = await invoke(fixedBrowserActionRequest(randomUUID(), action, { deadlineAt }), { deadlineAt });
          const result = browserActionResult(response, action.op);
          if (action.op === "navigate") {
            if (result.origin !== publicOrigin(action.url)) throw Error("NAVIGATION_REDIRECTED");
          }
          if (action.op === "screenshot") {
            result.data = await compactCapture(response);
            result.mimeType = "image/jpeg";
          }
          if (action.op === "action" && result.kind !== action.action.kind) throw Error("INVALID_BROWSER_RESULT");
          if (["click","fill","action","screenshot"].includes(action.op) && (result.origin !== action.origin || result.tabId !== action.tabId))
            throw Error("INVALID_BROWSER_RESULT");
          if (fingerprint) attempts.set(action.requestId, { fingerprint, result });
          return result;
        } catch (error) {
          const code = /^(INVALID_REQUEST|INVALID_URL|INVALID_ORIGIN|URL_NOT_ALLOWED|REQUEST_CONFLICT|NAVIGATION_REDIRECTED|NAVIGATION_SESSION_LIMIT|INTERACTION_SESSION_LIMIT|INTERACTION_TARGET_NOT_ALLOWED|ACTION_DEADLINE_EXCEEDED)$/.test(error?.message)
            ? error.message : unknownOutcome ?? "BROWSER_UNAVAILABLE";
          if (fingerprint && code === "INTERACTION_TARGET_NOT_ALLOWED")
            attempts.set(action.requestId, { fingerprint, result: {error:code} });
          return { error: code };
        }
      });
      const boundedWork = Promise.race([work, deadline]);
      // Preserve ordering even after a caller closes. The internal invocation has
      // its own bounded deadline; a reply timeout must not start a second call.
      queue = work.then(() => undefined, () => undefined);
      boundedWork.then(reply).catch(() => reply({ error: "BROWSER_UNAVAILABLE" }));
    });
  };
}

export async function createDevKitActionServer({ socketPath, invoke, actionTimeoutMs = ACTION_TIMEOUT_MS }) {
  const handler = createDevKitActionHandler({ invoke, actionTimeoutMs });
  await safePath(socketPath);
  const clients = new Set();
  const server = createServer({ allowHalfOpen: true }, socket => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    handler(socket);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o600);
  const identity = await lstat(socketPath);
  const close = async () => {
    for (const socket of clients) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    const current = await lstat(socketPath).catch(() => undefined);
    if (current?.isSocket() && current.dev === identity.dev && current.ino === identity.ino) await unlink(socketPath);
  };
  return { server, close };
}
