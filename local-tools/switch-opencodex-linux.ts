import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readlinkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { claudeInterceptEnabled, claudeInterceptProxyPort } from "../src/claude/intercept/port-policy";
import { directLocalHttpFetch } from "../src/server/direct-local-http";
import { buildServiceShellCommand, parseBakedListenPort, shellQuote } from "../src/service/definition";
import { parseSystemdUnitHomes } from "../src/service/systemd-env";
import type { OcxConfig } from "../src/types";

const port = 10100;
const unit = "opencodex-proxy.service";
const repo = resolve(import.meta.dir, "..");
const entry = join(repo, "src/cli/index.ts");
const localBuild = join(repo, "dist/standalone", `bun-linux-${process.arch}`, "ocx");
const relativeOverride = join("systemd/user", `${unit}.d`, "90-opencodex-dev-switch.conf");
const override = join(process.env.XDG_RUNTIME_DIR!, relativeOverride);
type Target = "dev" | "stable";

function systemctl(...args: string[]): void {
  const result = Bun.spawnSync(["systemctl", "--user", ...args], { timeout: 35_000, stderr: "inherit" });
  if (!result.success) throw new Error(`systemctl --user ${args.join(" ")} ist fehlgeschlagen.`);
}

function serviceState() {
  const result = Bun.spawnSync([
    "systemctl", "--user", "show", "-p", "LoadState,ActiveState,ControlGroup,FragmentPath,DropInPaths", unit,
  ], { timeout: 3000 });
  const properties = Object.fromEntries(result.stdout.toString().trimEnd().split("\n").map(line => {
    const equals = line.indexOf("=");
    return [line.slice(0, equals), line.slice(equals + 1)];
  }));
  if (!properties.LoadState) throw new Error("Der systemd-Benutzerdienst ist nicht erreichbar.");
  return properties;
}

function listeners(listenPort: number): string[] {
  const result = Bun.spawnSync(["ss", "-H", "-ltnp", "sport", "=", `:${listenPort}`], { timeout: 2000 });
  if (!result.success) throw new Error(`Port ${listenPort} konnte nicht geprüft werden (ss).`);
  const lines = result.stdout.toString().trim();
  return lines ? lines.split("\n") : [];
}

function ownsPid(pid: string, group: string): boolean {
  try {
    return !!group && readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n").some(line => line.endsWith(`:${group}`));
  } catch { return false; }
}

function ownsListeners(lines: string[], group: string): boolean {
  return lines.length > 0 && lines.every(line => {
    const pids = [...line.matchAll(/\bpid=(\d+)\b/g)];
    return pids.length > 0 && pids.every(([, pid]) => ownsPid(pid!, group));
  });
}

function reachableOutsideLinuxListeners(listenPort: number): Promise<boolean> {
  // A mirrored WSL host listener can answer on loopback without appearing in Linux ss.
  return new Promise(resolve => {
    const socket = createConnection({ host: "127.0.0.1", port: listenPort });
    const finish = (reachable: boolean) => { socket.destroy(); resolve(reachable); };
    socket.setTimeout(500, () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("connect", () => finish(true));
  });
}

async function runningMode(group: string, lines: string[]): Promise<Target | null> {
  if (!ownsListeners(lines, group)) return null;
  try {
    const response = await directLocalHttpFetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) });
    const info = await response.json() as { service?: string; status?: string; pid?: number; port?: number };
    if (!response.ok || info.service !== "opencodex" || info.status !== "ok" || info.port !== port ||
        !Number.isSafeInteger(info.pid) || !ownsPid(String(info.pid), group) ||
        !lines.some(line => line.includes(`pid=${info.pid},`))) return null;
    const args = readFileSync(`/proc/${info.pid}/cmdline`, "utf8").split("\0");
    return args.includes(entry) || args.includes(localBuild) || readlinkSync(`/proc/${info.pid}/exe`) === localBuild ? "dev" : "stable";
  } catch { return null; }
}

async function waitFor(target: Target, claudePort: number): Promise<void> {
  const deadline = Date.now() + 25_000;
  do {
    const state = serviceState();
    if (await runningMode(state.ControlGroup!, listeners(port)) === target &&
        (!claudePort || ownsListeners(listeners(claudePort), state.ControlGroup!))) return;
    if (state.ActiveState === "failed") break;
    await Bun.sleep(350);
  } while (Date.now() < deadline);
  throw new Error(`${target === "dev" ? "Dev" : "Stable"} wurde auf Port ${port} nicht bereit. Details: journalctl --user -u ${unit}`);
}

function setDevOverride(text: string | null): void {
  if (text === null) {
    rmSync(override, { force: true });
    return;
  }
  mkdirSync(dirname(override), { recursive: true });
  const pending = `${override}.${randomUUID()}.tmp`;
  try {
    writeFileSync(pending, text, { flag: "wx", mode: 0o600 });
    renameSync(pending, override);
  } finally {
    rmSync(pending, { force: true });
  }
}

// Keep the shell's cached command path valid. The runtime drop-in disappears
// on logout, so the same launcher also follows systemd back to Stable.
function installCli(start: string | undefined): string {
  const stable = start?.match(/exec '(\/[^'\\%$]+\/ocx)' start --port 10100\b/)?.[1];
  const cli = join(process.env.BUN_INSTALL || join(homedir(), ".bun"), "bin/ocx");
  if (!stable || stable === cli || !Bun.which(stable)) {
    throw new Error("Der Stable-Startbefehl muss einen separaten ausführbaren ocx-Pfad enthalten.");
  }
  const header = "#!/bin/sh\n# Managed by OpenCodex-Proxy.sh (Linux)\n";
  const script = header +
    'runtime_dir=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}\n' +
    `if [ -f "$runtime_dir/${relativeOverride}" ]; then\n` +
    `  exec ${shellQuote(process.execPath)} ${shellQuote(entry)} "$@"\n` +
    `fi\nexec ${shellQuote(stable)} "$@"\n`;
  const current = lstatSync(cli, { throwIfNoEntry: false });
  if (current) {
    const target = current.isSymbolicLink() ? resolve(dirname(cli), readlinkSync(cli)) : null;
    const contents = current.isFile() && current.size < 8192 ? readFileSync(cli, "utf8") : "";
    if (target !== localBuild && target !== stable && !contents.startsWith(header)) {
      throw new Error(`${cli} gehört zu einer anderen Installation und bleibt unverändert.`);
    }
    if (contents === script && Bun.which(cli)) return cli;
  }
  mkdirSync(dirname(cli), { recursive: true });
  const pending = `${cli}.${randomUUID()}.tmp`;
  try {
    writeFileSync(pending, script, { flag: "wx", mode: 0o755 });
    renameSync(pending, cli);
    return cli;
  } finally {
    rmSync(pending, { force: true });
  }
}

function devOverride(home: string): string {
  const command = `cd ${shellQuote(repo)} || exit 1; ` +
    buildServiceShellCommand(process.execPath, entry, port, join(home, "service-api-token"));
  // systemd decodes quoted words and expands % specifiers. The ':' prefix disables $ expansion.
  const quote = (value: string) => JSON.stringify(value.replaceAll("%", "%%"));
  return `[Service]\nExecStart=\nExecStart=:/bin/sh -c ${quote(command)}\n` +
    "UnsetEnvironment=OCX_BUN_RUNTIME_SOURCE OCX_BUN_RUNTIME_PATH OPENCODEX_BUN_PATH\n";
}

async function main(action: string | undefined): Promise<void> {
  if (action !== "status" && action !== "dev" && action !== "stable") {
    throw new Error("Verwendung: OpenCodex-Proxy.sh [dev|stable|status]");
  }

  const state = serviceState();
  const bound = listeners(port);
  const group = state.ControlGroup ?? "";
  const foreign = bound.length ? !ownsListeners(bound, group) : await reachableOutsideLinuxListeners(port);
  const mode = await runningMode(group, bound);
  const label = mode === "dev" ? "Dev" : mode === "stable" ? "Stable" : null;
  if (action === "status") {
    const status = label ? `${label} (gemeinsame Konfiguration)` : foreign ? "durch einen anderen Prozess belegt" :
      bound.length ? "OpenCodex antwortet noch nicht" : "frei";
    console.log(`Port ${port}: ${status}.`);
    if (state.LoadState === "not-found") console.log("Stable-Dienst fehlt. Installiere ihn mit: ocx service install");
    return;
  }

  if (state.LoadState !== "loaded" || state.FragmentPath !== join(homedir(), ".config/systemd/user", unit)) {
    throw new Error("Der installierte Stable-Benutzerdienst fehlt. Richte ihn mit ocx service install ein.");
  }
  const definition = readFileSync(state.FragmentPath, "utf8");
  const legacy = join(`${state.FragmentPath}.d`, "50-local-dev-build.conf");
  const migrate = existsSync(legacy);
  const paths = (state.DropInPaths ?? "").split(" ").filter(Boolean);
  // Only retire the old build selector if the entire command matches the installed service.
  const start = definition.split(/\r?\n/).find(line => line.startsWith("ExecStart="));
  const expected = start?.replace("exec '/usr/bin/ocx' start ", () => `exec ${shellQuote(localBuild)} start `);
  if (paths.some(path => path !== override && path !== legacy) ||
      (migrate && (expected === start || readFileSync(legacy, "utf8").trim() !==
        `[Service]\nExecStart=\n${expected}`))) {
    throw new Error(`Unbekannte systemd-Overrides. Prüfe sie mit systemctl --user cat ${unit}.`);
  }
  if (foreign) throw new Error(`Ein anderer Prozess belegt Port ${port}.`);
  if (!mode && state.ActiveState !== "inactive" && state.ActiveState !== "failed" && action === "dev") {
    throw new Error("Der Stable-Dienst läuft oder startet, antwortet aber noch nicht auf Port 10100. Warte kurz oder wähle Stable.");
  }

  const parsed = parseSystemdUnitHomes(definition);
  if (parseBakedListenPort(() => definition) !== port || parsed.kind !== "parsed" ||
      !isAbsolute(parsed.homes.opencodexHome ?? "") || !isAbsolute(parsed.homes.codexHome ?? "")) {
    throw new Error("Der Stable-Dienst muss Port 10100 und feste OpenCodex- und Codex-Datenverzeichnisse verwenden.");
  }
  const { opencodexHome, codexHome } = parsed.homes;
  const configPath = join(opencodexHome!, "config.json");
  const config = await Bun.file(configPath).json().catch(() => {
    throw new Error("Die gemeinsame config.json konnte nicht gelesen werden.");
  }) as OcxConfig;
  if (!config || (config.runtimeRole ?? "standalone") !== "standalone" || (config.port ?? port) !== port) {
    throw new Error("Die gemeinsame Konfiguration muss einen eigenständigen Proxy auf Port 10100 definieren.");
  }
  const claudePort = claudeInterceptEnabled(config) ? claudeInterceptProxyPort(config, port) : 0;
  const claudeListeners = claudePort ? listeners(claudePort) : [];
  if (claudePort && (claudeListeners.length ? !ownsListeners(claudeListeners, group) : await reachableOutsideLinuxListeners(claudePort))) {
    throw new Error(`Ein anderer Prozess belegt den Claude-Proxyport ${claudePort}.`);
  }
  const cli = installCli(start);
  if (Bun.which("ocx") !== cli) {
    console.warn(`In dieser Umgebung hat ${dirname(cli)} im PATH keinen Vorrang. Verwende ${cli} für die gewählte Version.`);
  }
  if (!migrate && !paths.includes(legacy) && mode === action && existsSync(override) === (action === "dev") &&
      (!claudePort || claudeListeners.length)) {
    console.log(`${label} läuft bereits auf Port ${port}.`);
    return;
  }

  if (action === "dev") {
    const check = Bun.spawnSync([process.execPath, entry, "config", "validate", configPath, "--json"], {
      cwd: repo, env: { ...process.env, OPENCODEX_HOME: opencodexHome!, CODEX_HOME: codexHome! },
      stdout: "ignore", stderr: "ignore", timeout: 20_000,
    });
    if (!check.success) throw new Error("Dev konnte die gemeinsame Konfiguration nicht prüfen. Prüfe Bun, die Checkout-Abhängigkeiten und config.json.");
  }

  const backup = migrate ? `${legacy}.${randomUUID()}.bak` : null;
  const previous = existsSync(override) ? readFileSync(override, "utf8") : null;
  if (backup) renameSync(legacy, backup);
  try {
    setDevOverride(action === "dev" ? devOverride(opencodexHome!) : null);
    systemctl("daemon-reload");
    systemctl("restart", unit);
    await waitFor(action, claudePort);
  } catch (error) {
    if (backup) {
      renameSync(backup, legacy);
      setDevOverride(previous);
      systemctl("daemon-reload");
      systemctl("restart", unit);
      throw error;
    }
    if (action === "stable") throw error;
    setDevOverride(null);
    try {
      systemctl("daemon-reload");
      systemctl("restart", unit);
      await waitFor("stable", claudePort);
    } catch (recoveryError) {
      throw new Error(`${(error as Error).message}\nStable konnte nicht wiederhergestellt werden. ${(recoveryError as Error).message}`);
    }
    throw new Error(`${(error as Error).message}\nStable läuft wieder auf Port ${port}.`);
  }
  if (backup) console.log(`Bisheriger Dev-Override gesichert unter ${backup}`);
  console.log(`${action === "dev" ? "Dev" : "Stable"} läuft auf Port ${port}.`);
}

try {
  await main(Bun.argv[2]);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
