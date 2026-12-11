'use strict';
// MCP tool surface. Each entry maps a tool name to a command the Edge
// extension's service worker knows how to run.

const tabId = {
  type: 'integer',
  description: 'Target tab id. Omit to use the active tab in the automation window.',
};

/** @type {Array<{name:string,description:string,command:string,timeout?:number,inputSchema:object}>} */
const TOOLS = [
  {
    name: 'edge_status',
    command: 'status',
    description:
      'Report bridge health: whether the Edge extension is connected, its version, whether automation is enabled, and which site origins it has been granted access to. Call this first when something is not working.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'edge_tabs_list',
    command: 'tabs.list',
    description: 'List open tabs in Edge (id, title, url, active, whether access has been granted for that origin).',
    inputSchema: {
      type: 'object',
      properties: {
        allWindows: { type: 'boolean', description: 'Include tabs from every window, not just the automation window. Default true.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'edge_tabs_create',
    command: 'tabs.create',
    description: 'Open a new tab in the Claude automation tab group and return its id.',
    timeout: 45000,
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to open. Defaults to about:blank.' },
        active: { type: 'boolean', description: 'Focus the new tab. Default true.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'edge_tabs_close',
    command: 'tabs.close',
    description: 'Close a tab by id.',
    inputSchema: {
      type: 'object',
      properties: { tabId: { ...tabId, description: 'Tab id to close.' } },
      required: ['tabId'],
      additionalProperties: false,
    },
  },
  {
    name: 'edge_navigate',
    command: 'navigate',
    description: 'Navigate a tab to a URL and wait for the page to load.',
    timeout: 60000,
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        url: { type: 'string', description: 'Absolute URL, e.g. https://example.com' },
        waitForLoad: { type: 'boolean', description: 'Wait for the load event before returning. Default true.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'edge_screenshot',
    command: 'screenshot',
    description:
      'Capture a PNG/JPEG screenshot of the visible area of a tab. Downscaled to keep the payload small. Use this to see layout; use edge_read_page to get clickable element refs.',
    timeout: 45000,
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        maxWidth: { type: 'integer', description: 'Downscale so width is at most this many pixels. Default 1280.' },
        format: { type: 'string', enum: ['png', 'jpeg'], description: 'Output format. Default jpeg.' },
        quality: { type: 'integer', description: 'JPEG quality 1-100. Default 80.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'edge_read_page',
    command: 'page.read',
    description:
      'Snapshot the interactive elements of a page: links, buttons, inputs, selects and landmark text, each with a stable ref like e12. Pass those refs to edge_click / edge_type. This is the primary way to understand a page.',
    timeout: 45000,
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        maxElements: { type: 'integer', description: 'Cap the number of elements returned. Default 200.' },
        viewportOnly: { type: 'boolean', description: 'Only include elements currently scrolled into view. Default false.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'edge_get_page_text',
    command: 'page.text',
    description: 'Extract the readable text of a page (or of one CSS selector) as plain text.',
    timeout: 45000,
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        selector: { type: 'string', description: 'Optional CSS selector to limit extraction.' },
        maxChars: { type: 'integer', description: 'Truncate output. Default 20000.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'edge_find',
    command: 'page.find',
    description: 'Find elements on the page whose visible text, label, placeholder or aria-label matches a string. Returns refs you can click or type into.',
    timeout: 30000,
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        text: { type: 'string', description: 'Text to look for (case-insensitive substring match).' },
        limit: { type: 'integer', description: 'Max matches. Default 20.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'edge_wait_for',
    command: 'page.waitFor',
    description: 'Wait until text appears on the page, or a CSS selector matches, or a fixed delay elapses.',
    timeout: 65000,
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        text: { type: 'string', description: 'Wait until this text is visible.' },
        selector: { type: 'string', description: 'Wait until this CSS selector matches an element.' },
        gone: { type: 'boolean', description: 'Invert: wait until the text/selector disappears. Default false.' },
        delayMs: { type: 'integer', description: 'Plain sleep in milliseconds (used when no text/selector is given). Max 30000.' },
        timeoutMs: { type: 'integer', description: 'Give up after this long. Default 15000, max 60000.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'edge_click',
    command: 'input.click',
    description: 'Click an element by ref (from edge_read_page / edge_find), by CSS selector, or at viewport coordinates. Sends a real (trusted) mouse click through the DevTools protocol, so sites that ignore scripted clicks and file-upload buttons work; falls back to synthetic events if the debugger is unavailable.',
    timeout: 45000,
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        ref: { type: 'string', description: 'Element ref such as e12.' },
        selector: { type: 'string', description: 'CSS selector, used when ref is not given.' },
        x: { type: 'number', description: 'Viewport x coordinate (CSS pixels).' },
        y: { type: 'number', description: 'Viewport y coordinate (CSS pixels).' },
        button: { type: 'string', enum: ['left', 'middle', 'right'], description: 'Default left.' },
        clickCount: { type: 'integer', description: '1 for a click, 2 for a double click. Default 1.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'edge_type',
    command: 'input.type',
    description: 'Focus a field and type text into it, firing real input/change events so frameworks notice.',
    timeout: 45000,
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        ref: { type: 'string', description: 'Element ref such as e7.' },
        selector: { type: 'string', description: 'CSS selector, used when ref is not given.' },
        text: { type: 'string', description: 'Text to enter.' },
        clear: { type: 'boolean', description: 'Clear the field first. Default true.' },
        pressEnter: { type: 'boolean', description: 'Press Enter afterwards. Default false.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'edge_press_key',
    command: 'input.key',
    description: 'Send a single real (trusted) key to the focused element, e.g. Enter, Tab, Escape, ArrowDown, a. With ctrl: a/c/v/x/z run select-all/copy/paste/cut/undo (ctrl+v pastes the OS clipboard, images included).',
    timeout: 30000,
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        key: { type: 'string', description: 'KeyboardEvent key value, e.g. "Enter", "Tab", "Escape", "ArrowDown".' },
        ctrl: { type: 'boolean' },
        shift: { type: 'boolean' },
        alt: { type: 'boolean' },
        meta: { type: 'boolean' },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'edge_upload_file',
    command: 'input.upload',
    description: 'Put local files into a file input (<input type=file>) without the OS file picker. If the site only creates the input after its upload button is pressed, click that button first.',
    timeout: 45000,
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        paths: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of the files.' },
        selector: { type: 'string', description: 'CSS selector of the file input. Default input[type=file].' },
      },
      required: ['paths'],
      additionalProperties: false,
    },
  },
  {
    name: 'edge_reload_extension',
    command: 'extension.reload',
    description: 'Reload the Claude in Edge extension after its files were changed on disk. It reconnects by itself a few seconds later.',
    timeout: 15000,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'edge_scroll',
    command: 'input.scroll',
    description: 'Scroll the page by an amount, to the top/bottom, or until an element is in view.',
    timeout: 30000,
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'], description: 'Default down.' },
        amount: { type: 'integer', description: 'Pixels to scroll. Default one viewport height.' },
        ref: { type: 'string', description: 'Scroll this element into view instead.' },
        selector: { type: 'string', description: 'Scroll the first match of this selector into view.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'edge_eval',
    command: 'eval',
    description:
      'Run a JavaScript expression in the page and return its JSON-serialisable result. Async is supported (the code is wrapped in an async function, so you can use await and return). Never use this to trigger alert/confirm/prompt: modal dialogs freeze the bridge.',
    timeout: 45000,
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        code: { type: 'string', description: 'JavaScript body. Use "return ..." to produce a value.' },
      },
      required: ['code'],
      additionalProperties: false,
    },
  },
  {
    name: 'edge_console',
    command: 'logs.console',
    description: 'Read console output captured from a tab since the extension started watching it. Filter with a regex to avoid noise.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        pattern: { type: 'string', description: 'Regex; only matching entries are returned.' },
        level: { type: 'string', enum: ['log', 'info', 'warn', 'error', 'debug'], description: 'Only this level.' },
        limit: { type: 'integer', description: 'Most recent N entries. Default 100.' },
        clear: { type: 'boolean', description: 'Drop the buffer after reading. Default false.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'edge_network',
    command: 'logs.network',
    description: 'Read fetch/XHR requests captured from a tab (method, url, status, duration).',
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        pattern: { type: 'string', description: 'Regex matched against the URL.' },
        onlyFailed: { type: 'boolean', description: 'Only requests that errored or returned status >= 400.' },
        limit: { type: 'integer', description: 'Most recent N entries. Default 100.' },
        clear: { type: 'boolean', description: 'Drop the buffer after reading. Default false.' },
      },
      additionalProperties: false,
    },
  },
];

module.exports = { TOOLS };
