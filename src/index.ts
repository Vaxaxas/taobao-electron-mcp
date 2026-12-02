#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { TaobaoBrowserManager } from "./cdp.js";
import { probeCdpTargets, isStorefrontUrl } from "./launcher.js";

const manager = new TaobaoBrowserManager();

const server = new McpServer(
  {
    name: "taobao-electron-mcp",
    version: "1.0.0",
  },
  {
    instructions:
      "Controls the local Taobao Desktop (Electron) application via standard Chromium DevTools Protocol (CDP). " +
      "Taobao Desktop is launched lazily on demand when the first browsing tool is invoked. " +
      "Keep login, verification/captcha, SKU selection, and checkout/payment strictly human-in-the-loop (manual).",
  },
);

function jsonResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: message }, null, 2),
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

server.registerTool(
  "taobao_status",
  {
    title: "Check Taobao Desktop Status",
    description:
      "Inspect whether Taobao Desktop is installed, running, and reachable on the configured CDP port. Does NOT auto-launch the app.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async () => {
    try {
      const status = await manager.launcher.getStatus();
      return jsonResult(status);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "taobao_launch",
  {
    title: "Launch or Attach Taobao Desktop",
    description:
      "Ensure Taobao Desktop is running with CDP enabled on the configured port. Launches it automatically if not running; set restartIfNoCdp=true to restart an existing non-CDP instance.",
    inputSchema: {
      restartIfNoCdp: z
        .boolean()
        .optional()
        .describe(
          "If Taobao Desktop is already running without --remote-debugging-port, restart it with CDP enabled (default: false unless TAOBAO_AUTO_RESTART=1).",
        ),
      timeoutMs: z
        .number()
        .int()
        .min(5000)
        .max(60000)
        .optional()
        .describe("Maximum time in milliseconds to wait for CDP readiness."),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ restartIfNoCdp, timeoutMs }) => {
    try {
      const launched = await manager.ensureLaunched({
        restartIfNoCdp,
        timeoutMs,
      });
      const tabs = await manager.listTabs(false);
      return jsonResult({
        ...launched,
        storefrontTabs: tabs,
      });
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "taobao_list_tabs",
  {
    title: "List Taobao Desktop Tabs",
    description:
      "List open pages in Taobao Desktop (auto-launches Taobao Desktop on demand if not running). Filters out internal Electron helper windows by default.",
    inputSchema: {
      includeInternal: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Include internal Electron dialog/notification/blank pages (default: false).",
        ),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ includeInternal }) => {
    try {
      const tabs = await manager.listTabs(includeInternal);
      return jsonResult({ tabs });
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "taobao_select_tab",
  {
    title: "Select Active Taobao Tab",
    description:
      "Switch the active tab used by subsequent read/click/type tools, by tab index (from taobao_list_tabs) or a title/URL substring.",
    inputSchema: {
      index: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Tab index returned by taobao_list_tabs."),
      query: z
        .string()
        .min(1)
        .optional()
        .describe("Case-insensitive substring matching the tab title or URL."),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ index, query }) => {
    try {
      const selected = await manager.selectTab({ index, query });
      return jsonResult({ selected });
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "taobao_search",
  {
    title: "Search Products on Taobao",
    description:
      "Auto-launches Taobao Desktop if needed, navigates to Taobao product search for the keyword, and returns paginated visible text and links.",
    inputSchema: {
      keyword: z.string().min(1).describe("Product search query."),
      sort: z
        .enum(["default", "sale-desc", "price-asc", "price-desc"])
        .optional()
        .default("default")
        .describe("Sort order for search results."),
      maxLength: z
        .number()
        .int()
        .min(500)
        .max(40000)
        .optional()
        .default(10000)
        .describe("Maximum text characters to return."),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async ({ keyword, sort, maxLength }) => {
    try {
      const result = await manager.searchProducts({ keyword, sort, maxLength });
      return jsonResult(result);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "taobao_navigate",
  {
    title: "Navigate Active Taobao Tab",
    description:
      "Navigate the active Taobao Desktop tab to a trusted Taobao/Tmall URL, or go back/forward/reload. Auto-launches Taobao Desktop on demand.",
    inputSchema: {
      action: z
        .enum(["goto", "back", "forward", "reload"])
        .optional()
        .default("goto")
        .describe("Navigation action."),
      url: z
        .string()
        .url()
        .optional()
        .describe(
          "Target Taobao/Tmall URL (required when action is 'goto'). Must be within trusted taobao.com/tmall.com/1688.com domains.",
        ),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async ({ action, url }) => {
    try {
      const result = await manager.navigate({ action, url });
      return jsonResult(result);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "taobao_snapshot",
  {
    title: "Get Accessibility Snapshot",
    description:
      "Capture a compact ARIA accessibility tree snapshot of the active Taobao tab for inspecting interactive buttons, inputs, and links.",
    inputSchema: {
      selector: z
        .string()
        .optional()
        .describe("Optional CSS selector to scope the snapshot."),
      maxLength: z
        .number()
        .int()
        .min(500)
        .max(40000)
        .optional()
        .default(12000)
        .describe("Maximum characters to return."),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .default(0)
        .describe("Character offset for pagination."),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ selector, maxLength, offset }) => {
    try {
      const result = await manager.snapshot({ selector, maxLength, offset });
      return jsonResult(result);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "taobao_read_page",
  {
    title: "Read Page Text and Links",
    description:
      "Read visible text and top links from the active Taobao tab with character-offset pagination.",
    inputSchema: {
      maxLength: z
        .number()
        .int()
        .min(500)
        .max(40000)
        .optional()
        .default(10000)
        .describe("Maximum text characters to return."),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .default(0)
        .describe("Character offset for pagination."),
      maxLinks: z
        .number()
        .int()
        .min(0)
        .max(80)
        .optional()
        .default(30)
        .describe("Maximum number of links to extract."),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ maxLength, offset, maxLinks }) => {
    try {
      const result = await manager.readPage({ maxLength, offset, maxLinks });
      return jsonResult(result);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "taobao_screenshot",
  {
    title: "Capture Taobao Tab Screenshot",
    description:
      "Take a PNG screenshot of the active Taobao tab and return it as an image.",
    inputSchema: {
      fullPage: z
        .boolean()
        .optional()
        .default(false)
        .describe("Capture full scrollable page instead of viewport."),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ fullPage }) => {
    try {
      const shot = await manager.screenshot(fullPage);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ title: shot.title, url: shot.url }),
          },
          {
            type: "image" as const,
            data: shot.base64,
            mimeType: "image/png",
          },
        ],
      };
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "taobao_click",
  {
    title: "Click Element on Active Tab",
    description:
      "Click an element on the active Taobao tab by role+name, visible text, or CSS selector. Blocks checkout/payment/order-submission buttons so purchases stay manual (HITL).",
    inputSchema: {
      selector: z.string().optional().describe("CSS selector of the element."),
      role: z
        .string()
        .optional()
        .describe("ARIA role (e.g. button, link, tab, textbox)."),
      name: z.string().optional().describe("Accessible name paired with role."),
      text: z.string().optional().describe("Visible text content to match."),
      exact: z
        .boolean()
        .optional()
        .default(false)
        .describe("Require exact text/name match."),
      index: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("0-based index when multiple elements match."),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async (params) => {
    try {
      const result = await manager.click(params);
      return jsonResult(result);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "taobao_type",
  {
    title: "Type Text into Input",
    description:
      "Fill or type text into an input on the active Taobao tab, located by placeholder, label, role+name, or CSS selector.",
    inputSchema: {
      value: z.string().describe("Text to input."),
      selector: z.string().optional().describe("CSS selector of the input."),
      placeholder: z.string().optional().describe("Input placeholder text."),
      label: z.string().optional().describe("Associated label text."),
      role: z.string().optional().describe("ARIA role (e.g. textbox, searchbox)."),
      name: z.string().optional().describe("Accessible name paired with role."),
      clear: z
        .boolean()
        .optional()
        .default(true)
        .describe("Replace existing value instead of appending (default: true)."),
      submit: z
        .boolean()
        .optional()
        .default(false)
        .describe("Press Enter after typing (default: false)."),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async (params) => {
    try {
      const result = await manager.typeText(params);
      return jsonResult(result);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "taobao_press_key",
  {
    title: "Press Keyboard Key",
    description:
      "Press a keyboard key on the active Taobao tab (e.g. Enter, Escape, PageDown, ArrowDown).",
    inputSchema: {
      key: z.string().min(1).describe("Playwright key name, e.g. 'Enter', 'Escape'."),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  async ({ key }) => {
    try {
      const result = await manager.pressKey(key);
      return jsonResult(result);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "taobao_scroll",
  {
    title: "Scroll Active Tab",
    description: "Scroll the active Taobao tab up, down, to top, or to bottom.",
    inputSchema: {
      direction: z
        .enum(["down", "up", "top", "bottom"])
        .default("down")
        .describe("Scroll direction."),
      amount: z
        .number()
        .int()
        .min(50)
        .max(5000)
        .optional()
        .default(700)
        .describe("Pixels to scroll for 'up' or 'down'."),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  async ({ direction, amount }) => {
    try {
      const result = await manager.scroll({ direction, amount });
      return jsonResult(result);
    } catch (err) {
      return errorResult(err);
    }
  },
);

// ---------------------------------------------------------------------------
// Resources (non-intrusive read-only inspection)
// ---------------------------------------------------------------------------

server.registerResource(
  "taobao-status",
  "taobao://status",
  {
    title: "Taobao Desktop Runtime Status",
    description:
      "Current status of Taobao Desktop executable, PIDs, and CDP endpoint (does not auto-launch).",
    mimeType: "application/json",
  },
  async (uri) => {
    const status = await manager.launcher.getStatus();
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(status, null, 2),
        },
      ],
    };
  },
);

server.registerResource(
  "taobao-tabs",
  "taobao://tabs",
  {
    title: "Taobao Desktop Storefront Tabs",
    description:
      "Current open Taobao/Tmall storefront tabs if CDP is reachable (does not auto-launch).",
    mimeType: "application/json",
  },
  async (uri) => {
    const targets = await probeCdpTargets(manager.launcher.cdpPort);
    const storefrontTabs = targets
      .filter((t) => t.type === "page" && isStorefrontUrl(t.url))
      .map(({ id, title, url }) => ({ id, title, url }));
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            {
              cdpUrl: manager.launcher.cdpUrl,
              storefrontTabs,
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

server.registerPrompt(
  "taobao_product_research",
  {
    title: "Taobao Product Research & Compare",
    description:
      "Search Taobao Desktop for products, compare candidate specs/prices, and hand off final SKU/checkout to the user.",
    argsSchema: {
      query: z.string().min(1).describe("Product keyword to research."),
      budget_max: z
        .string()
        .optional()
        .describe("Optional maximum price budget (CNY)."),
      requirements: z
        .string()
        .optional()
        .describe("Optional required specs or preferences."),
    },
  },
  ({ query, budget_max, requirements }) => {
    const details = [
      `Search Taobao Desktop for: "${query}".`,
      budget_max ? `Maximum budget: ${budget_max} CNY.` : null,
      requirements ? `Must-have requirements: ${requirements}.` : null,
      "Workflow:",
      "1. Call `taobao_search` with the query (it auto-launches Taobao Desktop on demand).",
      "2. If `verificationOrLoginRequired` is true, stop and ask the user to log in or complete verification directly in Taobao Desktop.",
      "3. Open promising product pages with `taobao_navigate` and inspect details via `taobao_read_page` or `taobao_snapshot`.",
      "4. Present a concise comparison table (title, shop, price, key specs, URL).",
      "5. Do NOT attempt checkout or payment; leave the best candidate page open for the user to select SKU and purchase manually.",
    ]
      .filter(Boolean)
      .join("\n");

    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: details,
          },
        },
      ],
    };
  },
);

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function shutdown() {
  await manager.disconnect();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[taobao-electron-mcp] Ready on stdio (lazy CDP target: ${manager.launcher.cdpUrl})`,
  );
}

main().catch((err) => {
  console.error("[taobao-electron-mcp] Fatal error:", err);
  process.exit(1);
});
