#!/usr/bin/env node
'use strict';
// Runs a list of browser steps against the live extension, without needing
// Claude Code to have the MCP tools loaded.
//
//   node tools/drive.js steps.json
//
// steps.json is an array of { tool, args } objects. Inside args, the string
// "$tab" is replaced by the tab id of the most recent create/navigate, so
// steps can chain without hardcoding ids.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const SERVER = path.join(__dirname, '..', 'server', 'mcp-server.js');
const SHOT_DIR = path.join(__dirname, 'shots');
const WAIT_MS = Number(process.env.DRIVE_WAIT_MS || 120000);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function substitute(value, tabId) {
  if (value === '$tab') return tabId;
  if (Array.isArray(value)) return value.map((v) => substitute(v, tabId));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = substitute(v, tabId);
    return out;
  }
  return value;
}

/** Keep printed output readable: trim the long arrays the page tools return. */
function summarise(tool, data, text) {
  if (!data) return text.slice(0, 600);
  if (tool === 'edge_read_page') {
    const lines = (data.elements || [])
      .slice(0, 40)
      .map((e) => '    ' + e.ref.padEnd(5) + e.role.padEnd(10) + JSON.stringify(e.name || '').slice(0, 70));
    return (
      'title=' + JSON.stringify(data.title) +
      '\n    ' + (data.elements || []).length + ' elements' +
      (data.truncated ? ' (' + data.truncated + ')' : '') +
      '\n' + lines.join('\n')
    );
  }
  if (tool === 'edge_get_page_text') return data.chars + ' chars\n    ' + (data.text || '').slice(0, 800).replace(/\n/g, '\n    ');
  if (tool === 'edge_find') return data.count + ' matches\n' + (data.matches || []).slice(0, 15).map((m) => '    ' + m.ref.padEnd(5) + m.role.padEnd(10) + JSON.stringify(m.name || '').slice(0, 70)).join('\n');
  if (tool === 'edge_tabs_list') return (data.tabs || []).map((t) => '    ' + String(t.tabId).padEnd(11) + (t.active ? '* ' : '  ') + (t.url || '').slice(0, 70)).join('\n');
  if (tool === 'edge_console' || tool === 'edge_network') {
    return data.returned + '/' + data.total + ' entries\n' + (data.entries || []).slice(-15).map((e) => '    ' + (e.level || e.method) + ' ' + (e.text || e.url + ' -> ' + e.status)).join('\n');
  }
  return JSON.stringify(data).slice(0, 700);
}

async function main() {
  const stepsFile = process.argv[2];
  if (!stepsFile) {
    console.error('usage: node tools/drive.js steps.json');
    process.exit(2);
  }
  const steps = JSON.parse(fs.readFileSync(stepsFile, 'utf8'));

  const child = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.on('data', () => {});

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
  const send = (method, params) => {
    const messageId = ++id;
    const p = new Promise((resolve, reject) => {
      waiters.set(messageId, resolve);
      setTimeout(() => reject(new Error(method + ' timed out')), 120000);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: messageId, method, params }) + '\n');
    return p;
  };

  const call = async (name, args) => {
    const res = await send('tools/call', { name, arguments: args || {} });
    const block = res.result.content.find((b) => b.type === 'text');
    let data = null;
    try {
      data = JSON.parse(block.text);
    } catch {}
    return { isError: Boolean(res.result.isError), text: block.text, data, content: res.result.content };
  };

  await wait(500);
  await send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'drive', version: '0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  // Wait for the browser to attach.
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const status = (await call('edge_status')).data;
    if (status.extensionConnected && status.browser && status.browser.automationEnabled) break;
    if (Date.now() > deadline) {
      console.log('Extension did not attach. Open the popup and check "Allow automation".');
      child.kill();
      process.exit(1);
    }
    await wait(1500);
  }

  fs.mkdirSync(SHOT_DIR, { recursive: true });
  let tabId = null;
  let shotIndex = 0;
  let failed = 0;

  for (let i = 0; i < steps.length; i++) {
    const { tool, args } = steps[i];
    const resolved = substitute(args || {}, tabId);
    const label = String(i + 1).padStart(2, '0') + '. ' + tool;

    const res = await call(tool, resolved);
    if (res.isError) {
      failed++;
      console.log(label + '  FAILED\n    ' + res.text.split('\n').join('\n    '));
      continue;
    }
    if (res.data && typeof res.data.tabId === 'number') tabId = res.data.tabId;

    const image = res.content.find((b) => b.type === 'image');
    if (image) {
      const file = path.join(SHOT_DIR, String(++shotIndex).padStart(2, '0') + '-' + (res.data.title || 'shot').replace(/[^a-z0-9]+/gi, '-').slice(0, 40).toLowerCase() + '.jpg');
      fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
      console.log(label + '  saved ' + file);
      continue;
    }

    console.log(label + '  ' + summarise(tool, res.data, res.text));
  }

  child.stdin.end();
  await wait(200);
  child.kill();
  console.log('\n' + (failed ? failed + ' step(s) failed' : 'all steps ok'));
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('drive crashed: ' + (err && err.stack));
  process.exit(1);
});
