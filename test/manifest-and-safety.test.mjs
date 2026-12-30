import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { PLUGIN_VERSION, isForbiddenTargetPath } from "../dist/index.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(testDir, "..");
const PLUGIN_ID = "agy-powertools-mods-auto-skill";
const MAX_PLUGIN_JSON_BYTES = 32 * 1024;
const ALLOWED_PLUGIN_FIELDS = new Set([
  "name",
  "displayName",
  "version",
  "author",
  "description",
  "logo",
  "suggestedPrompts",
  "homepage",
  "repository",
  "disabled",
]);

function toPosixRelative(filePath) {
  return relative(projectRoot, filePath).split(sep).join("/");
}

function readJsonAt(relativePath) {
  const filePath = join(projectRoot, ...relativePath.split("/"));
  const stats = lstatSync(filePath);
  assert.equal(stats.isSymbolicLink(), false, `${relativePath} must not be a symlink`);
  assert.equal(stats.isFile(), true, `${relativePath} must be a regular file`);
  return { filePath, stats, data: JSON.parse(readFileSync(filePath, "utf8")) };
}

function listFilesRecursive(directory) {
  const files = [];
  const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(fullPath));
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      files.push(fullPath);
    }
  }
  return files;
}

function isNodeVersionAtLeast_22_13(versionRange) {
  const match = /^>=\s*(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(versionRange ?? "").trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 22 || (major === 22 && minor >= 13);
}

describe("manifest: plugin.json", () => {
  test("is a regular file <= 32 KiB with allowed Antigravity fields and valid name", () => {
    const { filePath, stats, data } = readJsonAt("plugin.json");
    assert.ok(stats.size <= MAX_PLUGIN_JSON_BYTES, `plugin.json is ${stats.size} bytes`);
    assert.equal(
      stats.size,
      Buffer.byteLength(readFileSync(filePath, "utf8"), "utf8"),
      "plugin.json size check should use the on-disk bytes",
    );
    assert.match(data.name, /^agy-powertools-mods-[a-z0-9][a-z0-9-]{0,47}$/);
    assert.equal(data.name, PLUGIN_ID);
    const pkgData = readJsonAt("package.json").data;
    assert.equal(data.version, pkgData.version, "plugin.json version must match package.json");
    assert.equal(data.version, PLUGIN_VERSION, "plugin.json version must match PLUGIN_VERSION");

    for (const key of Object.keys(data)) {
      assert.ok(ALLOWED_PLUGIN_FIELDS.has(key), `unexpected top-level field in plugin.json: ${key}`);
    }
    for (const required of ["name", "displayName", "version", "description", "logo"]) {
      assert.equal(typeof data[required], "string", `plugin.json ${required} must be a string`);
      assert.ok(data[required].trim().length > 0, `plugin.json ${required} must be non-empty`);
    }

    assert.equal(typeof data.logo, "string");
    assert.equal(isAbsolute(data.logo), false, "plugin.json logo must be a relative path");
    const logoPath = resolve(projectRoot, data.logo);
    const logoRelative = relative(projectRoot, logoPath);
    assert.ok(
      logoRelative &&
        logoRelative !== ".." &&
        !logoRelative.startsWith(`..${sep}`) &&
        !isAbsolute(logoRelative),
      "plugin.json logo must stay inside the plugin root",
    );
    assert.equal(existsSync(logoPath), true, `logo file must exist: ${data.logo}`);
    const logoStats = lstatSync(logoPath);
    assert.equal(logoStats.isSymbolicLink(), false);
    assert.equal(logoStats.isFile(), true);
    assert.ok(logoStats.size > 0, "logo file must not be empty");

    assert.ok(Array.isArray(data.suggestedPrompts), "suggestedPrompts must be an array");
    assert.ok(
      data.suggestedPrompts.length <= 3,
      `suggestedPrompts must contain at most 3 entries (found ${data.suggestedPrompts.length})`,
    );
    for (const prompt of data.suggestedPrompts) {
      assert.equal(typeof prompt, "string");
      assert.ok(prompt.trim().length > 0);
    }
  });
});

describe("manifest: hooks.json", () => {
  test("registers PostToolUse matcher groups and flat Stop hooks with timeouts <= 10", () => {
    assert.equal(existsSync(join(projectRoot, "hooks.json")), true, "hooks.json must live at plugin root");
    const { data } = readJsonAt("hooks.json");
    assert.ok(data && typeof data === "object" && !Array.isArray(data));

    const captureEntry = data[PLUGIN_ID] ?? Object.values(data)[0];
    assert.ok(captureEntry && typeof captureEntry === "object", "hooks.json must define a hook entry");
    assert.equal(captureEntry.enabled, true);

    assert.ok(Array.isArray(captureEntry.PostToolUse), "PostToolUse must be an array");
    assert.ok(captureEntry.PostToolUse.length > 0, "PostToolUse must not be empty");
    for (const group of captureEntry.PostToolUse) {
      assert.equal(typeof group.matcher, "string", "PostToolUse entries must be grouped with matcher");
      assert.ok(group.matcher.length > 0);
      assert.ok(Array.isArray(group.hooks), "PostToolUse groups must contain a hooks array");
      assert.ok(group.hooks.length > 0);
      for (const hook of group.hooks) {
        assert.equal(hook.type, "command");
        assert.equal(typeof hook.command, "string");
        assert.ok(hook.command.length > 0);
        assert.ok(hook.command.includes("dist/hooks/entry.js"));
        assert.match(hook.command, /PostToolUse\s*$/);
        assert.equal(typeof hook.timeout, "number");
        assert.ok(hook.timeout > 0 && hook.timeout <= 10, `timeout must be <= 10 (found ${hook.timeout})`);
      }
    }

    assert.ok(Array.isArray(captureEntry.Stop), "Stop must be a flat array");
    assert.ok(captureEntry.Stop.length > 0, "Stop must not be empty");
    for (const hook of captureEntry.Stop) {
      assert.equal(Array.isArray(hook), false);
      assert.equal(hook.matcher, undefined, "Stop entries must be flat hooks without matcher groups");
      assert.equal(hook.hooks, undefined, "Stop entries must not be matcher groups");
      assert.equal(hook.type, "command");
      assert.equal(typeof hook.command, "string");
      assert.ok(hook.command.length > 0);
      assert.ok(hook.command.includes("dist/hooks/entry.js"));
      assert.match(hook.command, /Stop\s*$/);
      assert.equal(typeof hook.timeout, "number");
      assert.ok(hook.timeout > 0 && hook.timeout <= 10, `timeout must be <= 10 (found ${hook.timeout})`);
    }
  });
});

describe("manifest: mcp_config.json", () => {
  test("exposes the auto-skill stdio server with PLUGIN_ROOT/PLUGIN_DATA and proxy disabled", () => {
    const { data } = readJsonAt("mcp_config.json");
    const server = data.mcpServers?.["auto-skill"];
    assert.ok(server && typeof server === "object", 'mcpServers["auto-skill"] must exist');
    assert.equal(typeof server.command, "string");
    assert.ok(server.command.trim().length > 0);
    assert.ok(Array.isArray(server.args), "auto-skill args must be an array");
    assert.ok(
      server.args.some((arg) => typeof arg === "string" && arg.includes("${PLUGIN_ROOT}")),
      "args must reference ${PLUGIN_ROOT}",
    );
    assert.ok(
      server.args.some((arg) => typeof arg === "string" && arg.includes("${PLUGIN_DATA}")),
      "args must reference ${PLUGIN_DATA}",
    );
    assert.ok(
      server.args.some((arg) => typeof arg === "string" && arg.includes("dist/mcp/server.js")),
      "args must point at dist/mcp/server.js",
    );
    assert.equal(server.env?.NODE_USE_ENV_PROXY, "0");
  });
});

describe("manifest: sidecars/panel/sidecar.json", () => {
  test("registers a web UI Aux Pane sidecar without agent user interactions", () => {
    const { data } = readJsonAt("sidecars/panel/sidecar.json");
    assert.equal(data.has_web_ui, true);
    assert.equal(data.agent_permissions?.allows_user_interactions, false);
    assert.ok(Array.isArray(data.ui_config?.views));
    assert.ok(data.ui_config.views.length > 0);
    assert.equal(
      data.ui_config.views[0].entrypoint,
      "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
    );
    assert.equal(typeof data.command, "string");
    assert.ok(data.command.trim().length > 0);
    assert.ok(Array.isArray(data.args));
    assert.ok(data.args.includes("main.mjs"));
  });
});

describe("manifest: rules/AGENTS.md", () => {
  test("is a concise plain-markdown regular file <= 2 KiB guiding MCP usage without silent writes", () => {
    const rulesPath = join(projectRoot, "rules", "AGENTS.md");
    assert.equal(existsSync(rulesPath), true, "rules/AGENTS.md must exist");
    const stats = lstatSync(rulesPath);
    assert.equal(stats.isSymbolicLink(), false, "rules/AGENTS.md must not be a symlink");
    assert.equal(stats.isFile(), true, "rules/AGENTS.md must be a regular file");
    assert.ok(stats.size > 0, "rules/AGENTS.md must not be empty");
    assert.ok(stats.size <= 2048, `rules/AGENTS.md is ${stats.size} bytes (must be <= 2048)`);

    const content = readFileSync(rulesPath, "utf8");
    assert.equal(
      Buffer.byteLength(content, "utf8"),
      stats.size,
      "rules/AGENTS.md size check should match UTF-8 byte length",
    );
    assert.ok(content.trim().length > 0, "rules/AGENTS.md must contain non-whitespace text");
    assert.equal(content.startsWith("---"), false, "rules/AGENTS.md must not start with YAML frontmatter");
    assert.equal(
      /^\uFEFF?\s*---(?:\r?\n|$)/.test(content),
      false,
      "rules/AGENTS.md must not have YAML frontmatter",
    );

    const lines = content.trimEnd().split(/\r?\n/);
    assert.ok(lines.length <= 20, `rules/AGENTS.md should be concise (<= 20 lines, found ${lines.length})`);

    assert.ok(
      content.includes("agy-powertools-mods-auto-skill_auto-skill"),
      "rules/AGENTS.md must reference agy-powertools-mods-auto-skill_auto-skill",
    );
    assert.ok(content.includes("search_lessons"), "rules/AGENTS.md must reference search_lessons");
    assert.ok(content.includes("record_lesson"), "rules/AGENTS.md must reference record_lesson");
    assert.ok(content.includes("get_rules_budget"), "rules/AGENTS.md must reference get_rules_budget");
    assert.match(content, /\bmemory\b/i);
    assert.match(content, /SQLite/i);
    assert.match(content, /\brule\b/i);
    assert.match(content, /\bskill\b/i);
    assert.match(content, /pending candidates?/i);
    assert.match(content, /Sidecar/i);
    assert.match(content, /never\b.*silently/i);
  });
});

describe("manifest: package.json", () => {
  test("has zero runtime dependencies and requires Node >= 22.13", () => {
    const { data } = readJsonAt("package.json");
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      const deps = data[field];
      assert.equal(
        deps === undefined || (typeof deps === "object" && deps !== null && Object.keys(deps).length === 0),
        true,
        `package.json must have zero runtime ${field}`,
      );
    }
    assert.equal(
      isNodeVersionAtLeast_22_13(data.engines?.node),
      true,
      `package.json engines.node must require >=22.13 (found ${JSON.stringify(data.engines?.node)})`,
    );
    assert.equal(data.type, "module");
  });
});

describe("static safety: sidecar UI", () => {
  test("contains no innerHTML/outerHTML/insertAdjacentHTML/eval/new Function/inline on*= handlers", () => {
    const uiDir = join(projectRoot, "src", "sidecar", "ui");
    const files = listFilesRecursive(uiDir);
    assert.ok(files.length > 0, "UI directory should contain files");
    const relativeFiles = files.map((file) => toPosixRelative(file));
    for (const required of ["index.html", "app.js", "styles.css"]) {
      assert.ok(
        relativeFiles.includes(`src/sidecar/ui/${required}`),
        `expected src/sidecar/ui/${required} to exist`,
      );
    }

    const forbidden = [
      { name: "innerHTML", pattern: /\binnerHTML\b/i },
      { name: "outerHTML", pattern: /\bouterHTML\b/i },
      { name: "insertAdjacentHTML", pattern: /\binsertAdjacentHTML\b/i },
      { name: "eval(", pattern: /\beval\s*\(/i },
      { name: "new Function", pattern: /\bnew\s+Function\b/i },
      { name: "inline on*= handler", pattern: /\bon[a-z]+\s*=/i },
    ];
    for (const file of files) {
      const stats = lstatSync(file);
      assert.equal(stats.isSymbolicLink(), false, `${toPosixRelative(file)} must not be a symlink`);
      const content = readFileSync(file, "utf8");
      for (const rule of forbidden) {
        assert.equal(
          rule.pattern.test(content),
          false,
          `${toPosixRelative(file)} must not contain ${rule.name}`,
        );
      }
    }

    const appJs = readFileSync(join(uiDir, "app.js"), "utf8");
    assert.ok(appJs.includes("document.createElement"));
    assert.ok(appJs.includes("textContent"));
    assert.equal(appJs.includes("document.write"), false);
  });
});

describe("static safety: protected paths", () => {
  const forbiddenPathRef = /app\.asar|agy-powertools(?![a-z0-9-])/i;
  const writeOperationPatterns = [
    /\bwriteFileSync\s*\(/,
    /\bwriteFile\s*\(/,
    /\bappendFileSync\s*\(/,
    /\bappendFile\s*\(/,
    /\bcopyFileSync\s*\(/,
    /\bcopyFile\s*\(/,
    /\bcpSync\s*\(/,
    /\brmSync\s*\(/,
    /\bunlinkSync\s*\(/,
    /\brenameSync\s*\(/,
    /\brename\s*\(/,
    /\btruncateSync\s*\(/,
    /\bmkdirSync\s*\(/,
    /\brmdirSync\s*\(/,
    /\bcreateWriteStream\s*\(/,
    /\bwriteSync\s*\(/,
  ];

  test("src/ and scripts/ never write to app.asar or sibling agy-powertools plugin files", () => {
    const srcFiles = listFilesRecursive(join(projectRoot, "src")).filter((file) =>
      /\.(?:ts|js|mjs|cjs)$/i.test(file),
    );
    const scriptFiles = listFilesRecursive(join(projectRoot, "scripts")).filter((file) =>
      /\.(?:ts|js|mjs|cjs)$/i.test(file),
    );
    assert.ok(srcFiles.length > 0);
    assert.ok(scriptFiles.length > 0);

    // Installer/uninstaller scripts must not even reference protected paths.
    for (const file of scriptFiles) {
      const content = readFileSync(file, "utf8");
      assert.equal(
        forbiddenPathRef.test(content),
        false,
        `${toPosixRelative(file)} must not reference app.asar or sibling agy-powertools paths`,
      );
    }

    // Source files may reference protected paths only for read-only guards/metadata.
    for (const file of srcFiles) {
      const content = readFileSync(file, "utf8");
      if (!forbiddenPathRef.test(content)) continue;
      for (const writePattern of writeOperationPatterns) {
        assert.equal(
          writePattern.test(content),
          false,
          `${toPosixRelative(file)} references protected paths and must not perform filesystem writes (${writePattern})`,
        );
      }
    }

    // The Powertools metadata reader must remain strictly read-only.
    const metaReader = join(projectRoot, "src", "shared", "powertools-meta.ts");
    assert.equal(existsSync(metaReader), true);
    const metaContent = readFileSync(metaReader, "utf8");
    for (const writePattern of writeOperationPatterns) {
      assert.equal(
        writePattern.test(metaContent),
        false,
        `src/shared/powertools-meta.ts must remain read-only (${writePattern})`,
      );
    }
  });

  test("isForbiddenTargetPath rejects app.asar and sibling agy-powertools targets", () => {
    assert.equal(
      isForbiddenTargetPath("/home/user/.gemini/antigravity/plugin_data/agy-powertools/ai-providers.json"),
      true,
    );
    assert.equal(
      isForbiddenTargetPath("C:\\Users\\me\\AppData\\Local\\Programs\\Antigravity\\resources\\app.asar"),
      true,
    );
    assert.equal(isForbiddenTargetPath(join(projectRoot, "README.md")), false);
    assert.equal(
      isForbiddenTargetPath(join(projectRoot, ".agents", "rules", "auto-skill-example.md")),
      false,
    );
  });
});
