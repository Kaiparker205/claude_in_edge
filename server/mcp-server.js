#!/usr/bin/env node
'use strict';
// claude-in-edge: MCP server (stdio) that relays tool calls to a Microsoft Edge
// extension over a localhost WebSocket.
//
//   Claude Code  <--stdio JSON-RPC-->  this process  <--ws://127.0.0.1-->  Edge MV3 extension
//
// stdout carries JSON-RPC only. Everything human-readable goes to stderr.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

const { createWsServer } = require('./lib/ws-server');
const { TOOLS } = require('./lib/tools');

const VERSION = '0.1.0';
const SERVER_NAME = 'claude-in-edge';
const DEFAULT_PORT = 8777;
const DEFAULT_TIMEOUT = 30000;

// ---------------------------------------------------------------- config ----

function parseArgs(argv) {
  const out = { port: undefined, printToken: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') out.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) out.port = Number(a.slice(7));
    else if (a === '--print-token') out.printToken = true;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv);

if (args.help) {
  process.stderr.write(
    'Usage: node server/mcp-server.js [--port N] [--print-token]\n' +
      '  Speaks MCP over stdio; bridges to the Claude in Edge extension over ws://127.0.0.1:<port>.\n' +
      '  Port also readable from CLAUDE_EDGE_PORT (default ' + DEFAULT_PORT + ').\n'
  );
  process.exit(0);
}

const PORT = Number(args.port || process.env.CLAUDE_EDGE_PORT || DEFAULT_PORT);
const CONFIG_DIR = path.join(os.homedir(), '.claude-in-edge');
const TOKEN_FILE = path.join(CONFIG_DIR, 'token');

function log(...parts) {
  process.stderr.write('[' + SERVER_NAME + '] ' + parts.join(' ') + '\n');
}

function loadOrCreateToken() {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    if (fs.existsSync(TOKEN_FILE)) {
      const existing = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
      if (existing) return existing;
    }
    const token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 });
    return token;
  } catch (err) {
    // Fall back to an in-memory token; the popup can still be given it by hand.
    log('warning: could not persist token (' + err.message + ')');
    return crypto.randomBytes(24).toString('hex');
  }
}

const TOKEN = loadOrCreateToken();

if (args.printToken) {
  process.stdout.write(TOKEN + '\n');
  process.exit(0);
}

// ------------------------------------------------------------- ws bridge ----
//
// Several agents (Claude Code, OpenCode, ...) can each spawn this server at the
// same time, but the extension only talks to one port. So the first process to
// bind the port becomes the PRIMARY and owns the extension socket; every later
// process becomes a PEER that connects to the primary over the same port and
// relays its commands through it. If the primary exits, peers race to re-bind
// the port and one of them takes over; the extension reconnects on its own.
//
//   agent A ─stdio─► server (primary) ◄─ws─ extension
//   agent B ─stdio─► server (peer) ──ws──┘

/** 'starting' | 'primary' | 'peer' */
let mode = 'starting';
/** Until when a primary that took over from a dead one waits for the extension. */
let graceUntil = 0;
let tookOver = false;
let wss = null;

/** The single live extension connection (primary only), or null. */
let ext = null;
let extInfo = null;
/** Peer connections attached to us while we are primary. */
const peers = new Set();
/** id -> {resolve, reject, timer, tool}  (commands we sent to the extension) */
const pending = new Map();
let nextId = 1;

/** Our link to the primary while we are a peer. */
let upstream = null;
/** id -> {resolve, reject, timer, tool}  (commands we relayed to the primary) */
const upstreamPending = new Map();
let retryMs = 300;

// After taking over from a primary that exited, how long to wait for the
// extension to re-attach before failing a call. It retries on a ~24s alarm.
const EXT_GRACE_MS = 30000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function failAll(map, message, failover) {
  for (const [id, entry] of map) {
    clearTimeout(entry.timer);
    const err = new Error(message.replace('%tool', entry.tool));
    err.failover = Boolean(failover);
    entry.reject(err);
    map.delete(id);
  }
}

function scheduleElection() {
  const delay = retryMs + Math.floor(Math.random() * 400);
  retryMs = Math.min(retryMs * 2, 5000);
  setTimeout(startPrimary, delay);
}

// ---- primary ----

function startPrimary() {
  mode = 'starting';
  const server = createWsServer({
    port: PORT,
    log,
    // Browser extensions, plus local non-browser clients (sibling bridge
    // processes send no Origin). Web pages always send an http(s) Origin, so
    // they stay locked out; the token is the real gate either way.
    allowOrigin: (origin) =>
      origin === '' ||
      origin.startsWith('chrome-extension://') ||
      origin.startsWith('extension://') ||
      origin.startsWith('moz-extension://'),
  });

  server.on('listening', (addr) => {
    wss = server;
    mode = 'primary';
    graceUntil = tookOver ? Date.now() + EXT_GRACE_MS : 0;
    tookOver = false;
    retryMs = 300;
    log('bridge listening on ws://' + addr.address + ':' + addr.port + ' (primary)');
    log('pairing token stored at ' + TOKEN_FILE);
  });

  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      startPeer();
    } else {
      log('bridge error: ' + (err && err.message));
      if (mode !== 'primary') scheduleElection();
    }
  });

  server.on('connection', onConnection);
}

function onConnection(conn) {
  let role = null;

  const authTimer = setTimeout(() => {
    if (!role) conn.close(4001, 'auth timeout');
  }, 10000);

  conn.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return conn.close(1003, 'not json');
    }

    if (!role) {
      if (msg.type !== 'hello' || msg.token !== TOKEN) {
        log('rejected connection: bad or missing token');
        conn.send(JSON.stringify({ type: 'hello.error', error: 'bad token' }));
        return conn.close(4003, 'bad token');
      }
      clearTimeout(authTimer);

      if (msg.role === 'peer') {
        role = 'peer';
        peers.add(conn);
        conn.send(JSON.stringify({ type: 'hello.ok', role: 'primary', server: SERVER_NAME, version: VERSION }));
        log('peer bridge attached (' + (msg.client || 'unknown') + '), ' + peers.size + ' peer(s)');
        return;
      }

      role = 'extension';
      if (ext && ext !== conn) {
        log('replacing previous extension connection');
        ext.close(1000, 'superseded');
      }
      ext = conn;
      extInfo = {
        version: msg.version || 'unknown',
        userAgent: msg.userAgent || '',
        extensionId: msg.extensionId || '',
        connectedAt: new Date().toISOString(),
      };
      conn.send(JSON.stringify({ type: 'hello.ok', server: SERVER_NAME, version: VERSION }));
      log('extension connected (v' + extInfo.version + ')');
      return;
    }

    if (msg.type === 'pong' || msg.type === 'ping') return;

    if (role === 'peer') {
      if (msg.type !== 'call' || !msg.id) return;
      const answer = (ok, payload) =>
        conn.send(JSON.stringify(ok ? { type: 'result', id: msg.id, ok, result: payload } : { type: 'result', id: msg.id, ok, error: payload }));
      if (msg.command === '__bridge_info') return answer(true, localInfo());
      callExtension(msg.command, msg.params, msg.timeoutMs || DEFAULT_TIMEOUT, msg.tool || msg.command).then(
        (result) => answer(true, result),
        (err) => answer(false, err.message || String(err))
      );
      return;
    }

    // Extension: command reply.
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || 'extension reported an unknown failure'));
      return;
    }

    if (msg.type === 'log') log('extension: ' + msg.message);
  });

  conn.on('close', () => {
    clearTimeout(authTimer);
    if (role === 'peer') {
      peers.delete(conn);
      log('peer bridge detached, ' + peers.size + ' peer(s)');
    } else if (ext === conn) {
      ext = null;
      extInfo = null;
      log('extension disconnected');
      failAll(pending, 'the Edge extension disconnected while %tool was running');
    }
  });

  conn.on('error', (err) => log('connection error: ' + (err && err.message)));
}

function localInfo() {
  return { role: 'primary', extensionConnected: Boolean(ext), extension: extInfo, peers: peers.size };
}

async function callExtension(command, params, timeoutMs, toolName) {
  // Right after a takeover the extension has not re-attached yet; give it a
  // moment instead of failing straight away.
  const deadline = Math.min(graceUntil, Date.now() + timeoutMs);
  while (!ext && Date.now() < deadline) await sleep(250);

  return new Promise((resolve, reject) => {
    if (!ext) {
      reject(
        new Error(
          'The Claude in Edge extension is not connected.\n' +
            'Check that: (1) Edge is running with the extension loaded, ' +
            '(2) the popup shows "Connected", (3) the popup port is ' + PORT + ', ' +
            'and (4) the popup token matches the one in ' + TOKEN_FILE + '.'
        )
      );
      return;
    }
    const id = 'r' + nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(toolName + ' timed out after ' + timeoutMs + 'ms'));
    }, timeoutMs);

    pending.set(id, { resolve, reject, timer, tool: toolName });
    const ok = ext.send(JSON.stringify({ id, command, params: params || {} }));
    if (!ok) {
      clearTimeout(timer);
      pending.delete(id);
      reject(new Error('failed to write to the extension socket'));
    }
  });
}

// ---- peer ----

function startPeer() {
  let socket;
  try {
    socket = new WebSocket('ws://127.0.0.1:' + PORT + '/');
  } catch (err) {
    log('cannot open peer socket: ' + err.message);
    return scheduleElection();
  }

  socket.onopen = () => {
    socket.send(JSON.stringify({ type: 'hello', role: 'peer', token: TOKEN, client: 'pid ' + process.pid }));
  };

  socket.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === 'hello.ok') {
      upstream = socket;
      mode = 'peer';
      retryMs = 300;
      log('port ' + PORT + ' is owned by another bridge; attached to it as a peer');
      return;
    }
    if (msg.type === 'hello.error') {
      log('primary bridge rejected our token: ' + msg.error);
      return;
    }
    if (msg.type === 'result' && upstreamPending.has(msg.id)) {
      const entry = upstreamPending.get(msg.id);
      upstreamPending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || 'the primary bridge reported an unknown failure'));
    }
  };

  socket.onerror = () => {};

  socket.onclose = () => {
    const wasPeer = upstream === socket;
    if (wasPeer) {
      upstream = null;
      tookOver = true;
      log('primary bridge went away; trying to take over port ' + PORT);
      failAll(
        upstreamPending,
        'the primary bridge exited while %tool was running. If it changes the page, check whether it took effect before retrying.',
        true
      );
    }
    mode = 'starting';
    scheduleElection();
  };
}

function callUpstream(command, params, timeoutMs, toolName) {
  return new Promise((resolve, reject) => {
    const id = 'p' + nextId++;
    // Allow for the primary's own extension grace period on top of the tool timeout.
    const timer = setTimeout(() => {
      upstreamPending.delete(id);
      reject(new Error(toolName + ' timed out after ' + timeoutMs + 'ms'));
    }, timeoutMs + 2000);
    upstreamPending.set(id, { resolve, reject, timer, tool: toolName });
    try {
      upstream.send(JSON.stringify({ type: 'call', id, command, params: params || {}, timeoutMs, tool: toolName }));
    } catch (err) {
      clearTimeout(timer);
      upstreamPending.delete(id);
      reject(new Error('failed to reach the primary bridge: ' + err.message));
    }
  });
}

// ---- routing ----

// Commands with no side effects. If the primary dies mid-call these are simply
// re-sent through whoever takes over; anything else (clicks, typing, nav) might
// already have happened, so the agent is told to check and retry itself.
const READ_ONLY = new Set([
  '__bridge_info', 'status', 'tabs.list', 'screenshot', 'page.read', 'page.text',
  'page.find', 'page.waitFor', 'logs.console', 'logs.network',
]);

/** Send a command to the extension, directly or via the primary. */
async function route(command, params, timeoutMs, toolName, retried) {
  try {
    return await routeOnce(command, params, timeoutMs, toolName);
  } catch (err) {
    if (!retried && err.failover && READ_ONLY.has(command)) {
      return route(command, params, timeoutMs, toolName, true);
    }
    throw err;
  }
}

async function routeOnce(command, params, timeoutMs, toolName) {
  // Mid-election (primary just exited): wait briefly for a role to settle.
  const settle = Date.now() + 8000;
  while (mode === 'starting' && Date.now() < settle) await sleep(100);

  if (mode === 'primary') {
    if (command === '__bridge_info') return localInfo();
    return callExtension(command, params, timeoutMs, toolName);
  }
  if (mode === 'peer' && upstream) {
    return callUpstream(command, params, timeoutMs, toolName);
  }
  throw new Error(
    'The browser bridge is not available: port ' + PORT + ' is taken by something that is not a Claude in Edge bridge, ' +
      'or the bridge is restarting. Retry in a few seconds.'
  );
}

startPrimary();

// ------------------------------------------------------------ mcp plumbing --

const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

function write(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) {
  if (id === undefined || id === null) return;
  write({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  if (id === undefined || id === null) return;
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

function textBlock(text) {
  return { type: 'text', text };
}

/** Turn an extension result into MCP content blocks. */
function renderResult(result) {
  if (result && result.screenshot && result.screenshot.data) {
    const { data, mimeType, ...rest } = result.screenshot;
    const blocks = [];
    const meta = { ...result, screenshot: { ...rest, bytes: Math.round((data.length * 3) / 4) } };
    blocks.push(textBlock(JSON.stringify(meta, null, 2)));
    blocks.push({ type: 'image', data, mimeType: mimeType || 'image/jpeg' });
    return blocks;
  }
  if (typeof result === 'string') return [textBlock(result)];
  return [textBlock(JSON.stringify(result === undefined ? { ok: true } : result, null, 2))];
}

async function handleToolCall(id, params) {
  const name = params && params.name;
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) {
    reply(id, { content: [textBlock('Unknown tool: ' + name)], isError: true });
    return;
  }

  // edge_status answers even with no extension attached; that is the point of it.
  if (tool.command === 'status') {
    let info;
    try {
      info = await route('__bridge_info', {}, 5000, name);
    } catch (err) {
      info = { extensionConnected: false, error: err.message };
    }
    let live = null;
    if (info.extensionConnected) {
      try {
        live = await route('status', {}, 10000, name);
      } catch (err) {
        live = { error: err.message };
      }
    }
    reply(id, {
      content: renderResult({
        bridge: { name: SERVER_NAME, version: VERSION, port: PORT, tokenFile: TOKEN_FILE, role: mode, peers: info.peers, error: info.error },
        extensionConnected: Boolean(info.extensionConnected),
        extension: info.extension || null,
        browser: live,
        hint: info.extensionConnected
          ? undefined
          : 'Load the extension in Edge (edge://extensions -> Developer mode -> Load unpacked -> the extension/ folder), open its popup, paste the token from ' +
            TOKEN_FILE +
            ', set port ' + PORT + ', then press Connect.',
      }),
    });
    return;
  }

  try {
    const result = await route(
      tool.command,
      params.arguments || {},
      tool.timeout || DEFAULT_TIMEOUT,
      name
    );
    reply(id, { content: renderResult(result) });
  } catch (err) {
    reply(id, { content: [textBlock(err.message || String(err))], isError: true });
  }
}

function handleMessage(msg) {
  const { id, method, params } = msg;

  switch (method) {
    case 'initialize':
      reply(id, {
        protocolVersion: (params && params.protocolVersion) || '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: VERSION },
        instructions:
          'Drives a Microsoft Edge browser through a locally installed extension. ' +
          'Start with edge_status to confirm the browser is attached, then edge_tabs_create / edge_navigate, ' +
          'then edge_read_page to get element refs before clicking or typing. ' +
          'Pages must be granted access from the extension popup first. ' +
          'Never trigger alert/confirm/prompt dialogs: they block the bridge until dismissed by hand.',
      });
      return;

    case 'notifications/initialized':
    case 'initialized':
      return; // notification, no response

    case 'ping':
      reply(id, {});
      return;

    case 'tools/list':
      reply(id, {
        tools: TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });
      return;

    case 'tools/call':
      handleToolCall(id, params);
      return;

    case 'resources/list':
      reply(id, { resources: [] });
      return;

    case 'prompts/list':
      reply(id, { prompts: [] });
      return;

    default:
      if (id !== undefined && id !== null) {
        replyError(id, -32601, 'Method not found: ' + method);
      }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    log('ignoring unparsable stdin line: ' + err.message);
    return;
  }
  try {
    if (Array.isArray(msg)) msg.forEach(handleMessage);
    else handleMessage(msg);
  } catch (err) {
    log('handler error: ' + (err && err.stack));
    replyError(msg && msg.id, -32603, 'Internal error: ' + (err && err.message));
  }
});

rl.on('close', () => {
  log('stdin closed, shutting down');
  process.exit(0);
});

// Keep the extension and peer sockets warm; also lets us notice a dead peer.
setInterval(() => {
  if (ext) ext.ping();
  for (const p of peers) p.ping();
}, 20000).unref();

process.on('uncaughtException', (err) => log('uncaught: ' + (err && err.stack)));
process.on('unhandledRejection', (err) => log('unhandled rejection: ' + (err && (err.stack || err))));
