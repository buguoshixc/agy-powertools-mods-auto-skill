import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { installPlugin } from "../scripts/install.mjs";
import {
  UninstallLockedError,
  formatUninstallError,
  runCli,
  uninstallPlugin,
} from "../scripts/uninstall.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(testDir, "..");
const PLUGIN_ID = "agy-powertools-mods-auto-skill";
const tempRoot = mkdtempSync(join(tmpdir(), "agy-auto-skill-install-"));

after(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

let sequence = 0;

function nextTempPath(label) {
  sequence += 1;
  return join(tempRoot, `${label}-${sequence}`);
}

function createSeededHome(label) {
  const home = nextTempPath(label);
  const configDir = join(home, ".gemini", "config");
  const pluginsRoot = join(configDir, "plugins");
  const siblingDir = join(pluginsRoot, "agy-powertools");
  mkdirSync(siblingDir, { recursive: true });

  const markerPath = join(siblingDir, "marker.txt");
  const markerBytes = Buffer.concat([
    Buffer.from("sibling plugin marker - do not touch\n", "utf8"),
    Buffer.from([0x00, 0x01, 0x7f, 0xff]),
  ]);
  writeFileSync(markerPath, markerBytes);

  const configPath = join(configDir, "config.json");
  const configBytes = Buffer.from(
    `${JSON.stringify({ theme: "dark", mcpServers: {}, note: "existing host config" }, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(configPath, configBytes);

  return {
    home,
    configDir,
    pluginsRoot,
    siblingDir,
    markerPath,
    markerBytes,
    configPath,
    configBytes,
    installDir: join(pluginsRoot, PLUGIN_ID),
    dataDir: join(home, ".gemini", "antigravity", "plugin_data", PLUGIN_ID),
  };
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function assertRegularFile(filePath) {
  const stats = lstatSync(filePath);
  assert.equal(stats.isSymbolicLink(), false, `${filePath} must not be a symlink`);
  assert.equal(stats.isFile(), true, `${filePath} must be a regular file`);
  return stats;
}

function snapshotDirectory(directory) {
  const snapshot = new Map();
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const rel = relative(directory, fullPath).split(sep).join("/");
        snapshot.set(rel, readFileSync(fullPath));
      } else {
        const rel = relative(directory, fullPath).split(sep).join("/");
        snapshot.set(rel, `non-file:${entry.isSymbolicLink() ? "symlink" : "other"}`);
      }
    }
  };
  walk(directory);
  return snapshot;
}

function assertProtectedFilesUntouched(seeded) {
  assert.equal(Buffer.compare(readFileSync(seeded.markerPath), seeded.markerBytes), 0);
  assert.equal(Buffer.compare(readFileSync(seeded.configPath), seeded.configBytes), 0);
  assert.deepEqual(readdirSync(seeded.siblingDir), ["marker.txt"]);
}

function assertPinnedHookCommand(command, pinnedNode, installDir, eventName) {
  const entryPath = join(installDir, "dist", "hooks", "entry.js");
  assert.equal(typeof command, "string");
  assert.ok(command.startsWith(`"${pinnedNode}"`), `hook command should start with quoted pinned node: ${command}`);
  assert.ok(command.includes(entryPath), `hook command should include absolute entry path: ${command}`);
  assert.equal(command.includes("./dist/hooks/entry.js"), false);
  assert.match(command, new RegExp(` ${eventName}$`));
}

function assertInstalledBundle(seeded, result, pinnedNode) {
  assert.equal(result.ok, true);
  assert.equal(result.dryRun, false);
  assert.equal(result.pluginId, PLUGIN_ID);
  assert.equal(result.installDir, seeded.installDir);
  assert.equal(result.dataDir, seeded.dataDir);
  assert.equal(result.nodePath, pinnedNode);
  assert.ok(Array.isArray(result.instructions) && result.instructions.length > 0);
  assert.equal(existsSync(seeded.installDir), true);
  assert.equal(existsSync(seeded.dataDir), true);
  const dataStats = lstatSync(seeded.dataDir);
  assert.equal(dataStats.isDirectory(), true);

  // plugin.json: regular file <= 32 KiB, byte-identical copy of source manifest.
  const installedPluginJsonPath = join(seeded.installDir, "plugin.json");
  const pluginStats = assertRegularFile(installedPluginJsonPath);
  assert.ok(pluginStats.size <= 32 * 1024, `installed plugin.json is ${pluginStats.size} bytes`);
  assert.equal(
    Buffer.compare(
      readFileSync(installedPluginJsonPath),
      readFileSync(join(projectRoot, "plugin.json")),
    ),
    0,
  );
  const pluginJson = readJson(installedPluginJsonPath);
  assert.equal(pluginJson.name, PLUGIN_ID);

  // rules/AGENTS.md: regular file <= 2 KiB, byte-identical copy of source rules file.
  const installedRulesAgentsPath = join(seeded.installDir, "rules", "AGENTS.md");
  const rulesStats = assertRegularFile(installedRulesAgentsPath);
  assert.ok(rulesStats.size > 0 && rulesStats.size <= 2048, `installed rules/AGENTS.md is ${rulesStats.size} bytes`);
  assert.equal(
    Buffer.compare(
      readFileSync(installedRulesAgentsPath),
      readFileSync(join(projectRoot, "rules", "AGENTS.md")),
    ),
    0,
  );

  // Required compiled outputs and sidecar launcher.
  for (const rel of [
    "dist/hooks/entry.js",
    "dist/mcp/server.js",
    "dist/sidecar/server.js",
    "dist/sidecar/ui/index.html",
    "dist/sidecar/ui/app.js",
    "dist/sidecar/ui/styles.css",
    "sidecars/panel/main.mjs",
    "rules/AGENTS.md",
    "LICENSE",
    "README.md",
    "assets/logo.svg",
  ]) {
    assertRegularFile(join(seeded.installDir, ...rel.split("/")));
  }
  const installedMain = join(seeded.installDir, "sidecars", "panel", "main.mjs");
  const importedServer = resolve(dirname(installedMain), "../../dist/sidecar/server.js");
  assert.equal(existsSync(importedServer), true, "installed main.mjs relative import must resolve");

  // Minimal runtime package.json.
  const pkg = readJson(join(seeded.installDir, "package.json"));
  assert.equal(pkg.type, "module");
  assert.equal(pkg.private, true);
  assert.equal(Object.prototype.hasOwnProperty.call(pkg, "devDependencies"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(pkg, "dependencies"), false);
  assert.deepEqual(Object.keys(pkg).sort(), ["engines", "name", "private", "type", "version"]);
  assert.equal(pkg.name, PLUGIN_ID);
  assert.equal(pkg.version, pluginJson.version);
  assert.match(pkg.engines.node, /^>=\s*22\.13/);

  // hooks.json pinned commands.
  const hooks = readJson(join(seeded.installDir, "hooks.json"));
  const capture = hooks[`${PLUGIN_ID}/capture`] ?? Object.values(hooks)[0];
  assert.ok(capture);
  assert.equal(capture.enabled, true);
  assert.equal(capture.PostToolUse[0].matcher, "*");
  const postHook = capture.PostToolUse[0].hooks[0];
  const stopHook = capture.Stop[0];
  assertPinnedHookCommand(postHook.command, pinnedNode, seeded.installDir, "PostToolUse");
  assertPinnedHookCommand(stopHook.command, pinnedNode, seeded.installDir, "Stop");
  assert.equal(postHook.type, "command");
  assert.equal(stopHook.type, "command");
  assert.ok(postHook.timeout > 0 && postHook.timeout <= 10);
  assert.ok(stopHook.timeout > 0 && stopHook.timeout <= 10);

  // mcp_config.json pinned command, preserved placeholders and env.
  const mcp = readJson(join(seeded.installDir, "mcp_config.json"));
  const server = mcp.mcpServers?.["auto-skill"];
  assert.ok(server);
  assert.equal(server.command, pinnedNode);
  assert.ok(Array.isArray(server.args));
  assert.ok(server.args.some((arg) => arg.includes("${PLUGIN_ROOT}")));
  assert.ok(server.args.some((arg) => arg.includes("${PLUGIN_DATA}")));
  assert.ok(server.args.some((arg) => arg.includes("dist/mcp/server.js")));
  assert.equal(server.env?.NODE_USE_ENV_PROXY, "0");

  // sidecars/panel/sidecar.json pinned command, preserved fields.
  const sidecar = readJson(join(seeded.installDir, "sidecars", "panel", "sidecar.json"));
  assert.equal(sidecar.command, pinnedNode);
  assert.deepEqual(sidecar.args, ["main.mjs"]);
  assert.equal(sidecar.env?.NODE_USE_ENV_PROXY, "0");
  assert.equal(sidecar.restart_policy, "always");
  assert.equal(sidecar.has_web_ui, true);
  assert.equal(sidecar.agent_permissions?.allows_user_interactions, false);
  assert.equal(sidecar.ui_config?.views?.[0]?.entrypoint, "SIDECAR_UI_ENTRYPOINT_AUX_PANE");
}

function runScriptCli(scriptRelativePath, args) {
  const ioDir = nextTempPath("cli-io");
  mkdirSync(ioDir, { recursive: true });
  const inputPath = join(ioDir, "stdin.txt");
  const outputPath = join(ioDir, "stdout.txt");
  const errorPath = join(ioDir, "stderr.txt");
  writeFileSync(inputPath, "", "utf8");
  const inputFd = openSync(inputPath, "r");
  const outputFd = openSync(outputPath, "w");
  const errorFd = openSync(errorPath, "w");
  try {
    // File-backed stdio avoids pipe creation restrictions in sandboxed test runners.
    const result = spawnSync(process.execPath, [join(projectRoot, scriptRelativePath), ...args], {
      stdio: [inputFd, outputFd, errorFd],
      cwd: projectRoot,
    });
    return {
      status: result.status,
      signal: result.signal,
      error: result.error,
      stdout: readFileSync(outputPath, "utf8"),
      stderr: readFileSync(errorPath, "utf8"),
    };
  } finally {
    closeSync(inputFd);
    closeSync(outputFd);
    closeSync(errorFd);
  }
}

const pinnedNode = join(
  tempRoot,
  "Custom Node Runtime",
  process.platform === "win32" ? "node.exe" : "bin/node",
);

describe("installPlugin", () => {
  test("installs cleanly, is idempotent, pins Node paths, and leaves sibling files untouched", async () => {
    const seeded = createSeededHome("install");
    const first = await installPlugin({ home: seeded.home, nodePath: pinnedNode });
    assertInstalledBundle(seeded, first, pinnedNode);
    assertProtectedFilesUntouched(seeded);
    assert.deepEqual(
      readdirSync(seeded.pluginsRoot).sort(),
      [PLUGIN_ID, "agy-powertools"].sort(),
      "plugins root should contain only the installed plugin and the pre-existing sibling",
    );

    const firstSnapshot = snapshotDirectory(seeded.installDir);
    assert.ok(firstSnapshot.has("plugin.json"));
    assert.ok(firstSnapshot.has("hooks.json"));
    assert.ok(firstSnapshot.has("mcp_config.json"));
    assert.ok(firstSnapshot.has("package.json"));
    assert.ok(firstSnapshot.has("rules/AGENTS.md"));
    assert.ok(firstSnapshot.has("sidecars/panel/sidecar.json"));
    assert.ok(firstSnapshot.has("dist/hooks/entry.js"));
    assert.ok(firstSnapshot.has("dist/sidecar/ui/index.html"));

    // A stale file from an older install must be removed by a clean re-install.
    writeFileSync(join(seeded.installDir, "stale-from-old-install.txt"), "stale", "utf8");

    const second = await installPlugin({ home: seeded.home, nodePath: pinnedNode });
    assertInstalledBundle(seeded, second, pinnedNode);
    assert.equal(existsSync(join(seeded.installDir, "stale-from-old-install.txt")), false);
    assertProtectedFilesUntouched(seeded);
    assert.deepEqual(
      readdirSync(seeded.pluginsRoot).sort(),
      [PLUGIN_ID, "agy-powertools"].sort(),
      "idempotent re-install must not leave staging or backup directories behind",
    );

    const secondSnapshot = snapshotDirectory(seeded.installDir);
    assert.deepEqual([...secondSnapshot.keys()].sort(), [...firstSnapshot.keys()].sort());
    for (const [rel, content] of firstSnapshot) {
      const nextContent = secondSnapshot.get(rel);
      assert.ok(Buffer.isBuffer(content) && Buffer.isBuffer(nextContent), `${rel} should be a file`);
      assert.equal(Buffer.compare(content, nextContent), 0, `${rel} should be identical after re-install`);
    }
  });

  test("dryRun validates and reports the plan without creating files or directories", async () => {
    const seeded = createSeededHome("install-dryrun");
    const result = await installPlugin({
      home: seeded.home,
      nodePath: pinnedNode,
      dryRun: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.dryRun, true);
    assert.equal(result.installDir, seeded.installDir);
    assert.equal(result.dataDir, seeded.dataDir);
    assert.equal(result.nodePath, pinnedNode);
    assert.equal(existsSync(seeded.installDir), false);
    assert.equal(existsSync(seeded.dataDir), false);
    assert.equal(
      existsSync(join(seeded.home, ".gemini", "antigravity")),
      false,
      "dryRun must not create the plugin_data parent directory",
    );
    assert.ok(result.files.includes("plugin.json"));
    assert.ok(result.files.includes("hooks.json"));
    assert.ok(result.files.includes("mcp_config.json"));
    assert.ok(result.files.includes("package.json"));
    assert.ok(result.files.includes("rules/AGENTS.md"));
    assert.ok(result.files.includes("sidecars/panel/sidecar.json"));
    assert.ok(result.files.includes("dist/hooks/entry.js"));
    assert.ok(result.files.includes("dist/sidecar/ui/index.html"));
    assertProtectedFilesUntouched(seeded);
  });

  test("fails with a clear npm run build hint when compiled outputs are missing", async () => {
    const seeded = createSeededHome("install-missing-dist");
    const fakeSource = nextTempPath("fake-source");
    mkdirSync(join(fakeSource, "sidecars", "panel"), { recursive: true });
    mkdirSync(join(fakeSource, "assets"), { recursive: true });
    mkdirSync(join(fakeSource, "rules"), { recursive: true });
    for (const rel of [
      "plugin.json",
      "hooks.json",
      "mcp_config.json",
      "rules/AGENTS.md",
      "LICENSE",
      "package.json",
      "sidecars/panel/main.mjs",
      "sidecars/panel/sidecar.json",
      "assets/logo.svg",
    ]) {
      copyFileSync(
        join(projectRoot, ...rel.split("/")),
        join(fakeSource, ...rel.split("/")),
      );
    }
    await assert.rejects(
      () => installPlugin({ home: seeded.home, source: fakeSource, nodePath: pinnedNode }),
      /npm run build/i,
    );
    assert.equal(existsSync(seeded.installDir), false);
    assert.equal(existsSync(seeded.dataDir), false);
    assertProtectedFilesUntouched(seeded);
  });
});

describe("uninstallPlugin", () => {
  test("removes only the plugin directory and preserves plugin data and sibling files", async () => {
    const seeded = createSeededHome("uninstall");
    await installPlugin({ home: seeded.home, nodePath: pinnedNode });
    const sentinelPath = join(seeded.dataDir, "auto-skill.db");
    const sentinelBytes = Buffer.from("preserved local memory bytes\n", "utf8");
    writeFileSync(sentinelPath, sentinelBytes);
    mkdirSync(join(seeded.dataDir, "spool"), { recursive: true });
    writeFileSync(join(seeded.dataDir, "spool", "events.jsonl"), "{}\n", "utf8");

    const dryRun = await uninstallPlugin({ home: seeded.home, dryRun: true });
    assert.equal(dryRun.ok, true);
    assert.equal(dryRun.dryRun, true);
    assert.equal(dryRun.pluginRemoved, false);
    assert.equal(dryRun.wouldRemovePlugin, true);
    assert.equal(dryRun.dataRemoved, false);
    assert.equal(existsSync(seeded.installDir), true);
    assert.equal(existsSync(sentinelPath), true);

    const result = await uninstallPlugin({ home: seeded.home });
    assert.equal(result.ok, true);
    assert.equal(result.dryRun, false);
    assert.equal(result.pluginExisted, true);
    assert.equal(result.pluginRemoved, true);
    assert.equal(result.dataExisted, true);
    assert.equal(result.dataRemoved, false);
    assert.equal(result.dataPreserved, true);
    assert.equal(result.purgedData, false);
    assert.equal(existsSync(seeded.installDir), false);
    assert.equal(existsSync(seeded.dataDir), true);
    assert.equal(Buffer.compare(readFileSync(sentinelPath), sentinelBytes), 0);
    assert.equal(existsSync(join(seeded.dataDir, "spool", "events.jsonl")), true);
    assertProtectedFilesUntouched(seeded);
    assert.deepEqual(readdirSync(seeded.pluginsRoot), ["agy-powertools"]);

    // Removing again is a harmless no-op that still preserves data.
    const again = await uninstallPlugin({ home: seeded.home });
    assert.equal(again.ok, true);
    assert.equal(again.pluginExisted, false);
    assert.equal(again.pluginRemoved, false);
    assert.equal(again.dataPreserved, true);
    assert.equal(existsSync(seeded.dataDir), true);
    assertProtectedFilesUntouched(seeded);
  });

  test("purgeData also removes the plugin data directory while leaving sibling files untouched", async () => {
    const seeded = createSeededHome("uninstall-purge");
    await installPlugin({ home: seeded.home, nodePath: pinnedNode });
    writeFileSync(join(seeded.dataDir, "sentinel.txt"), "remove me", "utf8");

    const dryRun = await uninstallPlugin({
      home: seeded.home,
      purgeData: true,
      dryRun: true,
    });
    assert.equal(dryRun.ok, true);
    assert.equal(dryRun.dryRun, true);
    assert.equal(dryRun.pluginRemoved, false);
    assert.equal(dryRun.dataRemoved, false);
    assert.equal(dryRun.wouldRemovePlugin, true);
    assert.equal(dryRun.wouldRemoveData, true);
    assert.equal(existsSync(seeded.installDir), true);
    assert.equal(existsSync(seeded.dataDir), true);

    const result = await uninstallPlugin({ home: seeded.home, purgeData: true });
    assert.equal(result.ok, true);
    assert.equal(result.pluginExisted, true);
    assert.equal(result.pluginRemoved, true);
    assert.equal(result.dataExisted, true);
    assert.equal(result.dataRemoved, true);
    assert.equal(result.dataPreserved, false);
    assert.equal(result.purgedData, true);
    assert.equal(existsSync(seeded.installDir), false);
    assert.equal(existsSync(seeded.dataDir), false);
    assertProtectedFilesUntouched(seeded);
    assert.deepEqual(readdirSync(seeded.pluginsRoot), ["agy-powertools"]);
  });

  test("rejects with UninstallLockedError when pluginDir removal fails with EBUSY", async () => {
    const seeded = createSeededHome("uninstall-locked-plugin");
    await installPlugin({ home: seeded.home, nodePath: pinnedNode });

    const busyError = Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    let capturedError;
    await assert.rejects(
      () =>
        uninstallPlugin({
          home: seeded.home,
          removeDir: () => {
            throw busyError;
          },
        }),
      (err) => {
        capturedError = err;
        return err instanceof UninstallLockedError;
      },
    );

    assert.equal(capturedError.locked, true);
    assert.equal(capturedError.code, "EBUSY");
    assert.equal(capturedError.target, "plugin");
    assert.equal(capturedError.targetPath, seeded.installDir);
    assert.equal(capturedError.pluginId, PLUGIN_ID);
    assert.equal(capturedError.pluginRemoved, false);
    assert.equal(capturedError.dataRemoved, false);
    assert.match(capturedError.message, /Sidecar\/MCP/i);
    assert.match(capturedError.message, /无法删除/);
    assert.ok(capturedError.hint.includes("Customizations -> Plugins"));
    assert.ok(capturedError.hint.includes("Auto-Skill (Powertools Mod)"));
    assert.ok(capturedError.hint.includes("npm run uninstall:plugin"));
    assert.equal(capturedError.hint.includes("--purge-data"), false);
    assert.equal(existsSync(seeded.installDir), true);
    assert.equal(existsSync(seeded.dataDir), true);
    assertProtectedFilesUntouched(seeded);
  });

  test("rejects with UninstallLockedError when dataDir removal fails with EPERM or EACCES under purgeData", async () => {
    for (const code of ["EPERM", "EACCES"]) {
      const seeded = createSeededHome(`uninstall-locked-data-${code.toLowerCase()}`);
      await installPlugin({ home: seeded.home, nodePath: pinnedNode });
      writeFileSync(join(seeded.dataDir, "auto-skill.db"), "locked db", "utf8");

      let capturedError;
      await assert.rejects(
        () =>
          uninstallPlugin({
            home: seeded.home,
            purgeData: true,
            removeDir: (target) => {
              if (target === seeded.installDir) {
                rmSync(target, { recursive: true, force: true });
                return;
              }
              throw Object.assign(new Error(`${code}: operation not permitted`), { code });
            },
          }),
        (err) => {
          capturedError = err;
          return err instanceof UninstallLockedError;
        },
      );

      assert.equal(capturedError.locked, true);
      assert.equal(capturedError.code, code);
      assert.equal(capturedError.target, "data");
      assert.equal(capturedError.targetPath, seeded.dataDir);
      assert.equal(capturedError.pluginId, PLUGIN_ID);
      assert.equal(capturedError.pluginRemoved, true);
      assert.equal(capturedError.dataRemoved, false);
      assert.ok(capturedError.hint.includes("Customizations -> Plugins"));
      assert.ok(capturedError.hint.includes("Auto-Skill (Powertools Mod)"));
      assert.ok(capturedError.hint.includes("npm run uninstall:plugin -- --purge-data"));
      assert.equal(existsSync(seeded.installDir), false);
      assert.equal(existsSync(seeded.dataDir), true);
      assertProtectedFilesUntouched(seeded);
    }
  });
});

describe("CLI invocation", () => {
  test("install.mjs supports --home, --node, --dry-run, and --json", () => {
    const seeded = createSeededHome("cli-install");
    const run = runScriptCli("scripts/install.mjs", [
      "--home",
      seeded.home,
      "--node",
      pinnedNode,
      "--dry-run",
      "--json",
    ]);
    assert.equal(run.error, undefined);
    assert.equal(run.signal, null);
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.nodePath, pinnedNode);
    assert.equal(parsed.installDir, seeded.installDir);
    assert.equal(existsSync(seeded.installDir), false);
    assert.equal(existsSync(seeded.dataDir), false);
    assertProtectedFilesUntouched(seeded);
  });

  test("uninstall.mjs supports --home, --purge-data, and --json", async () => {
    const seeded = createSeededHome("cli-uninstall");
    await installPlugin({ home: seeded.home, nodePath: pinnedNode });
    writeFileSync(join(seeded.dataDir, "sentinel.txt"), "remove me", "utf8");

    const run = runScriptCli("scripts/uninstall.mjs", [
      "--home",
      seeded.home,
      "--purge-data",
      "--json",
    ]);
    assert.equal(run.error, undefined);
    assert.equal(run.signal, null);
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.pluginRemoved, true);
    assert.equal(parsed.dataRemoved, true);
    assert.equal(parsed.purgedData, true);
    assert.equal(existsSync(seeded.installDir), false);
    assert.equal(existsSync(seeded.dataDir), false);
    assertProtectedFilesUntouched(seeded);
  });

  test("uninstall.mjs CLI formats locked directory errors for --json and human output with exit code 1", async () => {
    const seeded = createSeededHome("cli-uninstall-locked");
    await installPlugin({ home: seeded.home, nodePath: pinnedNode });
    const throwEbusy = () => {
      throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    };

    const jsonStdout = [];
    const jsonStderr = [];
    let jsonExitCode = 0;
    const jsonCode = await runCli(["--home", seeded.home, "--json"], {
      removeDir: throwEbusy,
      stdout: (line) => jsonStdout.push(line),
      stderr: (line) => jsonStderr.push(line),
      setExitCode: (code) => {
        jsonExitCode = code;
      },
    });
    assert.equal(jsonCode, 1);
    assert.equal(jsonExitCode, 1);
    assert.deepEqual(jsonStderr, []);
    const payload = JSON.parse(jsonStdout.join("\n"));
    assert.equal(payload.ok, false);
    assert.equal(payload.locked, true);
    assert.equal(payload.code, "EBUSY");
    assert.equal(payload.target, "plugin");
    assert.equal(payload.targetPath, seeded.installDir);
    assert.equal(payload.pluginId, PLUGIN_ID);
    assert.equal(payload.pluginRemoved, false);
    assert.equal(payload.dataRemoved, false);
    assert.equal(typeof payload.error, "string");
    assert.ok(payload.hint.includes("Customizations -> Plugins"));
    assert.ok(payload.hint.includes("Auto-Skill (Powertools Mod)"));

    const humanStdout = [];
    const humanStderr = [];
    let humanExitCode = 0;
    const humanCode = await runCli(["--home", seeded.home], {
      removeDir: throwEbusy,
      stdout: (line) => humanStdout.push(line),
      stderr: (line) => humanStderr.push(line),
      setExitCode: (code) => {
        humanExitCode = code;
      },
    });
    assert.equal(humanCode, 1);
    assert.equal(humanExitCode, 1);
    assert.deepEqual(humanStdout, []);
    const errText = humanStderr.join("\n");
    assert.ok(errText.includes("EBUSY"));
    assert.ok(errText.includes("Customizations -> Plugins"));
    assert.ok(errText.includes("Auto-Skill (Powertools Mod)"));
    assert.ok(errText.includes("npm run uninstall:plugin"));
    assert.equal(/\n\s+at\s+/.test(errText), false, "human error output must not contain a raw stack trace");

    const sampleErr = new UninstallLockedError({
      code: "EACCES",
      target: "data",
      targetPath: seeded.dataDir,
      pluginId: PLUGIN_ID,
      pluginRemoved: true,
      dataRemoved: false,
      purgeData: true,
    });
    const formattedJson = JSON.parse(formatUninstallError(sampleErr, { json: true }));
    assert.equal(formattedJson.ok, false);
    assert.equal(formattedJson.locked, true);
    assert.equal(formattedJson.code, "EACCES");
    assert.equal(formattedJson.target, "data");
    assert.equal(formattedJson.pluginRemoved, true);
    assert.equal(formattedJson.dataRemoved, false);
    assert.ok(formattedJson.hint.includes("--purge-data"));

    const formattedHuman = formatUninstallError(sampleErr, { json: false });
    assert.ok(formattedHuman.includes("EACCES"));
    assert.ok(formattedHuman.includes("--purge-data"));
    assert.equal(/\n\s+at\s+/.test(formattedHuman), false);
    assertProtectedFilesUntouched(seeded);
  });
});
