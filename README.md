# taobao-electron-mcp

Standard Stdio [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for controlling **Taobao Desktop (Electron)** on Windows via Chromium DevTools Protocol (CDP), with **lazy on-demand auto-launch**.

## Features

- **True On-Demand Auto-Launch**: Starts instantly on stdio without launching Taobao Desktop. When the first browsing/interaction tool is called, it probes `http://127.0.0.1:19222/json/version`; if Taobao Desktop is not running, it spawns `淘宝桌面版.exe --remote-debugging-port=19222` detached and waits until CDP and storefront tabs are ready.
- **Smart Viewport Selection**: Automatically filters out internal Electron helper views (dialogs, notifications, compact top search widget) and targets the main storefront viewport (`首页`, search results, product detail pages).
- **Standard MCP Primitives**:
  - **13 Tools** with Zod schemas and MCP `ToolAnnotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`)
  - **2 Read-Only Resources**: `taobao://status`, `taobao://tabs`
  - **1 Prompt**: `taobao_product_research`
- **Safety & HITL Guardrails**:
  - Navigation restricted to trusted Taobao/Tmall/1688 domains.
  - Checkout/payment/order-submission clicks are blocked so purchasing remains strictly human-in-the-loop (HITL).
  - Structured detection for login/verification challenges (`verificationOrLoginRequired`).

## Requirements

- Windows 10/11 with **Taobao Desktop** (`淘宝桌面版`) installed
- Node.js 20+

## Install & Build

```bash
npm install
npm run build
```

## MCP Client Configuration

Add the following to your MCP client config (Antigravity, Claude Code, Claude Desktop, Cursor, Codex, etc.):

```json
{
  "mcpServers": {
    "taobao-electron": {
      "command": "node",
      "args": ["/path/to/taobao-electron-mcp/dist/index.js"],
      "env": {
        "TAOBAO_CDP_PORT": "19222",
        "TAOBAO_AUTO_RESTART": "1"
      }
    }
  }
}
```

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `TAOBAO_CDP_PORT` | `19222` | Localhost CDP port used to attach to Taobao Desktop (can also pass `--port=<port>`). |
| `TAOBAO_EXE_PATH` | Auto-discovered | Optional explicit path to `淘宝桌面版.exe` (auto-reads `%APPDATA%\taobao\install-location.txt` or `%LOCALAPPDATA%\Programs\taobao\`). |
| `TAOBAO_AUTO_RESTART` | `0` | Set to `1` (or pass `--auto-restart`) to automatically restart an existing non-CDP Taobao Desktop instance with CDP enabled when a tool is called. |
| `TAOBAO_LAUNCH_TIMEOUT_MS` | `25000` | Maximum milliseconds to wait for CDP readiness on cold launch. |

## Available Tools

| Tool | Read-Only | Description |
| --- | --- | --- |
| `taobao_status` | Yes | Check executable, PIDs, and CDP reachability without launching Taobao Desktop. |
| `taobao_launch` | No | Ensure Taobao Desktop is running with CDP (`restartIfNoCdp`, `timeoutMs`). |
| `taobao_list_tabs` | Yes | List open storefront tabs (optionally include internal Electron pages). |
| `taobao_select_tab` | No | Switch active tab by index or title/URL substring. |
| `taobao_search` | Yes | Search Taobao products (`keyword`, `sort`, `maxLength`). |
| `taobao_navigate` | No | Navigate active tab to a trusted Taobao/Tmall URL, or `back`/`forward`/`reload`. |
| `taobao_snapshot` | Yes | Capture paginated ARIA accessibility snapshot of the active tab. |
| `taobao_read_page` | Yes | Extract paginated visible text and links from the active tab. |
| `taobao_screenshot` | Yes | Capture a PNG screenshot of the active tab. |
| `taobao_click` | No | Click element by role/name, text, or CSS selector (with checkout HITL guardrail). |
| `taobao_type` | No | Fill or type text into inputs with optional Enter submit. |
| `taobao_press_key` | No | Send a keyboard key to the active tab. |
| `taobao_scroll` | Yes | Scroll active tab (`up`, `down`, `top`, `bottom`). |

## Security Note

While Taobao Desktop is running with `--remote-debugging-port`, local processes can connect to `127.0.0.1:<TAOBAO_CDP_PORT>`. Close and relaunch Taobao Desktop normally when you are not using MCP automation, and always complete login, CAPTCHA verification, SKU selection, and checkout manually.
