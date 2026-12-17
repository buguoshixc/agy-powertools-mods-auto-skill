#!/usr/bin/env node
import {
  lstatSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ID = "agy-powertools-mods-auto-skill";

const USAGE = `Usage: node scripts/uninstall.mjs [options]

Options:
  --home <dir>     Override the home directory (defaults to the current user's home)
  --purge-data     Also delete the local plugin data directory (SQLite DB, spool, backups)
  --dry-run        Print what would be removed without deleting anything
  --json           Print the result as JSON
  --help           Show this help
`;

function resolveHome(home) {
  const override = typeof home === "string" ? home.trim() : "";
  if (override) return resolve(override);
  const fallback = homedir() || process.env.USERPROFILE || process.env.HOME || ".";
  return resolve(fallback);
}

function pathKey(value) {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isStrictlyInside(root, candidate) {
  const rel = relative(resolve(root), resolve(candidate));
  if (!rel || rel === "." || rel === "..") return false;
  if (rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return true;
}

function tryLstat(target) {
  try {
    return lstatSync(target);
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
}

function resolveRealPathAllowMissing(target) {
  let cursor = resolve(target);
  const tail = [];
  for (;;) {
    try {
      const real = realpathSync.native(cursor);
      return tail.length > 0 ? join(real, ...tail) : real;
    } catch {
      try {
        lstatSync(cursor);
        // The entry exists but its real path cannot be resolved (for example a dangling symlink).
        return null;
      } catch {
        // Missing path segment; continue with the nearest existing ancestor.
      }
      const parent = dirname(cursor);
      if (parent === cursor) return null;
      tail.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

function assertSafeRemovalTarget(rootDir, targetDir, label) {
  if (!isStrictlyInside(rootDir, targetDir)) {
    throw new Error(`Refusing to remove ${label} outside ${rootDir}: ${targetDir}`);
  }
  const rootStat = tryLstat(rootDir);
  if (rootStat && !rootStat.isSymbolicLink() && !rootStat.isDirectory()) {
    throw new Error(`Parent path is not a directory: ${rootDir}`);
  }
  const targetStat = tryLstat(targetDir);
  if (targetStat) {
    if (targetStat.isSymbolicLink()) {
      throw new Error(`Refusing to remove symbolic link: ${targetDir}`);
    }
    if (!targetStat.isDirectory()) {
      throw new Error(`Refusing to remove non-directory target: ${targetDir}`);
    }
  }
  const realRoot = resolveRealPathAllowMissing(rootDir);
  const realTarget = resolveRealPathAllowMissing(targetDir);
  if (!realRoot || !realTarget) {
    throw new Error(`Unable to resolve ${label} path safely: ${targetDir}`);
  }
  try {
    if (!statSync(realRoot).isDirectory()) {
      throw new Error(`Parent path is not a directory: ${rootDir}`);
    }
  } catch (error) {
    if (error && error.code !== "ENOENT") throw error;
  }
  const expectedRealTarget = join(realRoot, basename(targetDir));
  if (
    !isStrictlyInside(realRoot, realTarget) ||
    pathKey(realTarget) !== pathKey(expectedRealTarget)
  ) {
    throw new Error(
      `Refusing to remove ${label} through a symbolic link or junction outside ${rootDir}: ${targetDir}`,
    );
  }
}

async function uninstallPlugin(opts = {}) {
  const dryRun = Boolean(opts && opts.dryRun);
  const purgeData = Boolean(opts && opts.purgeData);

  const homeDir = resolveHome(opts?.home);
  const pluginsRoot = join(homeDir, ".gemini", "config", "plugins");
  const pluginDir = join(pluginsRoot, PLUGIN_ID);
  const dataRoot = join(homeDir, ".gemini", "antigravity", "plugin_data");
  const dataDir = join(dataRoot, PLUGIN_ID);

  assertSafeRemovalTarget(pluginsRoot, pluginDir, "plugin directory");
  if (purgeData) {
    assertSafeRemovalTarget(dataRoot, dataDir, "plugin data directory");
  }

  const pluginExisted = tryLstat(pluginDir) !== null;
  const dataExisted = tryLstat(dataDir) !== null;
  let pluginRemoved = false;
  let dataRemoved = false;

  if (pluginExisted && !dryRun) {
    rmSync(pluginDir, { recursive: true, force: true });
    pluginRemoved = true;
  }
  if (purgeData && dataExisted && !dryRun) {
    rmSync(dataDir, { recursive: true, force: true });
    dataRemoved = true;
  }

  const messages = [];
  if (dryRun) messages.push("Dry run: no files were removed.");
  if (pluginExisted) {
    messages.push(
      dryRun ? `Would remove plugin directory: ${pluginDir}` : `Removed plugin directory: ${pluginDir}`,
    );
  } else {
    messages.push(`Plugin directory is not installed: ${pluginDir}`);
  }
  if (purgeData) {
    if (dataExisted) {
      messages.push(
        dryRun
          ? `Would remove plugin data directory: ${dataDir}`
          : `Removed plugin data directory: ${dataDir}`,
      );
    } else {
      messages.push(`Plugin data directory not present: ${dataDir}`);
    }
  } else if (dataExisted) {
    messages.push(
      `Preserved plugin data directory: ${dataDir} (re-run with --purge-data to remove it)`,
    );
  } else {
    messages.push(`Plugin data directory not present: ${dataDir}`);
  }
  messages.push("Sibling plugins and ~/.gemini/config/config.json were not touched.");

  return {
    ok: true,
    dryRun,
    pluginId: PLUGIN_ID,
    pluginDir,
    pluginExisted,
    pluginRemoved,
    wouldRemovePlugin: dryRun ? pluginExisted : false,
    dataDir,
    dataExisted,
    dataRemoved,
    wouldRemoveData: dryRun && purgeData ? dataExisted : false,
    purgedData: purgeData,
    dataPreserved: dataExisted && !purgeData,
    messages,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  let json = false;
  let help = false;
  const readValue = (index, flag) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--") || !next.trim()) {
      throw new Error(`Missing value for ${flag}`);
    }
    return next.trim();
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--purge-data") opts.purgeData = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--json") json = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--home") {
      opts.home = readValue(index, "--home");
      index += 1;
    } else if (arg.startsWith("--home=")) {
      const value = arg.slice("--home=".length).trim();
      if (!value) throw new Error("Missing value for --home");
      opts.home = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { opts, json, help };
}

function isDirectExecution() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const entryPath = realpathSync.native(fileURLToPath(import.meta.url));
    const invokedPath = realpathSync.native(resolve(argv1));
    return process.platform === "win32"
      ? entryPath.toLowerCase() === invokedPath.toLowerCase()
      : entryPath === invokedPath;
  } catch {
    return false;
  }
}

async function runCli() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`uninstall-plugin: ${message}\n\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  if (parsed.help) {
    console.log(USAGE);
    return;
  }
  try {
    const result = await uninstallPlugin(parsed.opts);
    if (parsed.json) console.log(JSON.stringify(result, null, 2));
    else console.log(result.messages.join("\n"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.json) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    else console.error(`Uninstall failed: ${message}`);
    process.exitCode = 1;
  }
}

if (isDirectExecution()) {
  await runCli();
}

export { uninstallPlugin };
