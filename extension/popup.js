'use strict';

const $ = (id) => document.getElementById(id);
const RESTRICTED = /^(edge|chrome|about|devtools|view-source|edge-extension|chrome-extension|data|file):/i;

let activeTab = null;

function ask(message) {
  return chrome.runtime.sendMessage(message).catch(() => null);
}

function paintStatus(state) {
  const connected = Boolean(state && state.connected);
  $('dot').classList.toggle('on', connected);
  $('statusText').textContent = connected ? 'connected' : 'not connected';

  const err = state && state.lastError;
  $('error').hidden = !err || connected;
  $('error').textContent = err || '';
}

async function paintOrigins(origins) {
  const list = $('origins');
  list.textContent = '';
  $('noOrigins').hidden = origins.length > 0;

  for (const origin of origins) {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = origin;
    label.title = origin;

    const revoke = document.createElement('button');
    revoke.textContent = 'Revoke';
    revoke.addEventListener('click', async () => {
      await chrome.permissions.remove({ origins: [origin] });
      await ask({ __claudeEdge: 'permissionsChanged' });
      refresh();
    });

    li.append(label, revoke);
    list.append(li);
  }
}

async function refresh() {
  const state = await ask({ __claudeEdge: 'getState' });
  if (!state) {
    $('statusText').textContent = 'service worker asleep';
    return;
  }
  paintStatus(state);
  $('enabled').checked = Boolean(state.config.enabled);
  if (document.activeElement !== $('port')) $('port').value = state.config.port;
  if (document.activeElement !== $('token')) $('token').value = state.config.token || '';
  paintOrigins(state.grantedOrigins || []);

  // Screenshots need the literal <all_urls> pattern; *://*/* does not qualify.
  const canCapture = await chrome.permissions.contains({ origins: ['<all_urls>'] });
  $('shotHint').textContent = canCapture
    ? 'Screenshots enabled.'
    : 'Screenshots need "Allow all sites" — the capture API accepts nothing narrower. Everything else works per-site.';

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tab || null;

  // Update banner
  const updateSection = $('updateSection');
  const updateNote = $('updateNote');
  if (state.updateAvailable) {
    updateSection.hidden = false;
    updateNote.textContent = 'Version ' + state.latestVersion + ' is available (you have ' + state.version + ').';
  } else {
    updateSection.hidden = true;
  }

  const hint = $('siteHint');
  const allow = $('allowSite');
  if (!tab || !tab.url || RESTRICTED.test(tab.url)) {
    allow.disabled = true;
    hint.textContent = 'This tab is a browser page; extensions cannot act on it.';
    return;
  }
  const origin = new URL(tab.url).origin;
  const granted = await chrome.permissions.contains({ origins: [origin + '/*'] });
  allow.disabled = granted;
  hint.textContent = granted ? origin + ' is already allowed.' : 'Current site: ' + origin;
}

$('enabled').addEventListener('change', async () => {
  const res = await ask({ __claudeEdge: 'setConfig', config: { enabled: $('enabled').checked } });
  paintStatus(res);
  setTimeout(refresh, 400);
});

$('save').addEventListener('click', async () => {
  const port = Number($('port').value) || 8777;
  const token = $('token').value.trim();
  const res = await ask({
    __claudeEdge: 'setConfig',
    config: { port, token, enabled: true },
  });
  $('enabled').checked = true;
  paintStatus(res);
  setTimeout(refresh, 600);
});

$('reveal').addEventListener('click', () => {
  const field = $('token');
  const hidden = field.type === 'password';
  field.type = hidden ? 'text' : 'password';
  $('reveal').textContent = hidden ? 'Hide' : 'Show';
});

$('allowSite').addEventListener('click', async () => {
  if (!activeTab || !activeTab.url) return;
  const origin = new URL(activeTab.url).origin + '/*';
  // permissions.request needs the popup's user gesture, so it has to run here.
  const granted = await chrome.permissions.request({ origins: [origin] });
  if (granted) {
    await ask({ __claudeEdge: 'permissionsChanged' });
    // Capture hooks install at document_start, so reload to start recording.
    chrome.tabs.reload(activeTab.id);
  }
  refresh();
});

$('allowAll').addEventListener('click', async () => {
  // <all_urls> rather than *://*/* : captureVisibleTab accepts nothing narrower.
  const granted = await chrome.permissions.request({ origins: ['<all_urls>'] });
  if (granted) await ask({ __claudeEdge: 'permissionsChanged' });
  refresh();
});

$('checkUpdate').addEventListener('click', async () => {
  await ask({ __claudeEdge: 'checkForUpdates' });
  refresh();
});

$('reloadExt').addEventListener('click', async () => {
  await ask({ __claudeEdge: 'extension.reload' });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.__claudeEdge === 'state') paintStatus(msg.state);
});

refresh();
setInterval(refresh, 2000);
