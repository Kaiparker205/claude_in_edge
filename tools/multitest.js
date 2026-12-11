#!/usr/bin/env node
'use strict';
// Several agents at once: spawns three MCP servers on the same port (as Claude
// Code + OpenCode + another would), attaches one fake extension, and checks
// that every agent can drive it, including after the primary exits.
//   node tools/multitest.js

const { spawn } = require('child_process');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

const { WsConnection } = require('../server/lib/ws-server');

const SERVER = path.join(__dirname, '..', 'server', 'mcp-server.js');
const PORT = 8898;
const TOKEN = fs.readFileSync(path.join(os.homedir(), '.claude-in-edge', 'token'), 'utf8').trim();

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) passed++;
  else failed++;
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (!ok && detail ? '\n        ' + detail : ''));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function agent(label) {
  const child = spawn(process.execPath, [SERVER, '--port', String(PORT)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const logs = [];
  child.stderr.on('data', (d) => logs.push(String(d)));
  const waiters = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    const w = waiters.get(msg.id);
    if (w) waiters.delete(msg.id), w(msg);
  });
  let id = 0;
  const send = (method, params) =>
    new Promise((resolve, reject) => {
      const mid = ++id;
      waiters.set(mid, resolve);
      setTimeout(() => reject(new Error(label + ' ' + method + ' timed out')), 45000);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mid, method, params }) + '\n');
    });
  const call = async (name, args) => (await send('tools/call', { name, arguments: args || {} })).result;
  return { child, logs, send, call, label };
}

/** Fake extension: auto-reconnects like the real one (but every 500ms). */
function fakeExtension() {
  const state = { conn: null, handledBy: [], stopped: false, attaches: 0 };
  const loop = async () => {
    while (!state.stopped) {
      if (!state.conn) {
        try {
          state.conn = await open();
        } catch {}
      }
      await sleep(500);
    }
  };
  const open = () =>
    new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      const socket = net.connect(PORT, '127.0.0.1', () =>
        socket.write(
          'GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            'Sec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\nOrigin: chrome-extension://fake\r\n\r\n'
        )
      );
      socket.once('error', reject);
      socket.once('data', (chunk) => {
        if (!/^HTTP\/1\.1 101/.test(chunk.toString('latin1'))) return socket.destroy(), reject(new Error('rejected'));
        const conn = new WsConnection(socket, null);
        conn.on('error', () => {});
        conn.on('close', () => {
          if (state.conn === conn) state.conn = null;
        });
        conn.on('message', (raw) => {
          const msg = JSON.parse(raw);
          if (msg.type === 'hello.ok') return state.attaches++;
          if (msg.id && msg.command) {
            state.handledBy.push(msg.command);
            conn.send(JSON.stringify({ id: msg.id, ok: true, result: { tabs: [{ id: 1, url: 'https://example.com' }] } }));
          }
        });
        conn.send(JSON.stringify({ type: 'hello', token: TOKEN, version: 'fake' }));
        resolve(conn);
      });
    });
  loop();
  return state;
}

async function main() {
  const a = agent('A');
  await sleep(600);
  const b = agent('B');
  const c = agent('C');
  for (const x of [a, b, c]) await x.send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: x.label } });

  const ext = fakeExtension();
  await sleep(1500);

  const sa = JSON.parse((await a.call('edge_status')).content[0].text);
  const sb = JSON.parse((await b.call('edge_status')).content[0].text);
  check('first agent is primary', sa.bridge.role === 'primary', JSON.stringify(sa.bridge));
  check('later agents are peers', sb.bridge.role === 'peer', JSON.stringify(sb.bridge));
  check('primary sees two peers', sa.bridge.peers === 2, 'peers=' + sa.bridge.peers);
  check('peer sees the extension through the primary', sb.extensionConnected === true);

  const results = await Promise.all([a, b, c].map((x) => x.call('edge_tabs_list')));
  check('all three agents drive the browser concurrently', results.every((r) => !r.isError && r.content[0].text.includes('example.com')));

  a.child.kill();
  const t0 = Date.now();
  const afterB = await b.call('edge_tabs_list');
  const afterC = await c.call('edge_tabs_list');
  check('calls still work after the primary exits', !afterB.isError && !afterC.isError, JSON.stringify([afterB, afterC]));
  console.log('        (failover took ' + (Date.now() - t0) + 'ms)');

  const s2 = await Promise.all([b, c].map(async (x) => JSON.parse((await x.call('edge_status')).content[0].text).bridge.role));
  check('exactly one survivor took over as primary', s2.filter((r) => r === 'primary').length === 1, s2.join(','));
  check('extension re-attached to the new primary', ext.attaches === 2, 'attaches=' + ext.attaches);

  ext.stopped = true;
  if (ext.conn) ext.conn.close();
  for (const x of [b, c]) x.child.kill();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('multitest crashed:', err);
  process.exit(1);
});
