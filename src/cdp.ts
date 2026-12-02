import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import {
  TaobaoLauncher,
  isStorefrontUrl,
  type EnsureCdpResult,
} from "./launcher.js";

const ALLOWED_DOMAINS_RE =
  /(^|\.)(taobao\.com|tmall\.com|tmall\.hk|1688\.com|alibaba\.com|alicdn\.com)$/i;

const BLOCKED_CHECKOUT_RE =
  /提交订单|立即付款|确认付款|去结算|确认支付|立即支付|确认收货|删除订单|免密支付|付款/;

const VERIFICATION_URL_RE =
  /login\.taobao\.com|punish|baxia|sec\.taobao\.com|verify/i;

export interface TabInfo {
  index: number;
  title: string;
  url: string;
  isInternal: boolean;
  isStorefront: boolean;
  isCurrent: boolean;
}

export interface PageReadResult {
  title: string;
  url: string;
  verificationOrLoginRequired: boolean;
  totalLength: number;
  offset: number;
  returnedLength: number;
  hasMore: boolean;
  nextOffset: number | null;
  text: string;
  links: Array<{ text: string; href: string }>;
}

export interface SnapshotResult {
  title: string;
  url: string;
  verificationOrLoginRequired: boolean;
  totalLength: number;
  offset: number;
  returnedLength: number;
  hasMore: boolean;
  nextOffset: number | null;
  snapshot: string;
}

export function isInternalElectronUrl(url: string): boolean {
  if (!url || url === "about:blank") return true;
  return (
    url.startsWith("file://") ||
    url.startsWith("devtools://") ||
    url.startsWith("chrome-extension://")
  );
}

export function validateTaobaoUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Only http/https URLs are allowed, got: ${parsed.protocol}`);
  }
  if (!ALLOWED_DOMAINS_RE.test(parsed.hostname)) {
    throw new Error(
      `Navigation blocked for untrusted domain "${parsed.hostname}". Allowed domains: taobao.com, tmall.com, tmall.hk, 1688.com.`,
    );
  }
  return parsed.toString();
}

function pagePriorityScore(url: string, title: string): number {
  if (isInternalElectronUrl(url)) return 0;
  // desktop-search is only the compact top search-bar widget, not the main viewport
  if (/desktop-search/i.test(url)) return 10;
  if (/item\.taobao\.com|detail\.tmall\.com|s\.taobao\.com/i.test(url)) return 60;
  if (/new-home|tbhome-client/i.test(url) || title.includes("首页")) return 50;
  if (isStorefrontUrl(url)) return 35;
  if (url.startsWith("http")) return 15;
  return 5;
}

export class TaobaoBrowserManager {
  readonly launcher: TaobaoLauncher;
  private browser: Browser | null = null;
  private activePage: Page | null = null;
  private connecting: Promise<Browser> | null = null;

  constructor(launcher?: TaobaoLauncher) {
    this.launcher = launcher ?? new TaobaoLauncher();
  }

  async ensureLaunched(options?: {
    restartIfNoCdp?: boolean;
    timeoutMs?: number;
  }): Promise<EnsureCdpResult> {
    if (options?.restartIfNoCdp) {
      await this.disconnect();
    }
    const result = await this.launcher.ensureCdpReady(options);
    await this.ensureConnected();
    return result;
  }

  async ensureConnected(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) {
      return this.browser;
    }
    if (this.connecting) {
      return this.connecting;
    }
    this.connecting = (async () => {
      await this.launcher.ensureCdpReady();
      const browser = await chromium.connectOverCDP(this.launcher.cdpUrl, {
        timeout: 12000,
      });
      browser.on("disconnected", () => {
        if (this.browser === browser) {
          this.browser = null;
          this.activePage = null;
        }
      });
      this.browser = browser;
      return browser;
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async disconnect(): Promise<void> {
    const b = this.browser;
    this.browser = null;
    this.activePage = null;
    if (b) {
      try {
        await b.close();
      } catch {
        // Ignore already-closed CDP handle.
      }
    }
  }

  private getAllPages(browser: Browser): Page[] {
    const pages: Page[] = [];
    for (const ctx of browser.contexts()) {
      for (const page of ctx.pages()) {
        if (!page.isClosed()) {
          pages.push(page);
        }
      }
    }
    return pages;
  }

  async listTabs(includeInternal = false): Promise<TabInfo[]> {
    const browser = await this.ensureConnected();
    const pages = this.getAllPages(browser);
    const active = await this.resolveActivePage(pages);

    const tabs: TabInfo[] = [];
    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      const url = page.url();
      let title = "";
      try {
        title = await page.title();
      } catch {
        title = "";
      }
      const isInternal = isInternalElectronUrl(url);
      if (!includeInternal && isInternal) {
        continue;
      }
      tabs.push({
        index: i,
        title,
        url,
        isInternal,
        isStorefront: isStorefrontUrl(url),
        isCurrent: page === active,
      });
    }
    return tabs;
  }

  private async resolveActivePage(pages: Page[]): Promise<Page> {
    if (this.activePage && !this.activePage.isClosed() && pages.includes(this.activePage)) {
      return this.activePage;
    }
    if (pages.length === 0) {
      throw new Error("No open pages found in Taobao Desktop.");
    }

    let bestPage = pages[0];
    let bestScore = -1;
    for (const page of pages) {
      const url = page.url();
      let title = "";
      try {
        title = await page.title();
      } catch {
        title = "";
      }
      const score = pagePriorityScore(url, title);
      if (score > bestScore) {
        bestScore = score;
        bestPage = page;
      }
    }
    this.activePage = bestPage;
    return bestPage;
  }

  async getActivePage(): Promise<Page> {
    const browser = await this.ensureConnected();
    const pages = this.getAllPages(browser);
    return this.resolveActivePage(pages);
  }

  async selectTab(params: {
    index?: number;
    query?: string;
  }): Promise<TabInfo> {
    const browser = await this.ensureConnected();
    const pages = this.getAllPages(browser);
    if (pages.length === 0) {
      throw new Error("No open pages found in Taobao Desktop.");
    }

    let targetIndex = -1;
    if (typeof params.index === "number") {
      if (params.index < 0 || params.index >= pages.length) {
        throw new Error(
          `Tab index ${params.index} out of range (0..${pages.length - 1}).`,
        );
      }
      targetIndex = params.index;
    } else if (params.query) {
      const q = params.query.toLowerCase();
      for (let i = 0; i < pages.length; i++) {
        const url = pages[i].url().toLowerCase();
        let title = "";
        try {
          title = (await pages[i].title()).toLowerCase();
        } catch {
          title = "";
        }
        if (title.includes(q) || url.includes(q)) {
          targetIndex = i;
          break;
        }
      }
      if (targetIndex === -1) {
        throw new Error(`No tab matched query "${params.query}".`);
      }
    } else {
      throw new Error("Provide either index or query to select a tab.");
    }

    const page = pages[targetIndex];
    this.activePage = page;
    try {
      await page.bringToFront();
    } catch {
      // Electron embedded views may not support bringToFront directly.
    }
    const url = page.url();
    const title = await page.title().catch(() => "");
    return {
      index: targetIndex,
      title,
      url,
      isInternal: isInternalElectronUrl(url),
      isStorefront: isStorefrontUrl(url),
      isCurrent: true,
    };
  }

  async navigate(params: {
    url?: string;
    action?: "goto" | "back" | "forward" | "reload";
  }): Promise<{ title: string; url: string; verificationOrLoginRequired: boolean }> {
    const page = await this.getActivePage();
    const action = params.action ?? "goto";

    if (action === "goto") {
      if (!params.url) {
        throw new Error('Parameter "url" is required when action is "goto".');
      }
      const safeUrl = validateTaobaoUrl(params.url);
      await page.goto(safeUrl, {
        waitUntil: "domcontentloaded",
        timeout: 25000,
      });
    } else if (action === "back") {
      await page.goBack({ waitUntil: "domcontentloaded", timeout: 15000 });
    } else if (action === "forward") {
      await page.goForward({ waitUntil: "domcontentloaded", timeout: 15000 });
    } else if (action === "reload") {
      await page.reload({ waitUntil: "domcontentloaded", timeout: 20000 });
    }

    await page
      .waitForLoadState("networkidle", { timeout: 4000 })
      .catch(() => {});

    const url = page.url();
    const title = await page.title().catch(() => "");
    return {
      title,
      url,
      verificationOrLoginRequired: VERIFICATION_URL_RE.test(url),
    };
  }

  async searchProducts(params: {
    keyword: string;
    sort?: "default" | "sale-desc" | "price-asc" | "price-desc";
    maxLength?: number;
  }): Promise<PageReadResult> {
    const q = encodeURIComponent(params.keyword.trim());
    let searchUrl = `https://s.taobao.com/search?q=${q}`;
    if (params.sort && params.sort !== "default") {
      searchUrl += `&sort=${encodeURIComponent(params.sort)}`;
    }
    await this.navigate({ url: searchUrl, action: "goto" });
    return this.readPage({ maxLength: params.maxLength ?? 10000, offset: 0 });
  }

  async snapshot(params?: {
    selector?: string;
    maxLength?: number;
    offset?: number;
  }): Promise<SnapshotResult> {
    const page = await this.getActivePage();
    const target = params?.selector
      ? page.locator(params.selector).first()
      : page.locator("body");
    const full = await target.ariaSnapshot({ timeout: 10000 });

    const maxLength = Math.min(Math.max(params?.maxLength ?? 12000, 500), 40000);
    const offset = Math.max(params?.offset ?? 0, 0);
    const slice = full.slice(offset, offset + maxLength);
    const hasMore = offset + slice.length < full.length;
    const url = page.url();
    const title = await page.title().catch(() => "");

    return {
      title,
      url,
      verificationOrLoginRequired: VERIFICATION_URL_RE.test(url),
      totalLength: full.length,
      offset,
      returnedLength: slice.length,
      hasMore,
      nextOffset: hasMore ? offset + slice.length : null,
      snapshot: slice,
    };
  }

  async readPage(params?: {
    maxLength?: number;
    offset?: number;
    maxLinks?: number;
  }): Promise<PageReadResult> {
    const page = await this.getActivePage();
    const maxLinks = Math.min(Math.max(params?.maxLinks ?? 30, 0), 80);
    const extracted = await page.evaluate((linkLimit: number) => {
      const rawText = document.body?.innerText ?? "";
      const cleanedText = rawText
        .replace(/\r\n/g, "\n")
        .replace(/[ \t]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

      const links: Array<{ text: string; href: string }> = [];
      const seen = new Set<string>();
      if (linkLimit > 0) {
        const anchors = document.querySelectorAll<HTMLAnchorElement>("a[href]");
        for (const a of anchors) {
          if (links.length >= linkLimit) break;
          const href = a.href;
          if (!href || !href.startsWith("http") || seen.has(href)) continue;
          const text = (a.innerText || a.title || a.getAttribute("aria-label") || "")
            .replace(/\s+/g, " ")
            .trim();
          if (!text || text.length < 2) continue;
          seen.add(href);
          links.push({ text: text.slice(0, 120), href });
        }
      }
      return {
        title: document.title || "",
        url: location.href,
        text: cleanedText,
        links,
      };
    }, maxLinks);

    const maxLength = Math.min(Math.max(params?.maxLength ?? 10000, 500), 40000);
    const offset = Math.max(params?.offset ?? 0, 0);
    const slice = extracted.text.slice(offset, offset + maxLength);
    const hasMore = offset + slice.length < extracted.text.length;

    return {
      title: extracted.title,
      url: extracted.url,
      verificationOrLoginRequired: VERIFICATION_URL_RE.test(extracted.url),
      totalLength: extracted.text.length,
      offset,
      returnedLength: slice.length,
      hasMore,
      nextOffset: hasMore ? offset + slice.length : null,
      text: slice,
      links: extracted.links,
    };
  }

  async screenshot(fullPage = false): Promise<{
    base64: string;
    title: string;
    url: string;
  }> {
    const page = await this.getActivePage();
    const buf = await page.screenshot({
      type: "png",
      fullPage,
      timeout: 15000,
    });
    const url = page.url();
    const title = await page.title().catch(() => "");
    return {
      base64: buf.toString("base64"),
      title,
      url,
    };
  }

  private resolveLocator(
    page: Page,
    params: {
      selector?: string;
      text?: string;
      role?: string;
      name?: string;
      placeholder?: string;
      label?: string;
      exact?: boolean;
      index?: number;
    },
  ): Locator {
    let loc: Locator;
    if (params.selector) {
      loc = page.locator(params.selector);
    } else if (params.role) {
      loc = page.getByRole(params.role as Parameters<Page["getByRole"]>[0], {
        name: params.name,
        exact: params.exact,
      });
    } else if (params.placeholder) {
      loc = page.getByPlaceholder(params.placeholder, { exact: params.exact });
    } else if (params.label) {
      loc = page.getByLabel(params.label, { exact: params.exact });
    } else if (params.text) {
      loc = page.getByText(params.text, { exact: params.exact });
    } else {
      throw new Error(
        "Provide at least one locator: selector, role (+name), text, placeholder, or label.",
      );
    }
    return typeof params.index === "number" ? loc.nth(params.index) : loc.first();
  }

  async click(params: {
    selector?: string;
    text?: string;
    role?: string;
    name?: string;
    exact?: boolean;
    index?: number;
  }): Promise<{ clicked: string; url: string; title: string }> {
    const hintText = [params.text, params.name, params.selector]
      .filter(Boolean)
      .join(" ");
    if (BLOCKED_CHECKOUT_RE.test(hintText)) {
      throw new Error(
        `Safety guardrail (HITL): blocked automated click matching checkout/payment action ("${hintText}"). Please complete payment or order submission manually in Taobao Desktop.`,
      );
    }

    const page = await this.getActivePage();
    const loc = this.resolveLocator(page, params);
    await loc.waitFor({ state: "visible", timeout: 10000 });

    const elementLabel = await loc
      .evaluate((el) => {
        const txt = (el.textContent ?? "").trim();
        const aria = el.getAttribute("aria-label") ?? "";
        const val = (el as HTMLInputElement).value ?? "";
        return `${txt} ${aria} ${val}`.replace(/\s+/g, " ").trim().slice(0, 120);
      })
      .catch(() => hintText);

    if (BLOCKED_CHECKOUT_RE.test(elementLabel)) {
      throw new Error(
        `Safety guardrail (HITL): target element ("${elementLabel}") appears to be a checkout/payment or destructive order action. Please perform it manually in Taobao Desktop.`,
      );
    }

    await loc.click({ timeout: 10000 });
    await page
      .waitForLoadState("domcontentloaded", { timeout: 4000 })
      .catch(() => {});

    const url = page.url();
    const title = await page.title().catch(() => "");
    return { clicked: elementLabel || hintText, url, title };
  }

  async typeText(params: {
    value: string;
    selector?: string;
    placeholder?: string;
    label?: string;
    role?: string;
    name?: string;
    clear?: boolean;
    submit?: boolean;
  }): Promise<{ url: string; title: string }> {
    const page = await this.getActivePage();
    const loc = this.resolveLocator(page, params);
    await loc.waitFor({ state: "visible", timeout: 10000 });
    if (params.clear !== false) {
      await loc.fill(params.value, { timeout: 10000 });
    } else {
      await loc.click({ timeout: 5000 });
      await loc.pressSequentially(params.value, { delay: 30 });
    }
    if (params.submit) {
      await loc.press("Enter");
      await page
        .waitForLoadState("domcontentloaded", { timeout: 6000 })
        .catch(() => {});
    }
    const url = page.url();
    const title = await page.title().catch(() => "");
    return { url, title };
  }

  async pressKey(key: string): Promise<{ key: string; url: string }> {
    const page = await this.getActivePage();
    await page.keyboard.press(key);
    return { key, url: page.url() };
  }

  async scroll(params: {
    direction: "down" | "up" | "top" | "bottom";
    amount?: number;
  }): Promise<{ scrollY: number; scrollHeight: number }> {
    const page = await this.getActivePage();
    const amount = params.amount ?? 700;
    return page.evaluate(
      ({ dir, px }: { dir: string; px: number }) => {
        if (dir === "top") window.scrollTo({ top: 0, behavior: "smooth" });
        else if (dir === "bottom")
          window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
        else if (dir === "up") window.scrollBy(0, -px);
        else window.scrollBy(0, px);
        return {
          scrollY: Math.round(window.scrollY),
          scrollHeight: document.body.scrollHeight,
        };
      },
      { dir: params.direction, px: amount },
    );
  }
}
