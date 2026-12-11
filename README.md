# Claude in Edge

A from-scratch browser-automation bridge for **Microsoft Edge**, exposed to Claude Code as an
MCP server. Same shape as the official Chrome extension, built independently.

```
Claude Code  ──stdio (MCP/JSON-RPC)──►  server/mcp-server.js  ──ws://127.0.0.1:8777──►  Edge MV3 extension
                                         (WebSocket bridge)                              background SW → content script → page
```

**No dependencies.** No `npm install`. The WebSocket server, the MCP protocol layer and the PNG
icon encoder are all hand-rolled against the Node standard library. Node 18+ is the only
requirement.

---

## Install

### 1. Load the extension

1. Open `edge://extensions/`
2. Turn on **Developer mode** (left sidebar)
3. **Load unpacked** → select the `extension/` folder in this project
4. Pin **Claude in Edge** to the toolbar

### 2. Get the pairing token

```sh
node server/mcp-server.js --print-token
```

The token is generated once and stored at `%USERPROFILE%\.claude-in-edge\token`.

### 3. Pair the extension

Open the extension popup and:

- paste the token
- leave the port at `8777`
- press **Save & connect**
- flip **Allow automation** on

The dot in the popup header turns green and the toolbar icon shows an `on` badge once the bridge
is up. (The bridge only exists while the MCP server is running — Claude Code starts it for you, so
before step 4 expect "not connected".)

### 4. Register with Claude Code

```sh
claude mcp add edge -- node C:\Users\jose\Desktop\claude-in-edge\server\mcp-server.js
```

Or add it to `.mcp.json` in a project:

```json
{
  "mcpServers": {
    "edge": {
      "command": "node",
      "args": ["C:\\Users\\jose\\Desktop\\claude-in-edge\\server\\mcp-server.js"]
    }
  }
}
```

Restart Claude Code, then ask it to call `edge_status`.

### 4b. Register with OpenCode (or any other MCP client)

In `~/.config/opencode/opencode.jsonc`:

```jsonc
"mcp": {
  "edge": {
    "type": "local",
    "command": ["node", "C:\Users\jose\Desktop\claude-in-edge\server\mcp-server.js"],
    "enabled": true
  }
}
```

**Several agents at once.** Claude Code, OpenCode and anything else can all run the server
simultaneously on the same port — no extra config. The first process to start binds 8777 and
becomes the *primary* (it owns the extension socket); every later one attaches to it as a *peer*
and relays its commands through it. If the primary exits, a peer takes over the port within about a
second and the extension re-attaches on its next retry (up to ~25s; calls wait for it meanwhile).
Read-only calls interrupted by a takeover are retried automatically; clicks, typing and navigation
are not, since they may already have happened. `edge_status` shows each agent's `role`.

### 5. Grant the sites you want driven

Automation is **per-origin and opt-in**. Open the tab you want Claude to work with, open the
popup, press **Allow this site**. The tab reloads so console/network capture can hook in from the
first line of page script.

**Screenshots are the one exception.** `chrome.tabs.captureVisibleTab` refuses per-origin grants
and demands the literal `<all_urls>` pattern — not even the wildcard `*://*/*` satisfies it, since
`<all_urls>` additionally covers `file:` and `ftp:`. If you want `edge_screenshot`, press **Allow
all sites** as well. Every other tool runs happily on narrow per-site grants, and the popup tells
you which state you are in.

---

## Tools

| Tool | What it does |
| --- | --- |
| `edge_status` | Bridge health, extension version, granted origins. Works even when nothing is attached. |
| `edge_tabs_list` | Open tabs with ids, URLs and whether access is granted. |
| `edge_tabs_create` | Open a tab in the orange **Claude** tab group. |
| `edge_tabs_close` | Close a tab. |
| `edge_navigate` | Go to a URL and wait for load. |
| `edge_screenshot` | Downscaled JPEG/PNG of the visible viewport, returned as an MCP image block. |
| `edge_read_page` | Snapshot of interactive elements with stable refs (`e12`), roles, names and rects. |
| `edge_get_page_text` | Readable text of the page or one selector. |
| `edge_find` | Locate elements by visible text / label / placeholder. |
| `edge_wait_for` | Wait for text or a selector to appear or disappear. |
| `edge_click` | Click by ref, selector or coordinates (full pointer + mouse event sequence). |
| `edge_type` | Type into a field using the native value setter so React and friends notice. |
| `edge_press_key` | Send a key with modifiers. |
| `edge_scroll` | Scroll by amount, to top/bottom, or an element into view. |
| `edge_eval` | Run JS in the page's MAIN world and return a JSON result. |
| `edge_console` | Captured console output, filterable by regex and level. |
| `edge_network` | Captured fetch/XHR with method, status and duration. |

**Typical loop:** `edge_tabs_create` → `edge_read_page` → `edge_click {ref}` → `edge_read_page`.
Refs are stable for the lifetime of the page, so re-read after any navigation.

---

## Security model

Four independent gates, all of which must be open before a single page is touched:

1. **Automation toggle** — off by default. While off, only `edge_status` answers.
2. **Pairing token** — 24 random bytes. Any web page can open a `ws://127.0.0.1` socket
   (WebSocket ignores CORS), so an unauthenticated local bridge would be remotely drivable by any
   site you visit. The token stops that.
3. **Origin allowlist on the handshake** — only `chrome-extension://` origins get past the
   upgrade.
4. **Per-site host permissions** — requested from the popup with a real user gesture, revocable
   individually, and `edge://`-style pages are refused outright. Screenshots are the sole feature
   that cannot honour this and needs blanket `<all_urls>` access; it is a separate, explicit
   button, never granted as a side effect.

The bridge binds to `127.0.0.1` only. Nothing is sent anywhere off the machine.

---

## Verified on

Edge 154 (Chromium 154) on Windows 10, 2026-09-28. Every tool exercised against live pages:
tab creation and grouping, navigation, element snapshot, text extraction, find, scroll, in-page
eval, screenshot, console and network capture, and a click that really followed a link.
`tools/retest.js` and `tools/smoketest.js` reproduce that run.

## Known limits

- **Screenshots need blanket access.** See the note in step 5 — `captureVisibleTab` accepts
  nothing narrower than `<all_urls>`. The alternative, if you would rather not grant that, is
  `chrome.debugger` + `Page.captureScreenshot`: no host permissions at all and full-page capture
  beyond the viewport, at the price of a permanent "being debugged" infobar.
- **`edge_eval` and page CSP.** It runs `new Function` in the page's own world, so a site with a
  strict `Content-Security-Policy` will refuse it. The error says so when that happens. For a
  CSP-proof version, swap the implementation for the `chrome.debugger` API + `Runtime.evaluate`
  (costs a "being debugged" banner and the `debugger` permission).
- **Modal dialogs freeze the bridge.** `alert` / `confirm` / `prompt` block the extension's message
  loop until dismissed by hand. Don't drive buttons that raise them.
- **Log capture starts at page load.** Granting access mid-session won't retroactively capture
  earlier output, which is why the popup reloads the tab on grant.
- **Single frame.** Commands target the top-level document; iframes are not addressed.
- **One browser at a time.** The newest extension connection wins; an older one is dropped.
  (Many *agents* can share that browser — see 4b.)
- **Agents share tabs.** Every agent drives the same browser and the same orange tab group, so two
  agents working at once can step on each other. Pass explicit `tabId`s when running in parallel.
- **Unpacked extension.** Edge may re-prompt about developer-mode extensions after updates.

---

## Development

```sh
node tools/selftest.js    # 23 checks, no browser needed: protocol, auth, origin gating, teardown
node tools/smoketest.js   # full run against the real extension; pairs, then drives a page
node tools/multitest.js  # 3 agents on one port + a fake extension, incl. primary failover
node tools/retest.js      # screenshot + console/network capture, with traffic it generates itself
node tools/probe.js       # one-shot: dump live edge_status and diagnose a stale build
node tools/make-icons.js  # regenerate extension/icons/*.png
node server/mcp-server.js --port 9000
```

The self-test spawns the real server and attaches a fake extension over the real WebSocket path,
so everything but the browser itself is exercised. The other three need Edge.

**After editing anything under `extension/`, reload the card at `edge://extensions/`.** A stale
service worker is the single most confusing failure mode here — it keeps working, just with old
code, so fixes appear to do nothing. `tools/probe.js` detects exactly that.



### Layout

```
server/mcp-server.js     MCP stdio server + bridge orchestration
server/lib/ws-server.js  RFC 6455 server (handshake, framing, fragmentation, ping/pong)
server/lib/tools.js      Tool schemas and their extension command names
extension/background.js  Service worker: socket, command dispatch, tabs, screenshots, log buffers
extension/content.js     ISOLATED world: element refs, snapshot, click/type/scroll, waits
extension/injected.js    MAIN world: console + fetch + XHR capture, installed at document_start
extension/popup.*        Pairing, the automation toggle, per-site grants
tools/                   Icon generator and self-test
```

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `edge_status` says not connected | Is Claude Code running? The server only lives while it does. Check the port in the popup matches. |
| Popup says "Bridge rejected the token" | Re-copy from `%USERPROFILE%\.claude-in-edge\token`. |
| "Access has not been granted for ..." | Popup → **Allow this site** on that tab. |
| "Automation is switched off" | Popup → **Allow automation**. |
| Console/network come back empty | Reload the tab after granting access. |
| Popup shows "service worker asleep" | Click it again; MV3 workers idle out and wake on demand. |
| An agent's tools say "port is taken by something that is not a Claude in Edge bridge" | Another program owns 8777. Free it, or use `--port` in every agent **and** the popup. |
| Browser keeps dropping when a second agent starts | An old (pre-peer) bridge is still running. Restart every agent once. |
#   c l a u d e _ i n _ e d g e  
 