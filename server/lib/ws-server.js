'use strict';
// Minimal RFC 6455 WebSocket server. Server-side only, text frames, no extensions.
// Hand-rolled so this project has zero npm dependencies.

const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 96 * 1024 * 1024; // screenshots arrive base64-encoded, so be generous

const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

class WsConnection extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.closed = false;
    this._buf = Buffer.alloc(0);
    this._frags = [];
    this._fragOp = 0;
    this._fragLen = 0;

    socket.on('data', (chunk) => {
      this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
      try {
        this._drain();
      } catch (err) {
        this.close(1002, String(err && err.message));
      }
    });
    socket.on('close', () => this._dead());
    socket.on('error', (err) => {
      if (!this.closed) this.emit('error', err);
      this._dead();
    });
  }

  _dead() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  _drain() {
    for (;;) {
      const frame = this._readFrame();
      if (!frame) return;
      this._handleFrame(frame);
    }
  }

  _readFrame() {
    const b = this._buf;
    if (b.length < 2) return null;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;

    if (len === 126) {
      if (b.length < off + 2) return null;
      len = b.readUInt16BE(off);
      off += 2;
    } else if (len === 127) {
      if (b.length < off + 8) return null;
      const hi = b.readUInt32BE(off);
      const lo = b.readUInt32BE(off + 4);
      len = hi * 4294967296 + lo;
      off += 8;
    }
    if (len > MAX_MESSAGE) throw new Error('frame too large: ' + len);

    let mask = null;
    if (masked) {
      if (b.length < off + 4) return null;
      mask = b.subarray(off, off + 4);
      off += 4;
    }
    if (b.length < off + len) return null;

    const payload = Buffer.from(b.subarray(off, off + len));
    if (masked) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    this._buf = b.subarray(off + len);
    return { fin, opcode, payload };
  }

  _handleFrame({ fin, opcode, payload }) {
    switch (opcode) {
      case OP.PING:
        this._send(OP.PONG, payload);
        return;
      case OP.PONG:
        this.emit('pong');
        return;
      case OP.CLOSE:
        this.close(1000);
        return;
      case OP.TEXT:
      case OP.BINARY:
        if (fin) return this._deliver(opcode, payload);
        this._fragOp = opcode;
        this._frags = [payload];
        this._fragLen = payload.length;
        return;
      case OP.CONT: {
        if (!this._fragOp) throw new Error('continuation frame without a start frame');
        this._frags.push(payload);
        this._fragLen += payload.length;
        if (this._fragLen > MAX_MESSAGE) throw new Error('message too large');
        if (!fin) return;
        const full = Buffer.concat(this._frags);
        const op = this._fragOp;
        this._frags = [];
        this._fragOp = 0;
        this._fragLen = 0;
        return this._deliver(op, full);
      }
      default:
        throw new Error('bad opcode ' + opcode);
    }
  }

  _deliver(opcode, payload) {
    if (opcode === OP.TEXT) this.emit('message', payload.toString('utf8'));
    else this.emit('binary', payload);
  }

  _send(opcode, payload) {
    if (this.closed || this.socket.destroyed) return false;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeUInt32BE(Math.floor(len / 4294967296), 2);
      header.writeUInt32BE(len % 4294967296, 6);
    }
    header[0] = 0x80 | opcode; // FIN + opcode; server frames are never masked
    try {
      this.socket.write(Buffer.concat([header, payload]));
      return true;
    } catch {
      return false;
    }
  }

  send(text) {
    return this._send(OP.TEXT, Buffer.from(String(text), 'utf8'));
  }

  ping() {
    return this._send(OP.PING, Buffer.alloc(0));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    this._send(OP.CLOSE, body);
    this.closed = true;
    try {
      this.socket.end();
    } catch {}
    this.emit('close');
  }
}

/**
 * Create a localhost-only WebSocket server.
 * @param {{port:number, host?:string, log?:Function, allowOrigin?:(origin:string)=>boolean}} opts
 * @returns {EventEmitter} emits 'connection' (WsConnection), 'listening', 'error'
 */
function createWsServer(opts) {
  const host = opts.host || '127.0.0.1';
  const log = opts.log || (() => {});
  const emitter = new EventEmitter();

  const server = http.createServer((req, res) => {
    // Tiny health endpoint, handy for "is the bridge up?" checks.
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name: 'claude-in-edge' }));
      return;
    }
    res.writeHead(426, { 'content-type': 'text/plain' });
    res.end('This endpoint speaks WebSocket only.\n');
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const version = req.headers['sec-websocket-version'];
    const origin = req.headers.origin || '';

    const reject = (status, msg) => {
      log('rejected upgrade (origin=' + (origin || 'none') + '): ' + msg);
      socket.write('HTTP/1.1 ' + status + '\r\nConnection: close\r\n\r\n');
      socket.destroy();
    };

    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      return reject('400 Bad Request', 'not a websocket upgrade');
    }
    if (!key || version !== '13') return reject('400 Bad Request', 'bad handshake');

    // Any web page can open a ws:// socket to localhost (WebSocket ignores CORS),
    // so turn away non-extension origins here. The token check in the server is
    // the real gate; this only stops obvious drive-by connections.
    if (opts.allowOrigin && !opts.allowOrigin(origin)) {
      return reject('403 Forbidden', 'origin not allowed');
    }

    const accept = crypto
      .createHash('sha1')
      .update(key + GUID)
      .digest('base64');

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );
    socket.setNoDelay(true);
    emitter.emit('connection', new WsConnection(socket, req));
  });

  server.on('error', (err) => emitter.emit('error', err));
  server.listen(opts.port, host, () => emitter.emit('listening', server.address()));

  emitter.close = () => server.close();
  return emitter;
}

module.exports = { createWsServer, WsConnection };
