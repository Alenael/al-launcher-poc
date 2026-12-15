# Adventure Land Launcher (PoC)

Minimal, zero-dependency Node.js launcher for Adventure Land demonstrating headless execution and semi-headless window takeover over the Chrome DevTools Protocol (`--remote-debugging-pipe`).

## Requirements
- Node.js (v18+)
- A Chromium-based browser: Edge, Chrome, Brave, or Chromium on Windows, macOS, or Linux (Firefox and Safari are not supported because the launcher relies on Chromium's DevTools Protocol and flags; GPU stats are Windows-only while CPU and RAM work on all platforms)

## Quick Start

1. Start the local server:
   ```bash
   node server.js
   ```

2. Open the URL printed in the terminal (default `http://127.0.0.1:3456`; automatically picks the next free port if busy, or pass `--port <num>`).

3. Click **Login**, sign in to Adventure Land, then close the browser window. The indicator turns green and your account's characters populate the dropdown once login is detected. Takeover windows automatically inherit the session cookies via CDP, so you only log in once.

4. Pick a character (or type a name) and click **Launch Headless**, then use **Take Over**, **Minimize (Semi-Headless)**, **Show Window**, and **Return to Headless**. Closing a taken-over window with the X button minimizes it to semi-headless instead of stopping the character.

## Switching Browsers

By default, the launcher checks for Edge, Chrome, Brave, then Chromium in that order. Pick one explicitly with `--browser` or `BROWSER`:

```bash
node server.js --browser chrome
node server.js --browser brave
```

You can also place overrides in `config.local.json`:
```json
{
  "port": 3456,
  "browser": "chrome",
  "region": "US",
  "server": "I",
  "code_slot": ""
}
```

## How It Works

- **Zero-dependency stack (`server.js`, `public/index.html`):** Uses only built-in Node.js modules (`http`, `https`, `fs`, `child_process`) and a single vanilla HTML/JS dashboard bound to `127.0.0.1`.
- **Direct CDP over pipes (`cdp.js`):** Spawns Chromium with `--remote-debugging-pipe` and talks Chrome DevTools Protocol JSON-RPC over private stdio pipes (fds 3 & 4) instead of opening a local debug port or pulling in a WebSocket/Puppeteer dependency.
- **Full Headless mode (`headless.js`):** Runs characters in an isolated `data/headless_profile` instance launched with `--headless=new --disable-gpu` and `?no_graphics=1&no_html=1` for minimal CPU/GPU/RAM usage.
- **Takeover & Semi-Headless mode (`takeover.js`):** Copies session cookies over CDP into `data/takeover_profile` and opens a chromeless `--app` window with graphics enabled. When minimized (or when you click X, intercepted via `beforeunload`), an injected `requestAnimationFrame` timer keeps the game loop ticking while canvas rendering is paused.
- **Login & Resource Stats (`login.js`, `stats.js`):** Opens a normal window on the headless profile to log in once, detects `user_id` over CDP, caches your character list in `data/login_state.json`, and samples per-profile CPU/RAM (plus GPU on Windows).

## License

Free to use, modify, and share however you want.
