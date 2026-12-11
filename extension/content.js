'use strict';
// Content script (ISOLATED world). Two jobs:
//   1. answer commands from the service worker (read the page, click, type, ...)
//   2. relay console/network events that injected.js captures in the MAIN world
// Injected twice in some situations, so everything is behind a load guard.

(() => {
  if (window.__claudeEdgeLoaded) return;
  window.__claudeEdgeLoaded = true;

  const INTERACTIVE = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    'summary',
    '[role="button"]',
    '[role="link"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="option"]',
    '[role="combobox"]',
    '[role="searchbox"]',
    '[role="textbox"]',
    '[contenteditable=""]',
    '[contenteditable="true"]',
    '[onclick]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  // Stable refs: the same element keeps its ref for the life of the page.
  const byRef = new Map();
  const byElement = new WeakMap();
  let refCounter = 0;

  function refFor(el) {
    let ref = byElement.get(el);
    if (!ref) {
      ref = 'e' + ++refCounter;
      byElement.set(el, ref);
      byRef.set(ref, el);
    }
    return ref;
  }

  function truncate(str, max) {
    const s = String(str == null ? '' : str).replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  function isVisible(el) {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    return true;
  }

  function inViewport(rect) {
    return rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
  }

  function labelText(el) {
    if (el.id) {
      const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lab && lab.innerText) return lab.innerText;
    }
    const wrapping = el.closest('label');
    if (wrapping && wrapping.innerText) return wrapping.innerText;
    return '';
  }

  function accessibleName(el) {
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria) return aria;

    const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map((n) => n.innerText || '');
      if (parts.join(' ').trim()) return parts.join(' ');
    }

    const tag = el.tagName.toLowerCase();
    if (tag === 'img') return el.alt || el.title || '';
    if (tag === 'input') {
      const type = (el.type || '').toLowerCase();
      if (type === 'submit' || type === 'button') return el.value || labelText(el) || el.title || '';
      return labelText(el) || el.placeholder || el.title || el.name || '';
    }
    if (tag === 'select' || tag === 'textarea') {
      return labelText(el) || el.placeholder || el.title || el.name || '';
    }
    return el.innerText || el.title || el.placeholder || '';
  }

  function roleOf(el) {
    const explicit = el.getAttribute && el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'summary') return 'disclosure';
    if (tag === 'input') {
      const type = (el.type || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
      if (type === 'search') return 'searchbox';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return tag;
  }

  function describe(el) {
    const rect = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const out = {
      ref: refFor(el),
      role: roleOf(el),
      tag,
      name: truncate(accessibleName(el), 140),
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
      },
      inViewport: inViewport(rect),
    };
    if (el.disabled) out.disabled = true;
    if (tag === 'a' && el.href) out.href = truncate(el.href, 200);
    if (tag === 'input' || tag === 'textarea') {
      if (el.type) out.type = el.type;
      if (el.value) out.value = truncate(el.value, 80);
      if (el.required) out.required = true;
      if (el.type === 'checkbox' || el.type === 'radio') out.checked = Boolean(el.checked);
    }
    if (tag === 'select') {
      out.value = el.value;
      out.options = [...el.options].slice(0, 30).map((o) => truncate(o.text, 60));
    }
    return out;
  }

  function snapshot(params) {
    const max = params.maxElements || 200;
    const viewportOnly = Boolean(params.viewportOnly);
    const elements = [];
    let skipped = 0;

    for (const el of document.querySelectorAll(INTERACTIVE)) {
      if (!isVisible(el)) continue;
      const item = describe(el);
      if (viewportOnly && !item.inViewport) continue;
      if (elements.length >= max) {
        skipped++;
        continue;
      }
      elements.push(item);
    }

    const headings = [...document.querySelectorAll('h1,h2,h3')]
      .filter(isVisible)
      .slice(0, 25)
      .map((h) => ({ level: Number(h.tagName[1]), text: truncate(h.innerText, 120) }));

    return {
      title: document.title,
      headings,
      elements,
      truncated: skipped > 0 ? skipped + ' more elements not shown' : undefined,
      scroll: {
        y: Math.round(scrollY),
        maxY: Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight)),
        viewport: { w: innerWidth, h: innerHeight },
      },
    };
  }

  function pageText(params) {
    const max = params.maxChars || 20000;
    let root = document.body;
    if (params.selector) {
      root = document.querySelector(params.selector);
      if (!root) throw new Error('No element matches selector: ' + params.selector);
    } else {
      root = document.querySelector('main, article, [role="main"]') || document.body;
    }
    const raw = (root.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
    return {
      title: document.title,
      chars: raw.length,
      truncated: raw.length > max,
      text: raw.slice(0, max),
    };
  }

  function find(params) {
    const needle = String(params.text || '').toLowerCase();
    if (!needle) throw new Error('text is required.');
    const limit = params.limit || 20;
    const matches = [];

    const candidates = new Set([
      ...document.querySelectorAll(INTERACTIVE),
      ...document.querySelectorAll('h1,h2,h3,h4,label,td,th,li,p,span,div'),
    ]);

    for (const el of candidates) {
      if (matches.length >= limit) break;
      if (!isVisible(el)) continue;
      const haystack = [
        accessibleName(el),
        el.getAttribute && el.getAttribute('placeholder'),
        el.getAttribute && el.getAttribute('title'),
        el.value,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(needle)) continue;
      // Prefer the innermost match: skip an element whose child already matched.
      if (matches.some((m) => byRef.get(m.ref) && el.contains(byRef.get(m.ref)))) continue;
      matches.push(describe(el));
    }

    return { query: params.text, count: matches.length, matches };
  }

  function centreOf(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  function resolveElement(params) {
    if (params.ref) {
      const el = byRef.get(params.ref);
      if (!el) throw new Error('Unknown ref ' + params.ref + '. Call edge_read_page again for fresh refs.');
      if (!el.isConnected) throw new Error('Ref ' + params.ref + ' is no longer in the document. Re-read the page.');
      return el;
    }
    if (params.selector) {
      const el = document.querySelector(params.selector);
      if (!el) throw new Error('No element matches selector: ' + params.selector);
      return el;
    }
    if (typeof params.x === 'number' && typeof params.y === 'number') {
      const el = document.elementFromPoint(params.x, params.y);
      if (!el) throw new Error('No element at (' + params.x + ', ' + params.y + ').');
      return el;
    }
    throw new Error('Provide ref, selector, or x and y.');
  }

  const BUTTONS = { left: 0, middle: 1, right: 2 };

  function click(params) {
    const el = resolveElement(params);
    el.scrollIntoView({ block: 'center', inline: 'center' });

    const point =
      typeof params.x === 'number' && typeof params.y === 'number' && !params.ref && !params.selector
        ? { x: params.x, y: params.y }
        : centreOf(el);

    const button = BUTTONS[params.button || 'left'] ?? 0;
    const count = Math.max(1, Math.min(3, params.clickCount || 1));

    if (el.focus) {
      try {
        el.focus({ preventScroll: true });
      } catch {}
    }

    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: point.x,
      clientY: point.y,
      button,
      buttons: button === 0 ? 1 : button === 1 ? 4 : 2,
    };

    for (let i = 1; i <= count; i++) {
      el.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerId: 1, isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mousedown', base));
      el.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerId: 1, isPrimary: true, buttons: 0 }));
      el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
      el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0, detail: i }));
    }
    if (count === 2) el.dispatchEvent(new MouseEvent('dblclick', { ...base, buttons: 0, detail: 2 }));
    if (button === 2) el.dispatchEvent(new MouseEvent('contextmenu', { ...base, buttons: 0 }));

    return {
      clicked: describe(el),
      at: { x: Math.round(point.x), y: Math.round(point.y) },
      clickCount: count,
    };
  }

  // Finds the target, scrolls it into view and focuses it, without firing any events.
  // The background then sends a REAL (trusted) click through chrome.debugger, which
  // sites that ignore synthetic events (Google Flow, file pickers) accept.
  function locate(params) {
    const el = resolveElement(params);
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const point =
      typeof params.x === 'number' && typeof params.y === 'number' && !params.ref && !params.selector
        ? { x: params.x, y: params.y }
        : centreOf(el);
    return { target: describe(el), point: { x: Math.round(point.x), y: Math.round(point.y) } };
  }

  function setNativeValue(el, value) {
    const proto =
      el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
  }

  function typeText(params) {
    const el = params.ref || params.selector ? resolveElement(params) : document.activeElement;
    if (!el) throw new Error('No element to type into; pass ref or selector.');
    el.scrollIntoView({ block: 'center' });
    try {
      el.focus({ preventScroll: true });
    } catch {}

    const text = String(params.text);
    const clear = params.clear !== false;
    const editable = el.isContentEditable;

    if (editable) {
      if (clear) el.textContent = '';
      const ok = document.execCommand && document.execCommand('insertText', false, text);
      if (!ok) el.textContent = (el.textContent || '') + text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text }));
    } else {
      if (!('value' in el)) throw new Error('Element ' + el.tagName.toLowerCase() + ' is not a text field.');
      setNativeValue(el, clear ? text : (el.value || '') + text);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    if (params.pressEnter) {
      pressKey({ key: 'Enter' }, el);
      if (el.form && typeof el.form.requestSubmit === 'function') {
        // Some forms only submit on a real Enter; requestSubmit runs validation.
        try {
          el.form.requestSubmit();
        } catch {}
      }
    }

    return {
      typedInto: describe(el),
      value: 'value' in el ? truncate(el.value, 120) : truncate(el.textContent, 120),
      pressedEnter: Boolean(params.pressEnter),
    };
  }

  function pressKey(params, targetOverride) {
    const key = params.key;
    if (!key) throw new Error('key is required.');
    const target = targetOverride || (params.ref || params.selector ? resolveElement(params) : document.activeElement) || document.body;

    const init = {
      key,
      code: key.length === 1 ? 'Key' + key.toUpperCase() : key,
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey: Boolean(params.ctrl),
      shiftKey: Boolean(params.shift),
      altKey: Boolean(params.alt),
      metaKey: Boolean(params.meta),
    };

    target.dispatchEvent(new KeyboardEvent('keydown', init));
    if (key.length === 1) target.dispatchEvent(new KeyboardEvent('keypress', init));
    target.dispatchEvent(new KeyboardEvent('keyup', init));

    return { key, target: target.tagName ? target.tagName.toLowerCase() : 'document' };
  }

  function scroll(params) {
    if (params.ref || params.selector) {
      const el = resolveElement(params);
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      return { scrolledTo: describe(el), y: Math.round(scrollY) };
    }
    const dir = params.direction || 'down';
    const amount = params.amount || Math.round(innerHeight * 0.9);
    if (dir === 'top') scrollTo({ top: 0, behavior: 'instant' });
    else if (dir === 'bottom') scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
    else scrollBy({ top: dir === 'up' ? -amount : amount, behavior: 'instant' });

    return {
      direction: dir,
      y: Math.round(scrollY),
      maxY: Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight)),
    };
  }

  async function waitFor(params) {
    const timeout = Math.min(60000, params.timeoutMs || 15000);
    const started = Date.now();

    if (!params.text && !params.selector) {
      const delay = Math.min(30000, params.delayMs || 1000);
      await new Promise((r) => setTimeout(r, delay));
      return { waited: delay, reason: 'delay' };
    }

    const needle = params.text ? String(params.text).toLowerCase() : null;
    const present = () => {
      if (params.selector) {
        const el = document.querySelector(params.selector);
        return Boolean(el && isVisible(el));
      }
      return (document.body.innerText || '').toLowerCase().includes(needle);
    };
    const wanted = params.gone ? false : true;

    for (;;) {
      if (present() === wanted) {
        return {
          found: true,
          waitedMs: Date.now() - started,
          condition: (params.selector || params.text) + (params.gone ? ' gone' : ' present'),
        };
      }
      if (Date.now() - started > timeout) {
        throw new Error(
          'Timed out after ' + timeout + 'ms waiting for ' + (params.selector || JSON.stringify(params.text)) +
            (params.gone ? ' to disappear.' : ' to appear.')
        );
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  const actions = {
    read: snapshot,
    text: pageText,
    find,
    waitFor,
    click,
    locate,
    type: typeText,
    key: pressKey,
    scroll,
  };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.__claudeEdge) return;
    if (msg.__claudeEdge === 'ping') {
      sendResponse({ pong: true, url: location.href });
      return;
    }
    const action = actions[msg.__claudeEdge];
    if (!action) return;

    (async () => {
      try {
        sendResponse({ result: await action(msg.params || {}) });
      } catch (err) {
        sendResponse({ error: String((err && err.message) || err) });
      }
    })();
    return true; // async response
  });

  // Relay MAIN-world capture events to the service worker's ring buffers.
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.__claudeEdgeCapture !== true) return;
    try {
      chrome.runtime.sendMessage({ __claudeEdge: 'log', kind: data.kind, entry: data.entry }).catch(() => {});
    } catch {
      // Extension context can be torn down mid-page; dropping a log line is fine.
    }
  });
})();
