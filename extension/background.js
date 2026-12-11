'use strict';
// Service worker: keeps a WebSocket open to the local MCP bridge and executes
// the commands it sends. Nothing happens unless the user has switched
// automation on AND granted host access for the site being driven.

const DEFAULTS = { port: 8777, token: '', enabled: false };
const RING_SIZE = 500;
const GROUP_TITLE = 'Claude';
const RESTRICTED = /^(edge|chrome|about|devtools|view-source|edge-extension|chrome-extension|data|file):/i;

let ws = null;
let connected = false;
let lastError = null;
let connectingPromise = null;
let backoffMs = 1000;

/** tabId -> entry[] */
const consoleRing = new Map();
const networkRing = new Map();

// --------------------------------------------------------------- helpers ----

const version = chrome.runtime.getManifest().version;

// --- update notification ---------------------------------------------------
const VERSION_URL = 'https://raw.githubusercontent.com/Kaipacker205/claude_in_edge/main/VERSION';
const UPDATE_CHECK_MS = 6 * 60 * 60 * 1000; // 6 hours
const NOTIFICATION_ID = 'claude-edge-update';
let lastUpdateCheck = 0;
let remoteVersion = null;

async function fetchRemoteVersion() {
  try {
    const res = await fetch(VERSION_URL, { cache: 'no-cache' });
    if (!res.ok) return null;
    const text = (await res.text()).trim();
    return text || null;
  } catch {
    return null;
  }
}

function parseVersion(v) {
  return String(v || '').split('.').map((n) => Number(n) || 0);
}

function isNewer(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

async function checkForUpdates(force = false) {
  const now = Date.now();
  if (!force && now - lastUpdateCheck < UPDATE_CHECK_MS) return;
  lastUpdateCheck = now;

  const latest = await fetchRemoteVersion();
  if (!latest) return;

  remoteVersion = latest;
  const updateAvailable = isNewer(latest, version);

  await chrome.storage.local.set({
    updateAvailable,
    latestVersion: latest,
    currentVersion: version,
    lastUpdateCheck: now,
  });

  if (updateAvailable) {
    try {
      await chrome.notifications.clear(NOTIFICATION_ID);
      await chrome.notifications.create(NOTIFICATION_ID, {
        type: 'basic',
        iconUrl: 'icons/icon48.png',
        title: 'Claude in Edge — update available',
        message: 'Version ' + latest + ' is available (you have ' + version + '). Reload the extension to install.',
        priority: 2,
      });
    } catch {}
  }
}

function getConfig() {
  return chrome.storage.local.get(DEFAULTS);
}

function push(map, tabId, entry) {
  if (typeof tabId !== 'number') return;
  let arr = map.get(tabId);
  if (!arr) map.set(tabId, (arr = []));
  arr.push(entry);
  if (arr.length > RING_SIZE) arr.splice(0, arr.length - RING_SIZE);
}

function setBadge() {
  const text = connected ? 'on' : '';
  chrome.action.setBadgeText({ text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: '#1a7f5a' }).catch(() => {});
}

function broadcastState() {
  // The popup listens for this; it is fine if nobody does.
  chrome.runtime
    .sendMessage({ __claudeEdge: 'state', state: { connected, lastError } })
    .catch(() => {});
}

function originPatternFor(url) {
  try {
    const u = new URL(url);
    return u.origin + '/*';
  } catch {
    return null;
  }
}

async function hasAccess(url) {
  const pattern = originPatternFor(url);
  if (!pattern) return false;
  try {
    return await chrome.permissions.contains({ origins: [pattern] });
  } catch {
    return false;
  }
}

async function grantedOrigins() {
  const perms = await chrome.permissions.getAll();
  // Keep only patterns that are valid content-script matches. <all_urls> counts:
  // dropping it would silently unregister the capture scripts for users who
  // granted blanket access.
  return (perms.origins || []).filter((o) => /^(https?:|\*:|<all_urls>)/.test(o));
}

// captureVisibleTab ignores per-origin grants, and also rejects the wildcard
// "any scheme, any host" pattern: Chromium checks for the literal <all_urls>,
// which additionally covers file: and ftp:. Nothing narrower unlocks screenshots.
async function hasBroadAccess() {
  try {
    return await chrome.permissions.contains({ origins: ['<all_urls>'] });
  } catch {
    return false;
  }
}

// ------------------------------------------------------------ tab plumbing --

async function resolveTab(params) {
  if (params && typeof params.tabId === 'number') {
    const tab = await chrome.tabs.get(params.tabId).catch(() => null);
    if (!tab) throw new Error('No tab with id ' + params.tabId + '. Call edge_tabs_list for current ids.');
    return tab;
  }
  const groupId = await getGroupId();
  if (groupId != null) {
    const inGroup = await chrome.tabs.query({ groupId }).catch(() => []);
    const active = inGroup.find((t) => t.active) || inGroup[0];
    if (active) return active;
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error('No open tab to work with. Use edge_tabs_create first.');
  return tab;
}

async function getGroupId() {
  const { groupId } = await chrome.storage.session.get({ groupId: null });
  if (groupId == null) return null;
  const group = await chrome.tabGroups.get(groupId).catch(() => null);
  if (!group) {
    await chrome.storage.session.remove('groupId');
    return null;
  }
  return groupId;
}

async function addToGroup(tabId) {
  try {
    const existing = await getGroupId();
    if (existing != null) {
      await chrome.tabs.group({ tabIds: [tabId], groupId: existing });
      return existing;
    }
    const groupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: 'orange' });
    await chrome.storage.session.set({ groupId });
    return groupId;
  } catch {
    return null; // grouping is cosmetic; never fail a command over it
  }
}

async function assertDrivable(tab) {
  if (!tab.url || RESTRICTED.test(tab.url)) {
    throw new Error(
      'Cannot automate ' + (tab.url || 'this tab') + '. Browser-internal pages are off limits to extensions. ' +
        'Navigate the tab to an http(s) URL first.'
    );
  }
  if (!(await hasAccess(tab.url))) {
    const pattern = originPatternFor(tab.url);
    throw new Error(
      'Access has not been granted for ' + pattern + '. Open the Claude in Edge popup while that tab is ' +
        'active and press "Allow this site", then retry.'
    );
  }
}

async function ensureContentScript(tabId) {
  const ping = async () => {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { __claudeEdge: 'ping' });
      return Boolean(res && res.pong);
    } catch {
      return false;
    }
  };

  if (await ping()) return;

  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  // Best effort: the capture shim normally arrives at document_start via the
  // registered script, but inject it here too for tabs that loaded earlier.
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['injected.js'], world: 'MAIN' });
  } catch {}

  if (!(await ping())) throw new Error('The content script did not load in tab ' + tabId + '.');
}

async function toContent(tab, action, params) {
  await assertDrivable(tab);
  await ensureContentScript(tab.id);
  const res = await chrome.tabs.sendMessage(tab.id, { __claudeEdge: action, params: params || {} });
  if (!res) throw new Error('No response from the page for ' + action + '.');
  if (res.error) throw new Error(res.error);
  return res.result;
}

function waitForLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (status) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve(status);
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') finish('complete');
    };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    // Already finished loading?
    chrome.tabs.get(tabId).then(
      (t) => {
        if (t && t.status === 'complete') finish('complete');
      },
      () => finish('gone')
    );
  });
}

// ------------------------------------------------------------- screenshots --

function bytesToBase64(bytes) {
  let out = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(out);
}

async function shrink(dataUrl, maxWidth, format, quality) {
  const mime = format === 'png' ? 'image/png' : 'image/jpeg';
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, maxWidth / bitmap.width);
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();

  const outBlob = await canvas.convertToBlob(
    mime === 'image/jpeg' ? { type: mime, quality: Math.max(0.05, Math.min(1, quality / 100)) } : { type: mime }
  );
  const buf = new Uint8Array(await outBlob.arrayBuffer());
  return { data: bytesToBase64(buf), mimeType: mime, width, height };
}

// ------------------------------------------------------- trusted input (CDP) --
// Synthetic DOM events have isTrusted=false: many sites ignore them, and browsers only
// open file pickers / allow paste after a real user gesture. Input sent through the
// DevTools protocol (chrome.debugger) is trusted, exactly like a physical mouse/keyboard.
// While attached, Edge shows a "started debugging this browser" bar; we detach after a
// short idle so the bar goes away.

const debuggerTabs = new Map(); // tabId -> detach timer
const DETACH_AFTER_MS = 20000;

chrome.debugger.onDetach.addListener((source) => {
  const timer = debuggerTabs.get(source.tabId);
  if (timer) clearTimeout(timer);
  debuggerTabs.delete(source.tabId);
});

async function withDebugger(tabId) {
  if (!debuggerTabs.has(tabId)) {
    await chrome.debugger.attach({ tabId }, '1.3');
  } else {
    clearTimeout(debuggerTabs.get(tabId));
  }
  debuggerTabs.set(
    tabId,
    setTimeout(() => {
      debuggerTabs.delete(tabId);
      chrome.debugger.detach({ tabId }).catch(() => {});
    }, DETACH_AFTER_MS)
  );
}

function cdp(tabId, method, params) {
  return chrome.debugger.sendCommand({ tabId }, method, params || {});
}

const CDP_BUTTONS = { left: 'left', middle: 'middle', right: 'right' };

async function trustedClick(tabId, point, button, clickCount) {
  await withDebugger(tabId);
  const b = CDP_BUTTONS[button || 'left'] || 'left';
  const count = Math.max(1, Math.min(3, clickCount || 1));
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  for (let i = 1; i <= count; i++) {
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: b, clickCount: i });
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: b, clickCount: i });
  }
}

const NAMED_KEYS = {
  Enter: [13, '\r'], Tab: [9, ''], Escape: [27, ''], Backspace: [8, ''], Delete: [46, ''],
  ArrowLeft: [37, ''], ArrowUp: [38, ''], ArrowRight: [39, ''], ArrowDown: [40, ''],
  Home: [36, ''], End: [35, ''], PageUp: [33, ''], PageDown: [34, ''], ' ': [32, ' '],
};
// Editing shortcuts need an explicit command, or Chromium ignores them for CDP keys.
const CTRL_COMMANDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo', y: 'redo' };

async function trustedKey(tabId, params) {
  await withDebugger(tabId);
  const key = params.key;
  const modifiers = (params.alt ? 1 : 0) | (params.ctrl ? 2 : 0) | (params.meta ? 4 : 0) | (params.shift ? 8 : 0);
  const named = NAMED_KEYS[key];
  let vk, text, code;
  if (named) {
    [vk, text] = named;
    code = key === ' ' ? 'Space' : key;
  } else if (key.length === 1) {
    vk = key.toUpperCase().charCodeAt(0);
    text = key;
    code = /[a-z]/i.test(key) ? 'Key' + key.toUpperCase() : /[0-9]/.test(key) ? 'Digit' + key : '';
  } else {
    throw new Error('Unsupported key for trusted input: ' + key);
  }
  const chord = params.ctrl || params.alt || params.meta;
  const down = { type: chord || !text ? 'rawKeyDown' : 'keyDown', key, code, windowsVirtualKeyCode: vk, modifiers };
  if (!chord && text) down.text = text;
  const cmd = (params.ctrl || params.meta) && key.length === 1 ? CTRL_COMMANDS[key.toLowerCase()] : null;
  if (cmd) down.commands = [cmd];
  await cdp(tabId, 'Input.dispatchKeyEvent', down);
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers });
}

// ---------------------------------------------------------------- commands --

const commands = {
  async status() {
    const cfg = await getConfig();
    const { updateAvailable, latestVersion } = await chrome.storage.local.get({
      updateAvailable: false,
      latestVersion: null,
    });
    const origins = await grantedOrigins();
    const groupId = await getGroupId();
    const tabs = await chrome.tabs.query({});
    return {
      extensionVersion: version,
      extensionId: chrome.runtime.id,
      updateAvailable: Boolean(updateAvailable),
      latestVersion: latestVersion || null,
      automationEnabled: cfg.enabled,
      bridgePort: cfg.port,
      grantedOrigins: origins,
      screenshotsEnabled: await hasBroadAccess(),
      automationTabGroupId: groupId,
      openTabCount: tabs.length,
      trackedTabsWithLogs: {
        console: [...consoleRing.keys()],
        network: [...networkRing.keys()],
      },
      note: cfg.enabled
        ? undefined
        : 'Automation is switched OFF in the extension popup. Only edge_status will work until it is on.',
    };
  },

  async 'tabs.list'(params) {
    const query = params.allWindows === false ? { lastFocusedWindow: true } : {};
    const tabs = await chrome.tabs.query(query);
    const out = [];
    for (const t of tabs) {
      out.push({
        tabId: t.id,
        title: t.title,
        url: t.url,
        active: t.active,
        windowId: t.windowId,
        groupId: t.groupId,
        status: t.status,
        accessGranted: await hasAccess(t.url || ''),
        automatable: Boolean(t.url) && !RESTRICTED.test(t.url),
      });
    }
    return { tabs: out };
  },

  async 'tabs.create'(params) {
    const url = params.url || 'about:blank';
    const tab = await chrome.tabs.create({ url, active: params.active !== false });
    const groupId = await addToGroup(tab.id);
    const status = url === 'about:blank' ? 'complete' : await waitForLoad(tab.id, 30000);
    const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
    return {
      tabId: tab.id,
      url: fresh.url,
      title: fresh.title,
      groupId,
      loadStatus: status,
      accessGranted: await hasAccess(fresh.url || ''),
    };
  },

  async 'tabs.close'(params) {
    if (typeof params.tabId !== 'number') throw new Error('tabId is required.');
    await chrome.tabs.remove(params.tabId);
    consoleRing.delete(params.tabId);
    networkRing.delete(params.tabId);
    return { closed: params.tabId };
  },

  async navigate(params) {
    if (!params.url) throw new Error('url is required.');
    let target;
    try {
      target = new URL(params.url);
    } catch {
      throw new Error('Not a valid absolute URL: ' + params.url);
    }
    if (RESTRICTED.test(target.protocol)) {
      throw new Error('Refusing to navigate to ' + target.protocol + ' (browser-internal scheme).');
    }

    const tab = await resolveTab(params);
    await chrome.tabs.update(tab.id, { url: params.url });
    const status = params.waitForLoad === false ? 'skipped' : await waitForLoad(tab.id, 45000);
    const fresh = await chrome.tabs.get(tab.id).catch(() => null);
    const granted = await hasAccess((fresh && fresh.url) || params.url);
    return {
      tabId: tab.id,
      url: fresh && fresh.url,
      title: fresh && fresh.title,
      loadStatus: status,
      accessGranted: granted,
      hint: granted
        ? undefined
        : 'This origin has no access grant yet, so reading or clicking will fail. Grant it from the popup.',
    };
  },

  async screenshot(params) {
    const tab = await resolveTab(params);
    await assertDrivable(tab);
    if (!tab.active) await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});

    let dataUrl;
    try {
      dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    } catch (err) {
      const message = String((err && err.message) || err);
      if (/all_urls|activeTab/i.test(message) && !(await hasBroadAccess())) {
        throw new Error(
          'Screenshots need blanket host access: captureVisibleTab is the one API that ignores ' +
            'per-site grants. Open the Claude in Edge popup and press "Allow all sites". ' +
            'Every other tool keeps working with per-site grants only. (Browser said: ' + message + ')'
        );
      }
      throw new Error(message);
    }
    const shot = await shrink(
      dataUrl,
      params.maxWidth || 1280,
      params.format === 'png' ? 'png' : 'jpeg',
      params.quality || 80
    );
    return { tabId: tab.id, url: tab.url, title: tab.title, screenshot: shot };
  },

  async 'page.read'(params) {
    const tab = await resolveTab(params);
    const result = await toContent(tab, 'read', params);
    return { tabId: tab.id, url: tab.url, ...result };
  },

  async 'page.text'(params) {
    const tab = await resolveTab(params);
    const result = await toContent(tab, 'text', params);
    return { tabId: tab.id, url: tab.url, ...result };
  },

  async 'page.find'(params) {
    const tab = await resolveTab(params);
    return { tabId: tab.id, ...(await toContent(tab, 'find', params)) };
  },

  async 'page.waitFor'(params) {
    const tab = await resolveTab(params);
    return { tabId: tab.id, ...(await toContent(tab, 'waitFor', params)) };
  },

  async 'input.click'(params) {
    const tab = await resolveTab(params);
    const loc = await toContent(tab, 'locate', params);
    const count = Math.max(1, Math.min(3, params.clickCount || 1));
    try {
      await trustedClick(tab.id, loc.point, params.button, count);
      return { tabId: tab.id, clicked: loc.target, at: loc.point, clickCount: count, trusted: true };
    } catch (err) {
      // DevTools open on the tab, or the debugger refused: fall back to synthetic events.
      const res = await toContent(tab, 'click', params);
      return { tabId: tab.id, ...res, trusted: false, note: 'Trusted input unavailable (' + String((err && err.message) || err) + '); used synthetic events.' };
    }
  },

  async 'input.type'(params) {
    const tab = await resolveTab(params);
    return { tabId: tab.id, ...(await toContent(tab, 'type', params)) };
  },

  async 'input.key'(params) {
    const tab = await resolveTab(params);
    if (!params.key) throw new Error('key is required.');
    if (params.ref || params.selector) await toContent(tab, 'locate', params);
    try {
      await trustedKey(tab.id, params);
      return { tabId: tab.id, key: params.key, trusted: true };
    } catch (err) {
      const res = await toContent(tab, 'key', params);
      return { tabId: tab.id, ...res, trusted: false, note: 'Trusted input unavailable (' + String((err && err.message) || err) + '); used synthetic events.' };
    }
  },

  // Put local files into an <input type=file> without opening the OS picker.
  async 'input.upload'(params) {
    const tab = await resolveTab(params);
    await assertDrivable(tab);
    const files = params.paths || (params.path ? [params.path] : []);
    if (!files.length) throw new Error('paths is required (absolute file paths).');
    await withDebugger(tab.id);
    const { root } = await cdp(tab.id, 'DOM.getDocument', { depth: -1, pierce: true });
    const { nodeId } = await cdp(tab.id, 'DOM.querySelector', { nodeId: root.nodeId, selector: params.selector || 'input[type=file]' });
    if (!nodeId) throw new Error('No element matches ' + (params.selector || 'input[type=file]') + '. Click the site\'s upload button first if it creates the input on demand.');
    await cdp(tab.id, 'DOM.setFileInputFiles', { nodeId, files });
    return { tabId: tab.id, uploaded: files, selector: params.selector || 'input[type=file]' };
  },

  // Reload the extension itself (after its files were updated on disk).
  async 'extension.reload'() {
    setTimeout(() => chrome.runtime.reload(), 300);
    return { reloading: true, fromVersion: version };
  },

  async 'input.scroll'(params) {
    const tab = await resolveTab(params);
    return { tabId: tab.id, ...(await toContent(tab, 'scroll', params)) };
  },

  async eval(params) {
    if (!params.code) throw new Error('code is required.');
    const tab = await resolveTab(params);
    await assertDrivable(tab);

    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      args: [params.code],
      func: async (src) => {
        try {
          // eslint-disable-next-line no-new-func
          const fn = new Function('return (async () => {' + src + '})()');
          const value = await fn();
          let serialised;
          try {
            serialised = JSON.parse(JSON.stringify(value === undefined ? null : value));
          } catch {
            serialised = String(value);
          }
          return { ok: true, value: serialised };
        } catch (err) {
          return { ok: false, error: String((err && err.message) || err) };
        }
      },
    });

    const out = res && res.result;
    if (!out) throw new Error('The page returned nothing.');
    if (!out.ok) {
      throw new Error(
        out.error +
          (/unsafe-eval|Content Security Policy/i.test(out.error)
            ? ' (this page\'s Content-Security-Policy forbids dynamic code; use edge_read_page / edge_click instead)'
            : '')
      );
    }
    return { tabId: tab.id, value: out.value };
  },

  async 'logs.console'(params) {
    const tab = await resolveTab(params);
    let entries = consoleRing.get(tab.id) || [];
    if (params.level) entries = entries.filter((e) => e.level === params.level);
    if (params.pattern) {
      let re;
      try {
        re = new RegExp(params.pattern, 'i');
      } catch (err) {
        throw new Error('Bad regex: ' + err.message);
      }
      entries = entries.filter((e) => re.test(e.text));
    }
    const limit = params.limit || 100;
    const out = entries.slice(-limit);
    if (params.clear) consoleRing.delete(tab.id);
    return {
      tabId: tab.id,
      total: entries.length,
      returned: out.length,
      entries: out,
      note: out.length
        ? undefined
        : 'Nothing captured. Console capture starts when the page loads with access already granted, so reload the tab after granting.',
    };
  },

  async 'logs.network'(params) {
    const tab = await resolveTab(params);
    let entries = networkRing.get(tab.id) || [];
    if (params.onlyFailed) entries = entries.filter((e) => e.failed || (e.status && e.status >= 400));
    if (params.pattern) {
      let re;
      try {
        re = new RegExp(params.pattern, 'i');
      } catch (err) {
        throw new Error('Bad regex: ' + err.message);
      }
      entries = entries.filter((e) => re.test(e.url));
    }
    const limit = params.limit || 100;
    const out = entries.slice(-limit);
    if (params.clear) networkRing.delete(tab.id);
    return {
      tabId: tab.id,
      total: entries.length,
      returned: out.length,
      entries: out,
      note: out.length
        ? undefined
        : 'Nothing captured. Capture covers fetch/XHR from page load onward, so reload the tab after granting access.',
    };
  },
};

// -------------------------------------------------------------- ws bridge ----

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

async function dispatch(msg) {
  const handler = commands[msg.command];
  if (!handler) {
    return send({ id: msg.id, ok: false, error: 'Unknown command: ' + msg.command });
  }
  if (msg.command !== 'status') {
    const { enabled } = await getConfig();
    if (!enabled) {
      return send({
        id: msg.id,
        ok: false,
        error: 'Automation is switched off. Turn it on in the Claude in Edge popup, then retry.',
      });
    }
  }
  try {
    const result = await handler(msg.params || {});
    send({ id: msg.id, ok: true, result });
  } catch (err) {
    send({ id: msg.id, ok: false, error: String((err && err.message) || err) });
  }
}

async function connect(force) {
  const cfg = await getConfig();
  if (!cfg.enabled && !force) return;
  if (!cfg.token) {
    lastError = 'No pairing token set. Paste the token from ~/.claude-in-edge/token into the popup.';
    broadcastState();
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (connectingPromise) return connectingPromise;

  connectingPromise = new Promise((resolve) => {
    let socket;
    try {
      socket = new WebSocket('ws://127.0.0.1:' + cfg.port + '/');
    } catch (err) {
      lastError = 'Could not open socket: ' + err.message;
      connectingPromise = null;
      broadcastState();
      return resolve();
    }
    ws = socket;

    socket.onopen = () => {
      send({
        type: 'hello',
        token: cfg.token,
        version,
        extensionId: chrome.runtime.id,
        userAgent: navigator.userAgent,
      });
    };

    socket.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'hello.ok') {
        connected = true;
        lastError = null;
        backoffMs = 1000;
        setBadge();
        broadcastState();
        return resolve();
      }
      if (msg.type === 'hello.error') {
        lastError = 'Bridge rejected the token. Check the popup token against ~/.claude-in-edge/token.';
        connected = false;
        broadcastState();
        return;
      }
      if (msg.id && msg.command) dispatch(msg);
    };

    socket.onerror = () => {
      lastError = 'Cannot reach the bridge on port ' + cfg.port + '. Is the MCP server running?';
    };

    socket.onclose = () => {
      const wasConnected = connected;
      connected = false;
      ws = null;
      connectingPromise = null;
      setBadge();
      broadcastState();
      if (wasConnected) lastError = 'Bridge connection closed.';
      resolve();
    };
  });

  return connectingPromise;
}

function disconnect() {
  if (ws) {
    try {
      ws.close(1000, 'disabled');
    } catch {}
  }
  ws = null;
  connected = false;
  setBadge();
  broadcastState();
}

// Service workers get evicted; the alarm both reconnects and keeps us warm.
chrome.alarms.create('keepalive', { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'keepalive') return;
  const { enabled } = await getConfig();
  if (!enabled) return;
  if (connected) send({ type: 'ping' });
  else {
    backoffMs = Math.min(backoffMs * 2, 30000);
    connect();
  }
  checkForUpdates();
});

// ------------------------------------------------------ script registration --

async function syncRegistrations() {
  const origins = await grantedOrigins();
  const ids = ['claude-edge-capture', 'claude-edge-relay'];
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids });
    if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) });
  } catch {}
  if (!origins.length) return;
  try {
    await chrome.scripting.registerContentScripts([
      {
        id: 'claude-edge-capture',
        matches: origins,
        js: ['injected.js'],
        runAt: 'document_start',
        world: 'MAIN',
        allFrames: false,
      },
      {
        id: 'claude-edge-relay',
        matches: origins,
        js: ['content.js'],
        runAt: 'document_start',
        world: 'ISOLATED',
        allFrames: false,
      },
    ]);
  } catch (err) {
    lastError = 'Could not register capture scripts: ' + err.message;
  }
}

chrome.permissions.onAdded.addListener(syncRegistrations);
chrome.permissions.onRemoved.addListener(syncRegistrations);

// --------------------------------------------------------- message routing --

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.__claudeEdge) return;

  switch (msg.__claudeEdge) {
    case 'log': {
      const tabId = sender.tab && sender.tab.id;
      if (msg.kind === 'console') push(consoleRing, tabId, msg.entry);
      else if (msg.kind === 'network') push(networkRing, tabId, msg.entry);
      return;
    }
    case 'getState':
      getConfig().then(async (cfg) => {
        sendResponse({
          connected,
          lastError,
          config: cfg,
          version,
          grantedOrigins: await grantedOrigins(),
        });
      });
      return true;
    case 'setConfig':
      chrome.storage.local.set(msg.config).then(async () => {
        const cfg = await getConfig();
        if (cfg.enabled) {
          disconnect();
          await connect(true);
        } else {
          disconnect();
        }
        sendResponse({ connected, lastError });
      });
      return true;
    case 'reconnect':
      (async () => {
        disconnect();
        await connect(true);
        sendResponse({ connected, lastError });
      })();
      return true;
    case 'permissionsChanged':
      syncRegistrations().then(() => sendResponse({ ok: true }));
      return true;
    case 'checkForUpdates':
      checkForUpdates(true).then(() => sendResponse({ ok: true, version, remoteVersion }));
      return true;
    default:
      return;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  consoleRing.delete(tabId);
  networkRing.delete(tabId);
});

chrome.runtime.onInstalled.addListener(() => {
  syncRegistrations();
  connect();
  checkForUpdates();
});
chrome.runtime.onStartup.addListener(() => {
  syncRegistrations();
  connect();
  checkForUpdates();
});

// Cold start of the worker for any other reason.
syncRegistrations();
connect();
checkForUpdates();
setBadge();
