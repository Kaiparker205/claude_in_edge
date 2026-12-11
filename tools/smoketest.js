#!/usr/bin/env node
'use strict';
// Drives the REAL Edge extension through the REAL MCP server.
// Run it, then pair the popup; it waits for you and reports each step.
//   node tools/smoketest.js [url]

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const SERVER = path.join(__dirname, '..', 'server', 'mcp-server.js');
const SHOT = path.join(__dirname, 'smoke-screenshot.jpg');
const TARGET = process.argv[2] || 'https://example.com/';
// Pairing is a manual step, so wait generously. Override with SMOKE_WAIT_MS.
const WAIT_FOR_USER_MS = Number(process.env.SMOKE_WAIT_MS || 1800000);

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
    let parsed = null;
    try {
      parsed = JSON.parse(block.text);
    } catch {}
    return { isError: Boolean(res.result.isError), text: block.text, data: parsed, content: res.result.content };
  };

  await wait(600);
  await rpc.send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoketest', version: '0' } });
  rpc.notify('notifications/initialized');

  // ------------------------------------------------- wait for the browser ----
  console.log('\nWaiting for the Edge extension to connect...');
  console.log('In the extension popup: paste the token, port 8777, Save & connect, then turn on Allow automation.\n');

  const deadline = Date.now() + WAIT_FOR_USER_MS;
  let status = null;
  let announced = false;
  for (;;) {
    status = (await call('edge_status')).data;
    if (status.extensionConnected) break;
    if (Date.now() > deadline) {
      step('extension connects to the bridge', false, 'gave up after ' + Math.round(WAIT_FOR_USER_MS / 60000) + ' minutes');
      child.kill();
      return finish();
    }
    if (!announced) {
      announced = true;
      process.stdout.write('  (waiting');
    }
    process.stdout.write('.');
    await wait(2000);
  }
  if (announced) process.stdout.write(')\n');

  step('extension connects to the bridge', true, 'v' + status.extension.version + ' / ' + (status.extension.userAgent.match(/Edg\/[\d.]+/) || ['unknown UA'])[0]);

  // ------------------------------------------------------ automation gate ----
  while (status.browser && status.browser.automationEnabled === false) {
    console.log('  ..  automation is still OFF in the popup, waiting');
    await wait(3000);
    status = (await call('edge_status')).data;
    if (Date.now() > deadline) break;
  }
  step('automation toggle is on', Boolean(status.browser && status.browser.automationEnabled));

  // ------------------------------------------------------------- the run ----
  const tabs = await call('edge_tabs_list');
  step('edge_tabs_list works', !tabs.isError && Array.isArray(tabs.data.tabs), tabs.isError ? tabs.text : tabs.data.tabs.length + ' tabs open');

  const created = await call('edge_tabs_create', { url: TARGET });
  step('edge_tabs_create opens ' + TARGET, !created.isError && typeof created.data.tabId === 'number', created.isError ? created.text : 'tabId=' + created.data.tabId + ' group=' + created.data.groupId);
  if (created.isError) {
    child.kill();
    return finish();
  }
  const tabId = created.data.tabId;

  // Host access has to be granted by hand, from the popup, on that tab.
  if (!created.data.accessGranted) {
    console.log('\n  >> Open the popup on the new tab and press "Allow this site".\n');
    for (;;) {
      const list = await call('edge_tabs_list');
      const tab = list.data.tabs.find((t) => t.tabId === tabId);
      if (tab && tab.accessGranted) break;
      if (Date.now() > deadline) {
        step('site access granted for ' + TARGET, false, 'never granted');
        child.kill();
        return finish();
      }
      await wait(2000);
    }
  }
  step('site access granted for ' + TARGET, true);

  const read = await call('edge_read_page', { tabId });
  step('edge_read_page returns a snapshot', !read.isError && Array.isArray(read.data.elements), read.isError ? read.text : read.data.elements.length + ' elements, title=' + JSON.stringify(read.data.title));

  const text = await call('edge_get_page_text', { tabId });
  step('edge_get_page_text extracts text', !text.isError && text.data.chars > 0, text.isError ? text.text : text.data.chars + ' chars: ' + JSON.stringify(text.data.text.slice(0, 60)));

  const found = await call('edge_find', { tabId, text: 'more' });
  step('edge_find runs', !found.isError, found.isError ? found.text : found.data.count + ' matches for "more"');

  const scrolled = await call('edge_scroll', { tabId, direction: 'bottom' });
  step('edge_scroll works', !scrolled.isError, scrolled.isError ? scrolled.text : 'y=' + scrolled.data.y);

  const evaluated = await call('edge_eval', { tabId, code: 'return { ua: navigator.userAgent.slice(0,24), title: document.title };' });
  step('edge_eval runs JS in the page', !evaluated.isError, evaluated.isError ? evaluated.text : JSON.stringify(evaluated.data.value));

  const shot = await call('edge_screenshot', { tabId });
  const image = shot.content.find((b) => b.type === 'image');
  if (image) fs.writeFileSync(SHOT, Buffer.from(image.data, 'base64'));
  step('edge_screenshot captures the tab', Boolean(image), image ? 'saved ' + SHOT + ' (' + shot.data.screenshot.width + 'x' + shot.data.screenshot.height + ')' : shot.text);

  const logs = await call('edge_console', { tabId });
  step('edge_console responds', !logs.isError, logs.isError ? logs.text : logs.data.returned + ' entries captured');

  const net = await call('edge_network', { tabId });
  step('edge_network responds', !net.isError, net.isError ? net.text : net.data.returned + ' requests captured');

  // A real click: follow the first link on the page, if there is one.
  const link = (read.data.elements || []).find((e) => e.role === 'link' && e.href);
  if (link) {
    const clicked = await call('edge_click', { tabId, ref: link.ref });
    step('edge_click clicks a link', !clicked.isError, clicked.isError ? clicked.text : 'clicked ' + JSON.stringify(link.name));
    await wait(1500);
    const after = await call('edge_tabs_list');
    const tab = after.data.tabs.find((t) => t.tabId === tabId);
    step('page reacted to the click', Boolean(tab), tab ? 'url is now ' + tab.url : 'tab vanished');
  }

  console.log('\nLeaving the test tab open so you can look at it.');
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
  console.error('\nsmoketest crashed: ' + (err && err.stack));
  process.exit(1);
});
