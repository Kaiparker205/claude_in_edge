'use strict';
// Runs in the page's own MAIN world at document_start. Wraps console, fetch and
// XMLHttpRequest so the extension can report them later, then posts each event
// to the isolated content script via window.postMessage.
//
// Rule for this file: never change observable page behaviour. Every original is
// still called, every hook is wrapped in try/catch, and failures are swallowed.

(() => {
  if (window.__claudeEdgeCaptureInstalled) return;
  window.__claudeEdgeCaptureInstalled = true;

  const MAX_ARG = 2000;
  const MAX_URL = 500;

  function emit(kind, entry) {
    try {
      window.postMessage({ __claudeEdgeCapture: true, kind, entry }, window.location.origin || '*');
    } catch {}
  }

  function stringify(value) {
    try {
      if (value === null) return 'null';
      const type = typeof value;
      if (type === 'undefined') return 'undefined';
      if (type === 'string') return value;
      if (type === 'number' || type === 'boolean' || type === 'bigint') return String(value);
      if (type === 'symbol' || type === 'function') return String(value);
      if (value instanceof Error) return value.name + ': ' + value.message;
      if (value instanceof Element) return '<' + value.tagName.toLowerCase() + '>';
      const seen = new WeakSet();
      return JSON.stringify(value, (_key, val) => {
        if (val && typeof val === 'object') {
          if (seen.has(val)) return '[Circular]';
          seen.add(val);
        }
        return val;
      });
    } catch {
      return '[unserialisable]';
    }
  }

  function clip(str, max) {
    const s = String(str == null ? '' : str);
    return s.length > max ? s.slice(0, max) + '…' : s;
  }

  // ------------------------------------------------------------- console ----

  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level];
    if (typeof original !== 'function') continue;
    console[level] = function (...args) {
      try {
        emit('console', {
          level,
          text: clip(args.map(stringify).join(' '), MAX_ARG),
          ts: new Date().toISOString(),
        });
      } catch {}
      return original.apply(console, args);
    };
  }

  window.addEventListener('error', (event) => {
    emit('console', {
      level: 'error',
      text: clip(
        'Uncaught ' + (event.message || 'error') +
          (event.filename ? ' at ' + event.filename + ':' + event.lineno + ':' + event.colno : ''),
        MAX_ARG
      ),
      ts: new Date().toISOString(),
      uncaught: true,
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    emit('console', {
      level: 'error',
      text: clip('Unhandled promise rejection: ' + stringify(event.reason), MAX_ARG),
      ts: new Date().toISOString(),
      uncaught: true,
    });
  });

  // ------------------------------------------------------------- network ----

  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function (input, init) {
      const started = Date.now();
      let method = 'GET';
      let url = '';
      try {
        if (typeof input === 'string') url = input;
        else if (input instanceof Request) {
          url = input.url;
          method = input.method || 'GET';
        } else if (input && input.toString) url = input.toString();
        if (init && init.method) method = init.method;
      } catch {}

      const record = (status, failed, error) =>
        emit('network', {
          kind: 'fetch',
          method: String(method).toUpperCase(),
          url: clip(url, MAX_URL),
          status: status || 0,
          failed: Boolean(failed),
          error: error ? clip(error, 200) : undefined,
          durationMs: Date.now() - started,
          ts: new Date(started).toISOString(),
        });

      let result;
      try {
        result = originalFetch.apply(this, arguments);
      } catch (err) {
        record(0, true, String(err && err.message));
        throw err;
      }

      try {
        return result.then(
          (response) => {
            record(response && response.status, !(response && response.ok));
            return response;
          },
          (err) => {
            record(0, true, String(err && err.message));
            throw err;
          }
        );
      } catch {
        return result;
      }
    };
  }

  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const open = XHR.prototype.open;
    const send = XHR.prototype.send;

    XHR.prototype.open = function (method, url) {
      try {
        this.__claudeEdge = { method: String(method || 'GET').toUpperCase(), url: String(url || '') };
      } catch {}
      return open.apply(this, arguments);
    };

    XHR.prototype.send = function () {
      try {
        const meta = this.__claudeEdge;
        if (meta) {
          meta.started = Date.now();
          const finish = (failed) =>
            emit('network', {
              kind: 'xhr',
              method: meta.method,
              url: clip(meta.url, MAX_URL),
              status: this.status || 0,
              failed: Boolean(failed) || (this.status >= 400),
              durationMs: Date.now() - meta.started,
              ts: new Date(meta.started).toISOString(),
            });
          this.addEventListener('load', () => finish(false));
          this.addEventListener('error', () => finish(true));
          this.addEventListener('abort', () => finish(true));
          this.addEventListener('timeout', () => finish(true));
        }
      } catch {}
      return send.apply(this, arguments);
    };
  }
})();
