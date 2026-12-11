import { access, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const leadingClientImport = /^\s*(?:(?:const|let|var)\s+(?<binding>[$\w]+|\{\s*setupBrowserRuntime\s*,?\s*\})\s*=\s*)?await\s+import\s*\(\s*(?<literal>(?<quote>['"`])(?<url>[^'"`\\\r\n]+)\k<quote>)\s*\)[ \t]*(?:;|\r?\n|$)/d;
const versionedClientSuffix = /^\d[\w.-]*\/scripts\/browser-client\.mjs$/;

const releaseDirective = '// Local Chrome: release existing tab after this call';
const cleanupDirective = '// Local Chrome: close temporary tabs after this call';
const temporaryTabGuidance = `Automatically clean up temporary tabs you open for lookup, research, or verification. For a self-contained operation using only new temporary tabs, begin one js call with the exact first line ${cleanupDirective}. Open and use those tabs in that call. Local Chrome runs Chrome's normal cleanup as soon as the call ends, including after a browser action error. For tasks that need several calls, keep track of the temporary tabs you created and close them individually as soon as their work is finished, before replying. Close only tabs you created for this task and can identify. Opening a page to report a fact from it is a lookup. If a new tab is itself an output the user needs open, call await tab.markDeliverable(). For a tab needed to resume an unfinished workflow, call await tab.markHandoff(). Local Chrome falls back to cleaning up unmarked temporary tabs after browser work goes quiet. Pre-existing user tabs stay open.`;
const releaseGuidance = `When the user asks to release an existing tab after a self-contained task, use one js call beginning with the exact comment ${releaseDirective} followed by the signed bootstrap, claim, and action. Start with this comment before claiming the tab. Use only the requested already-open tab. Keep it unmarked and open. Leave all other browser calls and tabs outside that isolated turn.`;

export function stripReleaseDirective(message) {
  const args = message.params?.arguments;
  if (typeof args?.code !== 'string') return message;
  const firstLine = /^([^\r\n]*)\r?\n/u.exec(args.code);
  if (firstLine?.[1] !== releaseDirective && firstLine?.[1] !== cleanupDirective) return message;
  return {
    ...message,
    params: {
      ...message.params,
      arguments: {...args, code: args.code.slice(firstLine[0].length)},
    },
  };
}

const existingTabGuidance = 'For a tab the user already has open, call await chrome.user.openTabs(), find the requested tab by its URL or title, then pass that exact returned object to await chrome.user.claimTab(match). Use the returned Tab.';

function browserClientUrl(appPath) {
  return pathToFileURL(join(appPath, 'Contents/Resources/plugins/openai-bundled/plugins/chrome/scripts/browser-client.mjs')).href;
}

function importPath(value) {
  try {
    const path = value.startsWith('file:') ? fileURLToPath(value) : value;
    return isAbsolute(path) ? path : null;
  } catch {
    return null;
  }
}

export async function useVerifiedBrowserClient(message, appPath, verifiedSha256, home = homedir()) {
  if (message?.method !== 'tools/call' || message.params?.name !== 'js' || !verifiedSha256) return message;
  const { code } = message.params.arguments ?? {};
  const imported = typeof code === 'string' ? leadingClientImport.exec(code) : null;
  if (!imported) return message;
  const path = importPath(imported.groups.url);
  const cache = join(home, '.codex/plugins/cache/openai-bundled/chrome');
  if (!path || !versionedClientSuffix.test(relative(cache, path))) return message;

  // Use only the current signed client that matches the serving runtime.
  const url = browserClientUrl(appPath);
  const bytes = await readFile(fileURLToPath(url)).catch(() => null);
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== verifiedSha256) return null;

  const [start, end] = imported.indices.groups.literal;
  return {
    ...message,
    params: {
      ...message.params,
      arguments: {
        ...message.params.arguments,
        code: code.slice(0, start) + JSON.stringify(url) + code.slice(end),
      },
    },
  };
}

export function bootstrapGuidance(appPath) {
  const url = browserClientUrl(appPath);
  return [
    'Current verified browser bootstrap. For a fresh or sleeping worker, start your js call with:',
    `var client = await import(${JSON.stringify(url)}); globalThis.agent = await client.setupBrowserRuntime(); var chrome = await agent.browsers.get("chrome");`,
    'Use the signed path above and select Chrome, never the cdp backend. Keep open tab IDs in the chat.',
    existingTabGuidance,
    releaseGuidance,
    temporaryTabGuidance,
    'chrome.tabs.list() lists the tabs this session already controls. For a saved tab ID, try await chrome.tabs.get(savedTabId). If that tab is no longer attached, find it by URL and title in chrome.user.openTabs() and claim it again.',
    'If you cannot uniquely identify the requested existing tab, tell the user. Follow any browser access prompts.',
    'For a live title or heading, use tab.title() or tab.playwright.domSnapshot() directly. Avoid waiting on a guessed selector to inspect the page.',
  ].join('\n');
}

export function startsWithBrowserSetup(message, appPath) {
  const code = message?.params?.arguments?.code;
  if (typeof code !== 'string') return false;

  // Recognize a leading, literal import followed by real setup. A mention of
  // the path inside a comment, string or later action is not a fresh setup.
  const imported = leadingClientImport.exec(code);
  if (!imported?.groups.binding) return false;
  const url = browserClientUrl(appPath);
  if (imported.groups.url !== url && imported.groups.url !== fileURLToPath(url)) return false;

  const setup = /^\s*(?:(?:const|let|var)\s+[$\w]+|globalThis\.agent)\s*=\s*await\s+(?:(?<namespace>[$\w]+)\.)?setupBrowserRuntime\s*\(\s*\)[ \t]*(?:;|\r?\n|$)/.exec(code.slice(imported[0].length));
  if (!setup) return false;
  return imported.groups.binding.startsWith('{')
    ? setup.groups.namespace === undefined
    : setup.groups.namespace === imported.groups.binding;
}

export function addGuidance(message, request, guidance) {
  if (!message?.result || message.error) return message;
  if (request?.method === 'initialize') {
    const instructions = message.result.instructions;
    return {...message, result: {...message.result, instructions: [guidance, instructions].filter(Boolean).join('\n\n')}};
  }
  if (request?.method === 'tools/list' && Array.isArray(message.result.tools)) {
    return {...message, result: {...message.result, tools: message.result.tools.map(tool => tool.name === 'js' ? {...tool, description: `${tool.description ?? ''}\n\n${guidance}`} : tool)}};
  }
  if (request?.method === 'tools/call') {
    const { name, arguments: args } = request.params ?? {};
    if (name === 'js_reset' && message.result.isError !== true) {
      return appendGuidance(message, guidance);
    }
    if (name === 'js' && typeof args?.code === 'string') {
      // Include lifecycle guidance in live calls while hosted chats still use
      // the previously cached tool description.
      const tips = [];
      if (/\.tabs\s*\.\s*list\s*\(/u.test(args.code)) {
        tips.push('chrome.tabs.list() lists the tabs this session already controls. ' + existingTabGuidance);
      }
      if (/\.tabs\s*\.\s*new\s*\(/u.test(args.code)) {
        tips.push(temporaryTabGuidance);
      }
      if (tips.length > 0) return appendGuidance(message, tips.join('\n'));
    }
  }
  return message;
}

function appendGuidance(message, text) {
  const content = [...(message.result.content ?? []), {type: 'text', text}];
  return {...message, result: {...message.result, content}};
}

export async function missingVersionedClient(message, exists = async path => access(path).then(() => true, () => false)) {
  if (message?.method !== 'tools/call' || message.params?.name !== 'js') return false;
  const code = message.params.arguments?.code;
  if (typeof code !== 'string') return false;
  for (const match of code.matchAll(/\bimport\s*\(\s*(["'`])([^"'`]+)\1\s*\)/g)) {
    const value = match[2];
    if (!/\/plugins\/cache\/openai-bundled\/chrome\/\d[\w.-]*\/scripts\/browser-client\.mjs$/.test(value)) continue;
    const path = importPath(value);
    if (path && !await exists(path)) return true;
  }
  return false;
}
