#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ID = "agy-powertools-mods-auto-skill";
const MAX_PLUGIN_JSON_BYTES = 32 * 1024;
const MAX_RULES_AGENTS_MD_BYTES = 2048;
const REQUIRED_BUILD_OUTPUTS = [
  "dist/hooks/entry.js",
  "dist/mcp/server.js",
  "dist/sidecar/server.js",
  "dist/sidecar/ui/index.html",
];
const REQUIRED_SOURCE_FILES = [
  "plugin.json",
  "hooks.json",
  "mcp_config.json",
  "rules/AGENTS.md",
  "LICENSE",
  "sidecars/panel/main.mjs",
  "sidecars/panel/sidecar.json",
  "package.json",
];

const DEFAULT_SOURCE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `Usage: node scripts/install.mjs [options]

Options:
  --home <dir>     Override the home directory (defaults to the current user's home)
  --node <path>    Pin the Node executable used by hooks, MCP, and Sidecar
  --source <dir>   Plugin source directory (defaults to this repository)
  --dry-run        Validate and print the plan without writing any files
  --json           Print the result as JSON
  --help           Show this help
`;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNodeVersion(input = process.versions.node) {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(input).trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3] ?? 0),
  };
}

function assertSupportedNodeRuntime() {
  const parsed = parseNodeVersion(process.versions.node);
  const supported =
    parsed !== null &&
    (parsed.major > 22 || (parsed.major === 22 && parsed.minor >= 13));
  if (!supported) {
    throw new Error(
      `Node.js >= 22.13.0 is required (found ${process.version}). Upgrade Node.js and re-run the installer.`,
    );
  }
}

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

function assertSafeDirectoryTarget(rootDir, targetDir, label) {
  if (!isStrictlyInside(rootDir, targetDir)) {
    throw new Error(`Refusing to ${label} outside ${rootDir}: ${targetDir}`);
  }
  const rootStat = tryLstat(rootDir);
  if (rootStat && !rootStat.isSymbolicLink() && !rootStat.isDirectory()) {
    throw new Error(`Parent path is not a directory: ${rootDir}`);
  }
  const targetStat = tryLstat(targetDir);
  if (targetStat) {
    if (targetStat.isSymbolicLink()) {
      throw new Error(`Refusing to install into a symbolic link: ${targetDir}`);
    }
    if (!targetStat.isDirectory()) {
      throw new Error(`Install target exists and is not a directory: ${targetDir}`);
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
      `Refusing to ${label} through a symbolic link or junction outside ${rootDir}: ${targetDir}`,
    );
  }
}

function assertRegularSourceFile(sourceDir, relativePath, label = relativePath) {
  const absolutePath = join(sourceDir, ...relativePath.split("/"));
  let stats;
  try {
    stats = lstatSync(absolutePath);
  } catch {
    throw new Error(`Missing required file: ${label} (${absolutePath})`);
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`Expected a regular file for ${label}: ${absolutePath}`);
  }
  return { absolutePath, stats };
}

function readJsonFile(sourceDir, relativePath) {
  const { absolutePath } = assertRegularSourceFile(sourceDir, relativePath);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(absolutePath, "utf8"));
  } catch (error) {
    throw new Error(`Failed to parse ${relativePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${relativePath} must contain a JSON object`);
  }
  return { absolutePath, parsed };
}

function inspectSourceTree(sourceDir, relativeDir) {
  const absoluteDir = join(sourceDir, ...relativeDir.split("/"));
  let stats;
  try {
    stats = lstatSync(absoluteDir);
  } catch {
    throw new Error(`Missing source directory: ${absoluteDir}`);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Expected a regular directory: ${absoluteDir}`);
  }
  const files = [];
  const names = readdirSync(absoluteDir).sort();
  for (const name of names) {
    const rel = `${relativeDir}/${name}`;
    const abs = join(sourceDir, ...rel.split("/"));
    const entryStats = lstatSync(abs);
    if (entryStats.isSymbolicLink()) {
      throw new Error(`Refusing to copy symbolic link from bundle: ${rel}`);
    }
    if (entryStats.isDirectory()) {
      files.push(...inspectSourceTree(sourceDir, rel));
    } else if (entryStats.isFile()) {
      files.push(rel);
    } else {
      throw new Error(`Unsupported filesystem entry in bundle: ${rel}`);
    }
  }
  return files;
}

function resolveLogoPath(sourceDir, pluginJson) {
  if (pluginJson.logo === undefined) return;
  if (typeof pluginJson.logo !== "string" || !pluginJson.logo.trim()) {
    throw new Error("plugin.json logo must be a non-empty relative path");
  }
  if (isAbsolute(pluginJson.logo)) {
    throw new Error(`plugin.json logo must be relative to the plugin root: ${pluginJson.logo}`);
  }
  const logoPath = resolve(sourceDir, pluginJson.logo);
  const rel = relative(sourceDir, logoPath);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`plugin.json logo escapes the plugin root: ${pluginJson.logo}`);
  }
  let stats;
  try {
    stats = lstatSync(logoPath);
  } catch {
    throw new Error(`plugin.json logo file is missing: ${pluginJson.logo}`);
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`plugin.json logo must be a regular file: ${pluginJson.logo}`);
  }
}

function quoteShellArg(value) {
  if (/[\r\n]/.test(value)) {
    throw new Error(`Unsupported newline in path: ${JSON.stringify(value)}`);
  }
  if (process.platform === "win32") {
    if (value.includes('"')) {
      throw new Error(`Unsupported double quote in Windows path: ${value}`);
    }
    return `"${value}"`;
  }
  // POSIX shells expand $, backticks, backslashes, and quotes inside double quotes.
  const escaped = value.replace(/([\\"$`])/g, "\\$1");
  return `"${escaped}"`;
}

function buildHookCommand(nodePath, entryPath, eventName) {
  return `${quoteShellArg(nodePath)} ${quoteShellArg(entryPath)} ${eventName}`;
}

function pinHooksTemplate(template, nodePath, entryPath) {
  const pinned = structuredClone(template);
  let postToolUseCount = 0;
  let stopCount = 0;
  for (const entry of Object.values(pinned)) {
    if (!isPlainObject(entry)) continue;
    if (Array.isArray(entry.PostToolUse)) {
      for (const group of entry.PostToolUse) {
        if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
        for (const hook of group.hooks) {
          if (!isPlainObject(hook) || hook.type !== "command") continue;
          hook.command = buildHookCommand(nodePath, entryPath, "PostToolUse");
          postToolUseCount += 1;
        }
      }
    }
    if (Array.isArray(entry.Stop)) {
      for (const hook of entry.Stop) {
        if (!isPlainObject(hook) || hook.type !== "command") continue;
        hook.command = buildHookCommand(nodePath, entryPath, "Stop");
        stopCount += 1;
      }
    }
  }
  if (postToolUseCount === 0 || stopCount === 0) {
    throw new Error("hooks.json template must define PostToolUse and Stop command hooks");
  }
  return pinned;
}

function pinMcpTemplate(template, nodePath) {
  const pinned = structuredClone(template);
  const servers = pinned.mcpServers;
  const server = isPlainObject(servers) ? servers["auto-skill"] : undefined;
  if (!isPlainObject(server)) {
    throw new Error('mcp_config.json must define mcpServers["auto-skill"]');
  }
  if (!Array.isArray(server.args)) {
    throw new Error('mcp_config.json mcpServers["auto-skill"].args must be an array');
  }
  server.command = nodePath;
  return pinned;
}

function pinSidecarTemplate(template, nodePath) {
  const pinned = structuredClone(template);
  pinned.command = nodePath;
  return pinned;
}

function buildRuntimePackageJson(sourcePackageJson) {
  const name =
    typeof sourcePackageJson.name === "string" && sourcePackageJson.name.trim()
      ? sourcePackageJson.name.trim()
      : PLUGIN_ID;
  const version =
    typeof sourcePackageJson.version === "string" && sourcePackageJson.version.trim()
      ? sourcePackageJson.version.trim()
      : "0.1.0";
  const engines = isPlainObject(sourcePackageJson.engines)
    ? structuredClone(sourcePackageJson.engines)
    : { node: ">=22.13.0" };
  if (typeof engines.node !== "string" || !engines.node.trim()) {
    engines.node = ">=22.13.0";
  }
  return {
    name,
    version,
    type: "module",
    private: true,
    engines,
  };
}

function writeJsonFile(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function detectWsl(env = process.env) {
  if (process.platform !== "linux") return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  try {
    return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

function buildWslHint(nodePath) {
  if (!detectWsl()) return null;
  const standardPaths = new Set(["/usr/bin/node", "/usr/local/bin/node", "/usr/bin/nodejs"]);
  if (standardPaths.has(nodePath)) {
    return "WSL2 detected. If Antigravity 2.0 runs on Windows, make sure the pinned Linux Node path is reachable from Windows or re-run install with --node pointing to a Windows-accessible executable (for example Windows node.exe or \\\\wsl$\\<distro>\\...).";
  }
  return `WSL2 detected with a non-standard Node path (${nodePath}). If Antigravity 2.0 runs on Windows, it may not be able to launch a Linux/nvm path directly; re-run install with --node pointing to a Windows-accessible executable (for example Windows node.exe or \\\\wsl$\\<distro>\\...).`;
}

function buildInstructions({ dryRun, installDir, dataDir, nodePath, wslHint }) {
  const lines = [
    dryRun
      ? `Dry run: would install ${PLUGIN_ID} to ${installDir}`
      : `Installed ${PLUGIN_ID} to ${installDir}`,
    `Pinned Node executable: ${nodePath}`,
    dryRun
      ? `Plugin data directory (not created in dry run): ${dataDir}`
      : `Plugin data directory: ${dataDir}`,
    "Next steps (no need to close or restart Antigravity):",
    "  1. Open Antigravity 2.0 -> Customizations -> Plugins / Companion.",
    '  2. Enable "Auto-Skill (Powertools Mod)" if it is not enabled yet.',
    "  3. Open the Auto-Skill Sidecar panel (Aux Pane) to review captured candidates and lessons.",
    "  4. Run a task or click Sync in the panel to drain spooled hook events.",
    "Plugin rules (rules/AGENTS.md), Hooks, the auto-skill MCP server, and the Sidecar were registered by this plugin; all run locally with zero outbound network in Phase 1.",
  ];
  if (wslHint) lines.push(`WSL2 hint: ${wslHint}`);
  lines.push(
    "Uninstall any time with: npm run uninstall:plugin (add -- --purge-data to also remove local plugin data).",
  );
  return lines;
}

function listRelativeFilesNoSymlinks(rootDir, prefix = "") {
  const results = [];
  const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const abs = join(rootDir, entry.name);
    const stat = lstatSync(abs);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to modify symbolic link inside install directory: ${abs}`);
    }
    if (stat.isDirectory()) {
      results.push(...listRelativeFilesNoSymlinks(abs, rel));
    } else if (stat.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

function pruneEmptySubdirectories(rootDir, isRoot = true) {
  const entries = readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = join(rootDir, entry.name);
    const stat = lstatSync(abs);
    if (!stat.isSymbolicLink() && stat.isDirectory()) {
      pruneEmptySubdirectories(abs, false);
    }
  }
  if (!isRoot && readdirSync(rootDir).length === 0) {
    try {
      rmSync(rootDir, { recursive: true, force: true });
    } catch {
      // Ignore busy/locked directory (e.g. active Sidecar cwd on Windows).
    }
  }
}

function syncDirectoryInPlace(stagingDir, installDir, plannedFiles) {
  const rootStat = lstatSync(installDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Refusing in-place sync into non-directory target: ${installDir}`);
  }
  const plannedSet = new Set(plannedFiles);
  for (const rel of plannedFiles) {
    const parts = rel.split("/");
    let cur = installDir;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = join(cur, parts[i]);
      const st = tryLstat(cur);
      if (st) {
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`Refusing in-place sync through unsafe path: ${cur}`);
        }
      } else {
        mkdirSync(cur);
      }
    }
    const dest = join(installDir, ...parts);
    const destStat = tryLstat(dest);
    if (destStat && (destStat.isSymbolicLink() || destStat.isDirectory())) {
      throw new Error(`Refusing in-place sync onto unsafe file target: ${dest}`);
    }
    copyFileSync(join(stagingDir, ...parts), dest);
  }
  const existingFiles = listRelativeFilesNoSymlinks(installDir);
  for (const rel of existingFiles) {
    if (!plannedSet.has(rel)) {
      rmSync(join(installDir, ...rel.split("/")), { force: true });
    }
  }
  pruneEmptySubdirectories(installDir, true);
}

function isBusyRenameError(error) {
  const code = error && typeof error === "object" && "code" in error ? error.code : "";
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

function verifyStagedBundle(stagingDir) {
  const stagedPluginJson = join(stagingDir, "plugin.json");
  const pluginStats = lstatSync(stagedPluginJson);
  if (pluginStats.isSymbolicLink() || !pluginStats.isFile()) {
    throw new Error("Installed plugin.json is not a regular file");
  }
  if (pluginStats.size > MAX_PLUGIN_JSON_BYTES) {
    throw new Error(
      `plugin.json exceeds the ${MAX_PLUGIN_JSON_BYTES}-byte (32 KiB) limit (${pluginStats.size} bytes)`,
    );
  }
  const stagedRulesAgentsMd = join(stagingDir, "rules", "AGENTS.md");
  const rulesStats = lstatSync(stagedRulesAgentsMd);
  if (rulesStats.isSymbolicLink() || !rulesStats.isFile()) {
    throw new Error("Installed rules/AGENTS.md is not a regular file");
  }
  if (rulesStats.size === 0) {
    throw new Error("Installed rules/AGENTS.md must not be empty");
  }
  if (rulesStats.size > MAX_RULES_AGENTS_MD_BYTES) {
    throw new Error(
      `rules/AGENTS.md exceeds the ${MAX_RULES_AGENTS_MD_BYTES}-byte (2 KiB) limit (${rulesStats.size} bytes)`,
    );
  }
  for (const rel of REQUIRED_BUILD_OUTPUTS) {
    const stats = lstatSync(join(stagingDir, ...rel.split("/")));
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(`Installed build output is not a regular file: ${rel}`);
    }
  }
  const runtimePkg = JSON.parse(readFileSync(join(stagingDir, "package.json"), "utf8"));
  if (runtimePkg.type !== "module") {
    throw new Error('Installed package.json must have "type": "module"');
  }
  if ("devDependencies" in runtimePkg || "dependencies" in runtimePkg) {
    throw new Error("Installed package.json must not contain dependency fields");
  }
}

async function installPlugin(opts = {}) {
  const dryRun = Boolean(opts && opts.dryRun);
  const sourceDir = resolve(
    typeof opts?.source === "string" && opts.source.trim() ? opts.source.trim() : DEFAULT_SOURCE_DIR,
  );
  assertSupportedNodeRuntime();

  const homeDir = resolveHome(opts?.home);
  const nodePath =
    typeof opts?.nodePath === "string" && opts.nodePath.trim()
      ? opts.nodePath.trim()
      : process.execPath;
  if (nodePath.includes("\u0000") || nodePath.includes("\r") || nodePath.includes("\n")) {
    throw new Error("Invalid Node executable path: control characters are not allowed");
  }

  const pluginsRoot = join(homeDir, ".gemini", "config", "plugins");
  const installDir = join(pluginsRoot, PLUGIN_ID);
  const dataDir = join(homeDir, ".gemini", "antigravity", "plugin_data", PLUGIN_ID);
  const dataRoot = dirname(dataDir);

  assertSafeDirectoryTarget(pluginsRoot, installDir, "install plugin");
  assertSafeDirectoryTarget(dataRoot, dataDir, "prepare plugin data");

  let sourceStats;
  try {
    sourceStats = statSync(sourceDir);
  } catch {
    throw new Error(`Source directory does not exist: ${sourceDir}`);
  }
  if (!sourceStats.isDirectory()) {
    throw new Error(`Source path is not a directory: ${sourceDir}`);
  }

  for (const rel of REQUIRED_SOURCE_FILES) {
    assertRegularSourceFile(sourceDir, rel);
  }

  const missingBuildOutputs = [];
  for (const rel of REQUIRED_BUILD_OUTPUTS) {
    try {
      const stats = lstatSync(join(sourceDir, ...rel.split("/")));
      if (stats.isSymbolicLink() || !stats.isFile()) missingBuildOutputs.push(rel);
    } catch {
      missingBuildOutputs.push(rel);
    }
  }
  if (missingBuildOutputs.length > 0) {
    throw new Error(
      `Missing required build output(s) in ${sourceDir}: ${missingBuildOutputs.join(", ")}. Run "npm run build" first and retry.`,
    );
  }

  const { absolutePath: pluginJsonPath, stats: pluginJsonStats } = assertRegularSourceFile(
    sourceDir,
    "plugin.json",
  );
  if (pluginJsonStats.size > MAX_PLUGIN_JSON_BYTES) {
    throw new Error(
      `plugin.json exceeds the ${MAX_PLUGIN_JSON_BYTES}-byte (32 KiB) limit (${pluginJsonStats.size} bytes)`,
    );
  }
  let pluginJson;
  try {
    pluginJson = JSON.parse(readFileSync(pluginJsonPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Failed to parse plugin.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isPlainObject(pluginJson)) {
    throw new Error("plugin.json must contain a JSON object");
  }
  if (pluginJson.name !== PLUGIN_ID) {
    throw new Error(
      `plugin.json name must be "${PLUGIN_ID}" (found ${JSON.stringify(pluginJson.name)})`,
    );
  }
  resolveLogoPath(sourceDir, pluginJson);

  const { parsed: sourcePackageJson } = readJsonFile(sourceDir, "package.json");
  const { parsed: hooksTemplate } = readJsonFile(sourceDir, "hooks.json");
  const { parsed: mcpTemplate } = readJsonFile(sourceDir, "mcp_config.json");
  const { parsed: sidecarTemplate } = readJsonFile(sourceDir, "sidecars/panel/sidecar.json");

  const hookEntryPath = join(installDir, "dist", "hooks", "entry.js");
  const pinnedHooks = pinHooksTemplate(hooksTemplate, nodePath, hookEntryPath);
  const pinnedMcp = pinMcpTemplate(mcpTemplate, nodePath);
  const pinnedSidecar = pinSidecarTemplate(sidecarTemplate, nodePath);
  const runtimePackageJson = buildRuntimePackageJson(sourcePackageJson);

  const sourceFilesToCopy = ["plugin.json", "LICENSE"];
  const readmeStats = tryLstat(join(sourceDir, "README.md"));
  if (readmeStats) {
    if (readmeStats.isSymbolicLink() || !readmeStats.isFile()) {
      throw new Error(`README.md must be a regular file: ${join(sourceDir, "README.md")}`);
    }
    sourceFilesToCopy.push("README.md");
  }
  if (tryLstat(join(sourceDir, "assets"))) {
    sourceFilesToCopy.push(...inspectSourceTree(sourceDir, "assets"));
  }
  sourceFilesToCopy.push(...inspectSourceTree(sourceDir, "rules"));
  sourceFilesToCopy.push(...inspectSourceTree(sourceDir, "dist"));
  sourceFilesToCopy.push("sidecars/panel/main.mjs");
  const copiedRelativeFiles = [...new Set(sourceFilesToCopy)].sort();

  const generatedRelativeFiles = [
    "hooks.json",
    "mcp_config.json",
    "package.json",
    "sidecars/panel/sidecar.json",
  ];
  const plannedFiles = [...new Set([...copiedRelativeFiles, ...generatedRelativeFiles])].sort();

  const version =
    typeof pluginJson.version === "string" && pluginJson.version.trim()
      ? pluginJson.version.trim()
      : runtimePackageJson.version;
  const warnings = [];
  const wslHint = buildWslHint(nodePath);
  if (wslHint) warnings.push(wslHint);
  const instructions = buildInstructions({
    dryRun,
    installDir,
    dataDir,
    nodePath,
    wslHint,
  });

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      pluginId: PLUGIN_ID,
      version,
      sourceDir,
      installDir,
      dataDir,
      nodePath,
      files: plannedFiles,
      warnings,
      wslHint,
      instructions,
    };
  }

  mkdirSync(pluginsRoot, { recursive: true });
  assertSafeDirectoryTarget(pluginsRoot, installDir, "install plugin");

  const token = `${process.pid}-${randomBytes(4).toString("hex")}`;
  const stagingDir = join(pluginsRoot, `.${PLUGIN_ID}.staging-${token}`);
  let backupDir = null;
  try {
    mkdirSync(stagingDir);
    for (const rel of copiedRelativeFiles) {
      const destination = join(stagingDir, ...rel.split("/"));
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(join(sourceDir, ...rel.split("/")), destination);
    }
    writeJsonFile(join(stagingDir, "hooks.json"), pinnedHooks);
    writeJsonFile(join(stagingDir, "mcp_config.json"), pinnedMcp);
    writeJsonFile(join(stagingDir, "package.json"), runtimePackageJson);
    writeJsonFile(join(stagingDir, "sidecars", "panel", "sidecar.json"), pinnedSidecar);
    verifyStagedBundle(stagingDir);

    assertSafeDirectoryTarget(pluginsRoot, installDir, "install plugin");
    let syncedInPlace = false;
    if (tryLstat(installDir)) {
      backupDir = join(pluginsRoot, `.${PLUGIN_ID}.backup-${token}`);
      try {
        renameSync(installDir, backupDir);
      } catch (error) {
        backupDir = null;
        if (process.platform === "win32" && isBusyRenameError(error)) {
          syncDirectoryInPlace(stagingDir, installDir, plannedFiles);
          syncedInPlace = true;
          warnings.push(
            "Updated plugin files in place because the install directory was locked by a running process (e.g. Sidecar). Reload or toggle the plugin if needed to pick up updated runtime code.",
          );
        } else {
          throw error;
        }
      }
    }
    if (syncedInPlace) {
      rmSync(stagingDir, { recursive: true, force: true });
    } else {
      try {
        renameSync(stagingDir, installDir);
      } catch (error) {
        if (backupDir && !tryLstat(installDir) && tryLstat(backupDir)) {
          renameSync(backupDir, installDir);
          backupDir = null;
        }
        throw error;
      }
      if (backupDir) {
        try {
          rmSync(backupDir, { recursive: true, force: true });
        } catch {
          warnings.push(`Installed successfully, but failed to remove backup directory: ${backupDir}`);
        }
        backupDir = null;
      }
    }
  } catch (error) {
    if (backupDir) {
      try {
        if (!tryLstat(installDir) && tryLstat(backupDir)) {
          renameSync(backupDir, installDir);
        }
      } catch {
        // Preserve the original installation error.
      }
    }
    try {
      if (tryLstat(stagingDir)) rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Preserve the original installation error.
    }
    throw error;
  }

  assertSafeDirectoryTarget(dataRoot, dataDir, "prepare plugin data");
  mkdirSync(dataDir, { recursive: true });

  return {
    ok: true,
    dryRun: false,
    pluginId: PLUGIN_ID,
    version,
    sourceDir,
    installDir,
    dataDir,
    nodePath,
    files: plannedFiles,
    warnings,
    wslHint,
    instructions,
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
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--json") json = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--home") {
      opts.home = readValue(index, "--home");
      index += 1;
    } else if (arg.startsWith("--home=")) {
      const value = arg.slice("--home=".length).trim();
      if (!value) throw new Error("Missing value for --home");
      opts.home = value;
    } else if (arg === "--node") {
      opts.nodePath = readValue(index, "--node");
      index += 1;
    } else if (arg.startsWith("--node=")) {
      const value = arg.slice("--node=".length).trim();
      if (!value) throw new Error("Missing value for --node");
      opts.nodePath = value;
    } else if (arg === "--source") {
      opts.source = readValue(index, "--source");
      index += 1;
    } else if (arg.startsWith("--source=")) {
      const value = arg.slice("--source=".length).trim();
      if (!value) throw new Error("Missing value for --source");
      opts.source = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { opts, json, help };
}

function formatHumanOutput(result) {
  const lines = [...result.instructions];
  if (result.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of result.warnings) lines.push(`  - ${warning}`);
  }
  if (result.dryRun) {
    lines.push("", `Planned files (${result.files.length}):`);
    for (const file of result.files) lines.push(`  - ${file}`);
  } else {
    lines.push("", `Installed files: ${result.files.length}`);
  }
  return lines.join("\n");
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
    console.error(`install-plugin: ${message}\n\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  if (parsed.help) {
    console.log(USAGE);
    return;
  }
  try {
    const result = await installPlugin(parsed.opts);
    if (parsed.json) console.log(JSON.stringify(result, null, 2));
    else console.log(formatHumanOutput(result));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.json) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    else console.error(`Install failed: ${message}`);
    process.exitCode = 1;
  }
}

if (isDirectExecution()) {
  await runCli();
}

export { installPlugin };
