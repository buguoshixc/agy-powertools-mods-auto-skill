#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const pluginJson = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8"));
const version = pluginJson.version || pkg.version || "0.1.0";
const pluginId = pluginJson.name || "agy-powertools-mods-auto-skill";

const requiredOutputs = [
  "dist/hooks/entry.js",
  "dist/mcp/server.js",
  "dist/sidecar/server.js",
  "dist/sidecar/ui/index.html",
];
for (const rel of requiredOutputs) {
  if (!existsSync(join(ROOT, rel))) {
    throw new Error(`Missing build output ${rel}. Run "npm run build" first.`);
  }
}

const releaseDir = join(ROOT, "release");
const stageRoot = join(releaseDir, `${pluginId}-${version}`);
rmSync(stageRoot, { recursive: true, force: true });
mkdirSync(stageRoot, { recursive: true });

const copyTargets = [
  "plugin.json",
  "hooks.json",
  "mcp_config.json",
  "LICENSE",
  "README.md",
  "assets",
  "rules",
  "dist",
  "sidecars",
];

for (const rel of copyTargets) {
  const src = join(ROOT, rel);
  if (existsSync(src)) {
    cpSync(src, join(stageRoot, rel), { recursive: true });
  }
}

mkdirSync(join(stageRoot, "scripts"), { recursive: true });
for (const scriptName of ["install.mjs", "uninstall.mjs"]) {
  cpSync(join(ROOT, "scripts", scriptName), join(stageRoot, "scripts", scriptName));
}

const runtimePkg = {
  name: pkg.name,
  version,
  private: true,
  type: "module",
  description: pkg.description,
  license: pkg.license,
  engines: pkg.engines,
  scripts: {
    "install:plugin": "node scripts/install.mjs",
    "uninstall:plugin": "node scripts/uninstall.mjs",
  },
};
writeFileSync(
  join(stageRoot, "package.json"),
  `${JSON.stringify(runtimePkg, null, 2)}\n`,
  "utf8",
);

const tarName = `${pluginId}-${version}.tar.gz`;
const zipName = `${pluginId}-${version}.zip`;
const tarPath = join(releaseDir, tarName);
const zipPath = join(releaseDir, zipName);

rmSync(tarPath, { force: true });
rmSync(zipPath, { force: true });

execFileSync("tar", ["-czf", tarPath, "-C", releaseDir, `${pluginId}-${version}`], {
  stdio: "inherit",
});
execFileSync("tar", ["-a", "-cf", zipPath, "-C", releaseDir, `${pluginId}-${version}`], {
  stdio: "inherit",
});

function sha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

const checksumLines = [
  `${sha256(tarPath)}  ${tarName}`,
  `${sha256(zipPath)}  ${zipName}`,
].join("\n") + "\n";

const sumsPath = join(releaseDir, "SHA256SUMS.txt");
writeFileSync(sumsPath, checksumLines, "utf8");

console.log(`Packed release artifacts for ${pluginId} v${version}:`);
console.log(`- ${tarPath}`);
console.log(`- ${zipPath}`);
console.log(`- ${sumsPath}`);
