#!/usr/bin/env node
'use strict';
// One-shot diagnostic: bring up the bridge, wait for the extension, dump the
// raw edge_status payload, exit. Answers "which build of the extension is
// actually loaded, and what has it been granted?"
//   node tools/probe.js

const { spawn } = require('child_process');
const path = require('path');
const readline = require('readline');

const SERVER = path.join(__dirname, '..', 'server', 'mcp-server.js');
const WAIT_MS = Number(process.env.PROBE_WAIT_MS || 120000);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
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
    const p = new Promise((resolve) => waiters.set(messageId, resolve));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: messageId, method, params }) + '\n');
    return p;
  };

  await wait(500);
  await send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'probe', version: '0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  console.log('Waiting for the extension (open the popup if nothing happens)...');
  const deadline = Date.now() + WAIT_MS;
  let status;
  for (;;) {
    const res = await send('tools/call', { name: 'edge_status', arguments: {} });
    status = JSON.parse(res.result.content[0].text);
    if (status.extensionConnected) break;
    if (Date.now() > deadline) {
      console.log('\nExtension never connected within ' + Math.round(WAIT_MS / 1000) + 's.');
      child.kill();
      process.exit(1);
    }
    process.stdout.write('.');
    await wait(2000);
  }

  console.log('\n\n=== raw edge_status ===');
  console.log(JSON.stringify(status, null, 2));

  const browser = status.browser || {};
  console.log('\n=== diagnosis ===');
  const hasField = Object.prototype.hasOwnProperty.call(browser, 'screenshotsEnabled');
  console.log('build has screenshotsEnabled field : ' + (hasField ? 'YES (current build)' : 'NO  (stale build - reload the extension)'));
  console.log('screenshots enabled               : ' + (browser.screenshotsEnabled === true ? 'YES' : 'no'));
  console.log('granted origins                   : ' + JSON.stringify(browser.grantedOrigins));
  console.log('automation enabled                : ' + (browser.automationEnabled ? 'YES' : 'no'));

  if (!hasField) {
    console.log('\n-> The running service worker predates the fix. Reload the extension card at edge://extensions.');
  } else if (browser.screenshotsEnabled !== true) {
    console.log('\n-> Current build is loaded, but <all_urls> is still not granted.');
    console.log('   Press "Allow all sites" in the popup and accept the Edge prompt.');
  } else {
    console.log('\n-> Everything is in place; screenshots should work.');
  }

  child.stdin.end();
  await wait(200);
  child.kill();
  process.exit(0);
}

main().catch((err) => {
  console.error('probe crashed: ' + (err && err.stack));
  process.exit(1);
});
