#!/usr/bin/env node
'use strict';
// Focused retest after the screenshot permission fix. Also proves the console
// and network capture hooks really record (example.com is silent, so passing
// there meant nothing).
//   node tools/retest.js

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const SERVER = path.join(__dirname, '..', 'server', 'mcp-server.js');
const SHOT = path.join(__dirname, 'smoke-screenshot.jpg');
const WAIT_MS = Number(process.env.SMOKE_WAIT_MS || 1800000);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function step(name, ok, detail) {
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '\n        ' + detail : ''));
  if (!ok) failures++;
}

function rpcClient(child) {
  const waiters = new Map();
  readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const w = waiters.get(msg.id);
    if (w) {
      waiters.delete(msg.id);
      w(msg);
    }
  });
  let id = 0;
  return {
    send(method, params) {
      const messageId = ++id;
      const p = new Promise((resolve, reject) => {
        waiters.set(messageId, resolve);
        setTimeout(() => reject(new Error(method + ' timed out')), 90000);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: messageId, method, params }) + '\n');
      return p;
    },
    notify(method) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
    },
  };
}

async function main() {
  const child = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.on('data', (d) => process.stderr.write(String(d)));
  const rpc = rpcClient(child);

  const call = async (name, args) => {
    const res = await rpc.send('tools/call', { name, arguments: args || {} });
    const block = res.result.content.find((b) => b.type === 'text');
    let data = null;
    try {
      data = JSON.parse(block.text);
    } catch {}
    return { isError: Boolean(res.result.isError), text: block.text, data, content: res.result.content };
  };

  await wait(600);
  await rpc.send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'retest', version: '0' } });
  rpc.notify('notifications/initialized');

  console.log('\nReload the extension at edge://extensions, then reopen the popup.');
  console.log('Waiting for it to reconnect...\n');

  const deadline = Date.now() + WAIT_MS;
  let status;
  for (;;) {
    status = (await call('edge_status')).data;
    if (status.extensionConnected && status.browser && status.browser.automationEnabled) break;
    if (Date.now() > deadline) {
      step('extension reconnects after reload', false, 'timed out');
      child.kill();
      return finish();
    }
    process.stdout.write('.');
    await wait(2000);
  }
  console.log('');
  step('extension reconnects after reload', true, 'granted: ' + JSON.stringify(status.browser.grantedOrigins));

  // ------------------------------------------------ blanket access gate ----
  // Only <all_urls> counts. `*://*/*` looks equivalent but captureVisibleTab
  // rejects it, which is exactly what the first retest run got wrong.
  const broad = (s) => s.browser.screenshotsEnabled === true;
  if (!broad(status)) {
    console.log('\n  >> Press "Allow all sites" in the popup (needed for screenshots).\n');
    for (;;) {
      status = (await call('edge_status')).data;
      if (broad(status)) break;
      if (Date.now() > deadline) {
        step('blanket host access granted', false, 'never granted');
        child.kill();
        return finish();
      }
      await wait(2000);
    }
  }
  step('blanket host access granted', true, JSON.stringify(status.browser.grantedOrigins));

  // ------------------------------------------------------------- the run ----
  const created = await call('edge_tabs_create', { url: 'https://example.com/' });
  if (created.isError) {
    step('open a test tab', false, created.text);
    child.kill();
    return finish();
  }
  const tabId = created.data.tabId;
  step('open a test tab', true, 'tabId=' + tabId);

  // Reload so the document_start capture hooks are definitely installed.
  await call('edge_navigate', { tabId, url: 'https://example.com/' });
  await wait(800);

  const shot = await call('edge_screenshot', { tabId });
  const image = shot.content.find((b) => b.type === 'image');
  if (image) fs.writeFileSync(SHOT, Buffer.from(image.data, 'base64'));
  step(
    'edge_screenshot captures the tab',
    Boolean(image),
    image ? 'saved ' + SHOT + ' (' + shot.data.screenshot.width + 'x' + shot.data.screenshot.height + ')' : shot.text
  );

  // Generate real console + network traffic inside the page, then read it back.
  const noise = await call('edge_eval', {
    tabId,
    code:
      "console.log('[claude-test] hello from the page');" +
      "console.error('[claude-test] deliberate error');" +
      "await fetch('/?claude-test=1').catch(() => {});" +
      "return 'done';",
  });
  step('eval generates console + network traffic', !noise.isError, noise.isError ? noise.text : JSON.stringify(noise.data.value));
  await wait(900);

  const logs = await call('edge_console', { tabId, pattern: 'claude-test' });
  step(
    'edge_console captured the log lines',
    !logs.isError && logs.data.returned >= 2,
    logs.isError ? logs.text : logs.data.returned + ' entries: ' + JSON.stringify((logs.data.entries || []).map((e) => e.level + ': ' + e.text))
  );

  const net = await call('edge_network', { tabId, pattern: 'claude-test' });
  step(
    'edge_network captured the fetch',
    !net.isError && net.data.returned >= 1,
    net.isError ? net.text : JSON.stringify((net.data.entries || []).map((e) => e.method + ' ' + e.url + ' -> ' + e.status))
  );

  const filtered = await call('edge_console', { tabId, level: 'error', pattern: 'claude-test' });
  step('console filtering by level works', !filtered.isError && filtered.data.returned === 1, filtered.isError ? filtered.text : filtered.data.returned + ' error entry');

  child.stdin.end();
  await wait(300);
  child.kill();
  finish();
}

function finish() {
  console.log('\n' + (failures ? failures + ' step(s) failed' : 'all steps passed'));
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error('\nretest crashed: ' + (err && err.stack));
  process.exit(1);
});
