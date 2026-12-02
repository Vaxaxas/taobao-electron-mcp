import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface LauncherConfig {
  port: number;
  exePath?: string;
  autoRestartIfNoCdp: boolean;
  launchTimeoutMs: number;
}

export interface CdpVersionInfo {
  Browser?: string;
  "Protocol-Version"?: string;
  "User-Agent"?: string;
  "V8-Version"?: string;
  "WebKit-Version"?: string;
  webSocketDebuggerUrl?: string;
}

export interface CdpTargetInfo {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export interface TaobaoStatus {
  cdpPort: number;
  cdpUrl: string;
  cdpReachable: boolean;
  isTaobaoClient: boolean;
  browserVersion?: string;
  userAgent?: string;
  executablePath: string | null;
  runningPids: number[];
  pageCount: number;
  storefrontPageCount: number;
}

export interface EnsureCdpResult {
  cdpUrl: string;
  launched: boolean;
  restarted: boolean;
  version: CdpVersionInfo;
}

export function getDefaultConfig(): LauncherConfig {
  const portArg = process.argv.find((a) => a.startsWith("--port="));
  const portRaw = portArg
    ? portArg.slice("--port=".length)
    : process.env.TAOBAO_CDP_PORT ?? "19222";
  const port = Number.parseInt(portRaw, 10);
  const autoRestart =
    process.argv.includes("--auto-restart") ||
    process.env.TAOBAO_AUTO_RESTART === "1" ||
    process.env.TAOBAO_AUTO_RESTART?.toLowerCase() === "true";
  const timeoutRaw = process.env.TAOBAO_LAUNCH_TIMEOUT_MS ?? "25000";
  const launchTimeoutMs = Number.parseInt(timeoutRaw, 10);

  return {
    port: Number.isFinite(port) && port > 0 && port < 65536 ? port : 19222,
    exePath: process.env.TAOBAO_EXE_PATH || undefined,
    autoRestartIfNoCdp: autoRestart,
    launchTimeoutMs:
      Number.isFinite(launchTimeoutMs) && launchTimeoutMs >= 5000
        ? launchTimeoutMs
        : 25000,
  };
}

export function findTaobaoExecutable(overridePath?: string): string | null {
  const candidates: string[] = [];
  if (overridePath) {
    candidates.push(overridePath);
  }

  const appData = process.env.APPDATA;
  if (appData) {
    const installLocFile = path.join(appData, "taobao", "install-location.txt");
    try {
      if (fs.existsSync(installLocFile)) {
        const dir = fs.readFileSync(installLocFile, "utf8").trim();
        if (dir) {
          candidates.push(path.join(dir, "淘宝桌面版.exe"));
        }
      }
    } catch {
      // Ignore unreadable metadata file and continue to fallback paths.
    }
  }

  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    candidates.push(
      path.join(localAppData, "Programs", "taobao", "淘宝桌面版.exe"),
    );
  }

  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

export async function probeCdpVersion(
  port: number,
  timeoutMs = 1500,
): Promise<CdpVersionInfo | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as CdpVersionInfo;
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

export async function probeCdpTargets(
  port: number,
  timeoutMs = 1500,
): Promise<CdpTargetInfo[]> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as unknown;
    return Array.isArray(data) ? (data as CdpTargetInfo[]) : [];
  } catch {
    return [];
  }
}

export function isTaobaoUserAgent(ua?: string): boolean {
  if (!ua) return false;
  return /NEW_PC_TAOBAO_Client|taobao/i.test(ua);
}

export function isStorefrontUrl(url: string): boolean {
  if (!url || !url.startsWith("http")) return false;
  try {
    const parsed = new URL(url);
    return /(^|\.)(taobao\.com|tmall\.com|tmall\.hk|1688\.com)$/i.test(
      parsed.hostname,
    );
  } catch {
    return false;
  }
}

export async function getRunningTaobaoPids(): Promise<number[]> {
  if (process.platform !== "win32") return [];
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$p = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '*taobao*' }; if ($p) { ($p | Select-Object -ExpandProperty ProcessId) -join ',' }",
      ],
      { timeout: 5000, windowsHide: true },
    );
    return stdout
      .trim()
      .split(",")
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0);
  } catch {
    return [];
  }
}

async function stopTaobaoProcesses(): Promise<void> {
  if (process.platform !== "win32") return;
  try {
    await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '*taobao*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
      ],
      { timeout: 8000, windowsHide: true },
    );
  } catch {
    // Best-effort cleanup before relaunch.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TaobaoLauncher {
  private readonly config: LauncherConfig;
  private pendingEnsure: Promise<EnsureCdpResult> | null = null;

  constructor(config?: Partial<LauncherConfig>) {
    const defaults = getDefaultConfig();
    this.config = {
      ...defaults,
      ...config,
    };
  }

  get cdpPort(): number {
    return this.config.port;
  }

  get cdpUrl(): string {
    return `http://127.0.0.1:${this.config.port}`;
  }

  async getStatus(): Promise<TaobaoStatus> {
    const [version, targets, pids] = await Promise.all([
      probeCdpVersion(this.config.port),
      probeCdpTargets(this.config.port),
      getRunningTaobaoPids(),
    ]);

    const pages = targets.filter((t) => t.type === "page");
    const storefrontPages = pages.filter((t) => isStorefrontUrl(t.url));

    return {
      cdpPort: this.config.port,
      cdpUrl: this.cdpUrl,
      cdpReachable: version !== null,
      isTaobaoClient: isTaobaoUserAgent(version?.["User-Agent"]),
      browserVersion: version?.Browser,
      userAgent: version?.["User-Agent"],
      executablePath: findTaobaoExecutable(this.config.exePath),
      runningPids: pids,
      pageCount: pages.length,
      storefrontPageCount: storefrontPages.length,
    };
  }

  async ensureCdpReady(options?: {
    restartIfNoCdp?: boolean;
    timeoutMs?: number;
  }): Promise<EnsureCdpResult> {
    if (this.pendingEnsure) {
      return this.pendingEnsure;
    }
    this.pendingEnsure = this.doEnsureCdpReady(options).finally(() => {
      this.pendingEnsure = null;
    });
    return this.pendingEnsure;
  }

  private async doEnsureCdpReady(options?: {
    restartIfNoCdp?: boolean;
    timeoutMs?: number;
  }): Promise<EnsureCdpResult> {
    const existing = await probeCdpVersion(this.config.port);
    if (existing) {
      if (
        existing["User-Agent"] &&
        !isTaobaoUserAgent(existing["User-Agent"])
      ) {
        throw new Error(
          `Port ${this.config.port} is already occupied by a non-Taobao browser (${existing.Browser ?? "unknown"}). Set TAOBAO_CDP_PORT to a free port.`,
        );
      }
      return {
        cdpUrl: this.cdpUrl,
        launched: false,
        restarted: false,
        version: existing,
      };
    }

    const exePath = findTaobaoExecutable(this.config.exePath);
    if (!exePath) {
      throw new Error(
        "Taobao Desktop executable (淘宝桌面版.exe) was not found. Install it or set TAOBAO_EXE_PATH.",
      );
    }

    const runningPids = await getRunningTaobaoPids();
    const shouldRestart =
      options?.restartIfNoCdp ?? this.config.autoRestartIfNoCdp;
    let restarted = false;

    if (runningPids.length > 0) {
      if (!shouldRestart) {
        throw new Error(
          `Taobao Desktop is already running (PIDs: ${runningPids.join(", ")}) without CDP port ${this.config.port}. ` +
            `Call taobao_launch with restartIfNoCdp=true (or set TAOBAO_AUTO_RESTART=1) to restart it with --remote-debugging-port=${this.config.port}.`,
        );
      }
      console.error(
        `[taobao-electron-mcp] Restarting existing Taobao Desktop (PIDs: ${runningPids.join(", ")}) with CDP port ${this.config.port}...`,
      );
      await stopTaobaoProcesses();
      await sleep(1500);
      restarted = true;
    }

    console.error(
      `[taobao-electron-mcp] Launching ${exePath} --remote-debugging-port=${this.config.port}`,
    );
    const child = spawn(
      exePath,
      [`--remote-debugging-port=${this.config.port}`],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      },
    );
    child.unref();

    const timeoutMs = options?.timeoutMs ?? this.config.launchTimeoutMs;
    const deadline = Date.now() + timeoutMs;
    let version: CdpVersionInfo | null = null;

    while (Date.now() < deadline) {
      version = await probeCdpVersion(this.config.port, 1200);
      if (version) break;
      await sleep(400);
    }

    if (!version) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for Taobao Desktop CDP on ${this.cdpUrl}.`,
      );
    }

    // Wait briefly for at least one Taobao storefront page (首页 / 搜索) to finish registering
    const pageDeadline = Math.min(deadline, Date.now() + 10000);
    while (Date.now() < pageDeadline) {
      const targets = await probeCdpTargets(this.config.port, 1200);
      const hasStorefront = targets.some(
        (t) => t.type === "page" && isStorefrontUrl(t.url),
      );
      if (hasStorefront) break;
      await sleep(400);
    }

    return {
      cdpUrl: this.cdpUrl,
      launched: true,
      restarted,
      version,
    };
  }
}
