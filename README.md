# Adventure Land Launcher (PoC)

Minimal, zero-dependency Node.js launcher for Adventure Land demonstrating headless execution and semi-headless window takeover over the Chrome DevTools Protocol (`--remote-debugging-pipe`).

## Requirements
- Node.js (v18+)
- Any Chromium-based browser (Edge, Chrome, Brave, or Chromium) on Windows, macOS, or Linux (GPU usage stats are Windows-only; CPU and RAM work on all platforms)

## Quick Start

1. Start the local server:
   ```bash
   node server.js
   ```

2. Open the URL printed in the terminal (default `http://127.0.0.1:3456`; automatically picks the next free port if busy, or pass `--port <num>`).

3. Click **Login**, sign in to Adventure Land, then close the browser window. The indicator turns green and your account's characters populate the dropdown once login is detected. Takeover windows automatically inherit the session cookies via CDP, so you only log in once.

4. Pick a character (or type a name) and click **Launch Headless**, then use **Take Over**, **Minimize (Semi-Headless)**, **Show Window**, and **Return to Headless**. Closing a taken-over window with the X button minimizes it to semi-headless instead of stopping the character.

## Switching Browsers

By default, the launcher searches for Edge, Chrome, Brave, then Chromium. Override it with `--browser` or `BROWSER`:

```bash
node server.js --browser chrome
node server.js --browser brave
node server.js --browser "C:\Path\To\browser.exe"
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

## License

Free to use, modify, and share however you want.
