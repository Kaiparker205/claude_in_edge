#!/usr/bin/env node
'use strict';
// End-to-end check of everything except the browser itself: spawns the MCP
// server, speaks MCP over stdio, and attaches a fake "extension" over the
// WebSocket bridge to answer commands.
//   node tools/selftest.js

const { spawn, execFileSync } = require('child_process');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

const { WsConnection } = require('../server/lib/ws-server');

const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server', 'mcp-server.js');
const PORT = 8899;

let passed = 0;
let failed = 0;

function check(name, condition, detail) {
  if (condition) {
    passed++;
    console.log('  PASS  ' + name);
  } else {
    failed++;
    console.log('  FAIL  ' + name + (detail ? '\n        ' + detail : ''));
  }
}

/** Minimal WebSocket client: handshake by hand, then reuse the frame codec. */
function connectWs(port, origin) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        'GET / HTTP/1.1\r\n' +
          'Host: 127.0.0.1:' + port + '\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Key: ' + key + '\r\n' +
          'Sec-WebSocket-Version: 13\r\n' +
          'Origin: ' + origin + '\r\n\r\n'
      );
    });

    socket.once('error', reject);
    socket.once('data', (chunk) => {
      const header = chunk.toString('latin1');
      if (!/^HTTP\/1\.1 101/.test(header)) {
        socket.destroy();
        return reject(new Error('handshake rejected: ' + header.split('\r\n')[0]));
      }
      const conn = new WsConnection(socket, null);
      const bodyStart = header.indexOf('\r\n\r\n') + 4;
      if (chunk.length > bodyStart) conn._buf = chunk.subarray(bodyStart);
      resolve(conn);
    });
  });
}

function rpcClient(child) {
  const waiters = new Map();
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      console.log('  !! non-JSON on stdout: ' + line);
      failed++;
      return;
    }
    const waiter = waiters.get(msg.id);
    if (waiter) {
      waiters.delete(msg.id);
      waiter(msg);
    }
  });

  let id = 0;
  return {
    send(method, params) {
      const messageId = ++id;
      const promise = new Promise((resolve, reject) => {
        waiters.set(messageId, resolve);
        setTimeout(() => reject(new Error(method + ' timed out')), 15000);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: messageId, method, params }) + '\n');
      return promise;
    },
    notify(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const token = execFileSync(process.execPath, [SERVER, '--print-token'], { encoding: 'utf8' }).trim();
  check('token is generated and persisted', /^[0-9a-f]{48}$/.test(token), 'got: ' + token);

  const child = spawn(process.execPath, [SERVER, '--port', String(PORT)], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stderr = [];
  child.stderr.on('data', (d) => stderr.push(d.toString()));

  const rpc = rpcClient(child);
  await wait(500);

  // ---------------------------------------------------------- MCP basics ----
  const init = await rpc.send('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'selftest', version: '0' },
  });
  check('initialize returns serverInfo', init.result && init.result.serverInfo.name === 'claude-in-edge');
  check('initialize advertises tools capability', Boolean(init.result.capabilities.tools));
  rpc.notify('notifications/initialized');

  const list = await rpc.send('tools/list');
  const tools = (list.result && list.result.tools) || [];
  check('tools/list returns the full surface', tools.length === 17, 'got ' + tools.length);
  check(
    'every tool has a name, description and object schema',
    tools.every((t) => t.name && t.description && t.inputSchema && t.inputSchema.type === 'object')
  );

  const ping = await rpc.send('ping');
  check('ping responds', Boolean(ping.result));

  // ------------------------------------------- status without a browser ----
  const offline = await rpc.send('tools/call', { name: 'edge_status', arguments: {} });
  const offlineText = offline.result.content[0].text;
  check('edge_status works with no extension attached', offlineText.includes('"extensionConnected": false'));
  check('edge_status explains how to attach', offlineText.includes('Load unpacked'));

  const denied = await rpc.send('tools/call', { name: 'edge_tabs_list', arguments: {} });
  check('other tools fail cleanly when detached', denied.result.isError === true);
  check(
    'detached error names the likely causes',
    denied.result.content[0].text.includes('not connected'),
    denied.result.content[0].text
  );

  const bogus = await rpc.send('tools/call', { name: 'edge_nope', arguments: {} });
  check('unknown tool is rejected', bogus.result.isError === true);

  // ------------------------------------------------------ origin gating ----
  let webOriginRejected = false;
  try {
    await connectWs(PORT, 'https://evil.example.com');
  } catch (err) {
    webOriginRejected = /403/.test(err.message);
  }
  check('a web page origin cannot open the bridge', webOriginRejected);

  // ------------------------------------------------------- bad token ----
  const badConn = await connectWs(PORT, 'chrome-extension://fakeextensionid');
  const badReply = await new Promise((resolve) => {
    badConn.once('message', resolve);
    badConn.send(JSON.stringify({ type: 'hello', token: 'wrong-token', version: '0.1.0' }));
  });
  check('wrong token is refused', JSON.parse(badReply).type === 'hello.error');

  // --------------------------------------------------- happy path ----
  const conn = await connectWs(PORT, 'chrome-extension://fakeextensionid');
  const commandsSeen = [];

  const helloAck = await new Promise((resolve) => {
    conn.once('message', resolve);
    conn.send(
      JSON.stringify({
        type: 'hello',
        token,
        version: '0.1.0',
        extensionId: 'fakeextensionid',
        userAgent: 'Edg/131.0.0.0',
      })
    );
  });
  check('correct token is accepted', JSON.parse(helloAck).type === 'hello.ok');

  // Fake extension: answer whatever the server asks.
  conn.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (!msg.command) return;
    commandsSeen.push(msg.command);

    if (msg.command === 'status') {
      return conn.send(
        JSON.stringify({ id: msg.id, ok: true, result: { automationEnabled: true, grantedOrigins: ['https://example.com/*'] } })
      );
    }
    if (msg.command === 'tabs.list') {
      return conn.send(
        JSON.stringify({
          id: msg.id,
          ok: true,
          result: { tabs: [{ tabId: 7, title: 'Example', url: 'https://example.com/', accessGranted: true }] },
        })
      );
    }
    if (msg.command === 'screenshot') {
      // 1x1 transparent PNG.
      return conn.send(
        JSON.stringify({
          id: msg.id,
          ok: true,
          result: {
            tabId: 7,
            screenshot: {
              data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
              mimeType: 'image/png',
              width: 1,
              height: 1,
            },
          },
        })
      );
    }
    if (msg.command === 'navigate') {
      return conn.send(JSON.stringify({ id: msg.id, ok: false, error: 'Access has not been granted for https://x.test/*' }));
    }
    conn.send(JSON.stringify({ id: msg.id, ok: false, error: 'unhandled in selftest' }));
  });

  await wait(300);

  const attached = await rpc.send('tools/call', { name: 'edge_status', arguments: {} });
  check('edge_status reports the attached extension', attached.result.content[0].text.includes('"extensionConnected": true'));

  const tabs = await rpc.send('tools/call', { name: 'edge_tabs_list', arguments: {} });
  check('edge_tabs_list round-trips through the bridge', tabs.result.content[0].text.includes('"tabId": 7'));

  const shot = await rpc.send('tools/call', { name: 'edge_screenshot', arguments: {} });
  const blocks = shot.result.content;
  check('screenshot returns an image content block', blocks.some((b) => b.type === 'image' && b.mimeType === 'image/png'));
  check('screenshot also returns metadata text', blocks[0].type === 'text' && blocks[0].text.includes('"tabId": 7'));

  const navFail = await rpc.send('tools/call', { name: 'edge_navigate', arguments: { url: 'https://x.test/' } });
  check('extension-side errors surface as isError', navFail.result.isError === true);
  check('extension-side error text is preserved', navFail.result.content[0].text.includes('Access has not been granted'));

  check('commands actually reached the extension', commandsSeen.includes('tabs.list') && commandsSeen.includes('screenshot'));

  // ------------------------------------------------ disconnect handling ----
  conn.close(1000, 'bye');
  await wait(400);
  const afterDrop = await rpc.send('tools/call', { name: 'edge_tabs_list', arguments: {} });
  check('tools fail cleanly after the extension drops', afterDrop.result.isError === true);

  // ---------------------------------------------------------- shutdown ----
  child.stdin.end();
  await wait(300);
  child.kill();

  const log = stderr.join('');
  check('server logs stay on stderr', log.includes('bridge listening'));

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) {
    console.log('\n--- server stderr ---\n' + log);
  }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('selftest crashed: ' + (err && err.stack));
  process.exit(1);
});
