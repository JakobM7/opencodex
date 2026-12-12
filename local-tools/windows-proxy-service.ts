import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { RepairServiceDeps } from "../src/service/repair";

// Config validation alone does not load the server. Detect a broken checkout
// (e.g. a missing export during an edit) before the working proxy is stopped.
export function checkServerImport(root: string) {
  const check = Bun.spawnSync([process.execPath, "-e", 'await import("./src/server"); process.exit(0)'], {
    cwd: root, timeout: 20_000, stderr: "inherit", windowsHide: true,
  });
  if (!check.success) throw new Error("OpenCodex kann den Server nicht laden. Kein Dienstwechsel.");
}

// Use the selected installation's own restart transaction, including its service
// lock, ownership checks, recovery snapshot and readiness receipts.
async function main() {
  const verb = Bun.argv[2];
  if (process.platform !== "win32" || (verb !== "restart" && verb !== "repair")) {
    throw new Error("Expected a Windows service restart or repair.");
  }
  const roots = [
    resolve(import.meta.dir, ".."),
    join(process.env.APPDATA!, "npm", "node_modules", "@bitkyc08", "opencodex"),
  ];
  const root = roots.find(dir => join(dir, "node_modules", "bun", "bin", "bun.exe").toLowerCase() === process.execPath.toLowerCase());
  if (!root) throw new Error("Expected the bundled Bun of OpenCodex Dev or Stable.");
  process.env.OCX_NO_DESKTOP_HANDOFF = "1";
  checkServerImport(root);
  const source = (module: string) => pathToFileURL(join(root, "src", module + ".ts")).href;
  const { withWindowsServiceMutationLock } = await import(source("lib/windows-service-mutation-lock"));
  const { repairService } = await import(source("service/repair"));
  const { cliEntry, windowsServiceScriptPath } = await import(source("service/state"));
  const { writeWindowsSchedulerAssets, writeServiceDefinitionFile } = await import(source("service/windows-ops"));
  const { buildWindowsServiceScript } = await import(source("service/windows-taskxml"));
  const { resolvedProxyEnv } = await import(source("service/definition"));
  const { markServiceLog, reportServiceServing, servingRuntimePid } = await import(source("service/health"));

  const writeSchedulerAssets: NonNullable<RepairServiceDeps["writeSchedulerAssets"]> = (runtime, extension) => {
    // The operator has made the final choice. Use the service's one-hop marker
    // only in this wrapper so a higher package version cannot take over on boot.
    let script: string = buildWindowsServiceScript(cliEntry(runtime), undefined, [
      ...resolvedProxyEnv(), { name: "OCX_DELEGATED_ONCE", value: "1" },
    ]);
    // The npm backup recovery routine may replace the whole package directory.
    // A missing dependency must never turn a source checkout into an npm restore target.
    if (root === roots[0]) {
      script = script.replace(/\r?\n:restore_backup\r?\n[\s\S]*$/, "\r\n:restore_backup\r\ngoto :eof\r\n");
      if (script.includes(".ocx-backup-")) throw new Error("Unrecognized Dev service backup recovery.");
    }
    writeWindowsSchedulerAssets(runtime, extension);
    writeServiceDefinitionFile(windowsServiceScriptPath(), script, "utf8");
  };
  await withWindowsServiceMutationLock(async () => {
    const logMark = markServiceLog();
    const replacing = verb === "restart" ? await servingRuntimePid() : null;
    await repairService({ verb, writeSchedulerAssets });
    await reportServiceServing(verb === "restart" ? "restarted" : "repaired", { replacing, logMark });
  });
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
