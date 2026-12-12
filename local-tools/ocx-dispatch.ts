import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { windowsProcessNative } from "../src/service/windows-process-native";

type TargetInstance = "dev" | "stable";

const repoRoot = resolve(import.meta.dir, "..");
const devBun = join(repoRoot, "node_modules", "bun", "bin", "bun.exe");
const devEntry = join(repoRoot, "src", "cli", "index.ts");
const stablePackage = process.env.APPDATA
  ? join(process.env.APPDATA, "npm", "node_modules", "@bitkyc08", "opencodex")
  : "";
const stableBin = stablePackage ? join(stablePackage, "bin", "ocx.mjs") : "";
const stableBun = stablePackage ? join(stablePackage, "node_modules", "bun", "bin", "bun.exe") : "";
const stableEntry = stablePackage ? join(stablePackage, "src", "cli", "index.ts") : "";
const defaultHome = process.env.USERPROFILE ? join(process.env.USERPROFILE, ".opencodex") : "";
const activeInstanceFile = process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, "OpenCodex-dev", "active-instance")
  : "";

function normalizeWinPath(value: string): string {
  return value.replaceAll("/", "\\").toLowerCase();
}

function classifyCommandLine(commandLine: string | undefined): TargetInstance | null {
  if (!commandLine) return null;
  const normalized = normalizeWinPath(commandLine);
  if (normalized.includes(normalizeWinPath(devEntry)) || normalized.includes(normalizeWinPath(devBun))) {
    return "dev";
  }
  if (
    stablePackage &&
    (normalized.includes(normalizeWinPath(stableEntry)) || normalized.includes(normalizeWinPath(stablePackage)))
  ) {
    return "stable";
  }
  return null;
}

function readCandidatePids(homeDir: string): number[] {
  const pids = new Set<number>();
  if (!homeDir) return [];
  try {
    const runtimePath = join(homeDir, "runtime-port.json");
    if (existsSync(runtimePath)) {
      const parsed = JSON.parse(readFileSync(runtimePath, "utf8")) as { pid?: unknown };
      if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
        pids.add(parsed.pid);
      }
    }
  } catch { /* ignore unreadable runtime state */ }
  try {
    const pidPath = join(homeDir, "ocx.pid");
    if (existsSync(pidPath)) {
      const parsed = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) pids.add(parsed);
    }
  } catch { /* ignore unreadable pid file */ }
  return [...pids];
}

function configuredPort(homeDir: string): number {
  try {
    const configPath = join(homeDir, "config.json");
    if (existsSync(configPath)) {
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { port?: unknown };
      if (typeof parsed.port === "number" && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535) {
        return parsed.port;
      }
    }
  } catch { /* fall back to default port */ }
  return 10100;
}

async function detectLiveInstance(homeDir: string): Promise<TargetInstance | null> {
  const native = windowsProcessNative();
  if (!native) return null;

  for (const pid of readCandidatePids(homeDir)) {
    const identity = native.sameUserIdentity(pid, true);
    const kind = classifyCommandLine(identity?.commandLine);
    if (kind) return kind;
  }

  // Fallback: probe live /healthz on the configured port in case ocx.pid is missing or stale.
  const port = configuredPort(homeDir);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(250),
    });
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as { pid?: unknown } | null;
      if (typeof body?.pid === "number" && Number.isSafeInteger(body.pid) && body.pid > 0) {
        const identity = native.sameUserIdentity(body.pid, true);
        const kind = classifyCommandLine(identity?.commandLine);
        if (kind) return kind;
      }
    }
  } catch { /* proxy not listening */ }

  return null;
}

function readSavedActiveInstance(): TargetInstance | null {
  if (!activeInstanceFile || !existsSync(activeInstanceFile)) return null;
  try {
    const value = readFileSync(activeInstanceFile, "utf8").trim().toLowerCase();
    if (value === "dev" || value === "stable") return value;
  } catch { /* ignore */ }
  return null;
}

// Plain service restart/repair regenerates the wrapper and drops the menu's
// explicit choice. Preserve it only for the shared, already pinned task.
function pinnedServiceVerb(args: string[]): "restart" | "repair" | null {
  if (process.platform !== "win32" || args[0] !== "service" || args.length > 2) return null;
  const verb = args[1] ?? "repair";
  if (verb !== "restart" && verb !== "repair") return null;
  const home = process.env.OPENCODEX_HOME?.trim() || defaultHome;
  if (!defaultHome || normalizeWinPath(resolve(home)) !== normalizeWinPath(defaultHome)) return null;
  try {
    const script = readFileSync(join(home, "opencodex-service.cmd"), "utf8");
    return /^set "OCX_DELEGATED_ONCE=1"$/m.test(script) ? verb : null;
  } catch {
    return null;
  }
}

async function resolveTarget(): Promise<TargetInstance> {
  const forced = process.env.OCX_INSTANCE?.trim().toLowerCase();
  if (forced === "dev" || forced === "stable") return forced;

  const homeDir = process.env.OPENCODEX_HOME?.trim() || defaultHome;
  const live = await detectLiveInstance(homeDir);
  if (live) return live;

  const saved = readSavedActiveInstance();
  if (saved) return saved;

  if (stableBin && existsSync(stableBin)) return "stable";
  return "dev";
}

function runCommand(command: string, args: string[]): Promise<number> {
  return new Promise((resolveExit) => {
    const child = spawn(command, args, { stdio: "inherit" });
    const ignoreSigint = () => { /* let child handle console Ctrl+C */ };
    process.on("SIGINT", ignoreSigint);
    child.on("error", (err) => {
      process.off("SIGINT", ignoreSigint);
      console.error(`ocx dispatch failed (${command}): ${err.message}`);
      resolveExit(1);
    });
    child.on("exit", (code, signal) => {
      process.off("SIGINT", ignoreSigint);
      if (typeof code === "number") resolveExit(code);
      else resolveExit(signal ? 130 : 1);
    });
  });
}

async function main(): Promise<void> {
  const cliArgs = Bun.argv.slice(2);
  const serviceVerb = pinnedServiceVerb(cliArgs);
  const saved = serviceVerb && readSavedActiveInstance();
  if (saved) {
    const forced = process.env.OCX_INSTANCE?.trim().toLowerCase();
    const selected = forced === "dev" || forced === "stable" ? forced : saved;
    const runtime = selected === "dev" ? devBun : stableBun;
    process.exit(await runCommand(runtime, [join(import.meta.dir, "windows-proxy-service.ts"), serviceVerb]));
  }
  const target = await resolveTarget();

  if (target === "dev" && existsSync(devBun) && existsSync(devEntry)) {
    process.exit(await runCommand(devBun, [devEntry, ...cliArgs]));
  }

  if (stableBin && existsSync(stableBin)) {
    process.exit(await runCommand("node", [stableBin, ...cliArgs]));
  }

  if (stableBun && existsSync(stableBun) && stableEntry && existsSync(stableEntry)) {
    process.exit(await runCommand(stableBun, [stableEntry, ...cliArgs]));
  }

  if (existsSync(devBun) && existsSync(devEntry)) {
    process.exit(await runCommand(devBun, [devEntry, ...cliArgs]));
  }

  console.error("Neither OpenCodex Dev nor Stable installation could be located.");
  process.exit(1);
}

await main();
