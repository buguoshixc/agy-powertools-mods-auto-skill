import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  AutoSkillRepository,
  GLOBAL_REPO_ID,
  MANAGED_SECTION_END,
  MANAGED_SECTION_START,
  MAX_CANDIDATES_PER_SESSION,
  MIGRATIONS,
  PLUGIN_ID,
  PLUGIN_VERSION,
  RULES_AGGREGATE_TOKEN_BUDGET,
  RULE_BUDGET_WARN_RATIO,
  RULE_FILE_MAX_BYTES,
  SKILL_SLUG_RE,
  TOOL_EVENT_RETENTION_DAYS,
  applyMigrations,
  computeRepoId,
  computeTextSimilarity,
  extractCjkBigrams,
  fileUriToPath,
  isForbiddenTargetPath,
  isPathWithinRoot,
  normalizeErrorSignature,
  normalizeRepoPath,
  openAutoSkillDb,
  readPowertoolsProvidersMeta,
  redactSecrets,
  resolveBackupDir,
  resolveDbPath,
  resolveHomeDir,
  resolvePluginDataDir,
  resolvePowertoolsProvidersPath,
  resolveSpoolPath,
  slugify,
  tokenizeMixedQuery,
} from "../dist/index.js";

const tempRoot = mkdtempSync(join(tmpdir(), "agy-auto-skill-test-"));
after(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

let sequence = 0;

function nextDir(prefix) {
  sequence += 1;
  return join(tempRoot, `${prefix}-${sequence}`);
}

function openTestDb(t) {
  const dir = nextDir("db");
  const handle = openAutoSkillDb(join(dir, "auto-skill.db"));
  t.after(() => handle.close());
  return { ...handle, dir, repo: new AutoSkillRepository(handle.db) };
}

describe("shared/constants", () => {
  test("exports the documented plugin constants", () => {
    assert.equal(PLUGIN_ID, "agy-powertools-mods-auto-skill");
    assert.equal(PLUGIN_VERSION, "0.2.0");
    assert.equal(RULE_FILE_MAX_BYTES, 24_000);
    assert.equal(RULES_AGGREGATE_TOKEN_BUDGET, 20_000);
    assert.equal(RULE_BUDGET_WARN_RATIO, 0.8);
    assert.equal(MAX_CANDIDATES_PER_SESSION, 3);
    assert.equal(TOOL_EVENT_RETENTION_DAYS, 7);
    assert.equal(GLOBAL_REPO_ID, "global");
    assert.equal(MANAGED_SECTION_START, "<!-- agy-auto-skill:start -->");
    assert.equal(MANAGED_SECTION_END, "<!-- agy-auto-skill:end -->");
    assert.equal(SKILL_SLUG_RE.source, "^[a-z0-9][a-z0-9-]{1,48}$");
  });
});

describe("shared/redact", () => {
  test("redactSecrets removes API keys, tokens, JWTs, PEM blocks, URL credentials and key-value secrets", () => {
    const secrets = [
      "sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
      "ghp_1234567890abcdefghijklmnopqrstuvwxyz",
      "gho_1234567890abcdefghijklmnopqrstuvwxyz",
      "github_pat_11ABCDEFG_0123456789abcdefghijklmnopqrstuvwxyz",
      "AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q",
      "AKIAIOSFODNN7EXAMPLE",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
      "s3cr3tPass",
      "PEM_SECRET_BODY_LINE",
    ];
    const pemKey = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "PEM_SECRET_BODY_LINE",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const input = [
      `openai=${secrets[0]}`,
      `anthropic=${secrets[1]}`,
      `github=${secrets[2]} ${secrets[3]}`,
      `fine=${secrets[4]}`,
      `google=${secrets[5]}`,
      `aws=${secrets[6]}`,
      `Authorization: Bearer tok_bearer_live_1234567890abcdef`,
      `jwt=${secrets[7]}`,
      pemKey,
      "postgres://admin:s3cr3tPass@db.internal:5432/app?sslmode=require",
      "api_key=kv_secret_value_1 apikey: \"kv_secret_value_2\"",
      "client_secret = 'kv secret value 3' password=\"kv_secret_value_4\"",
      "refresh_token=tok_refresh_value_5 \"apiKey\": \"kv_secret_value_6\"",
      "https://api.example.com/v1?key=url_query_secret_7&api-version=1",
    ].join("\n");

    const output = redactSecrets(input);
    for (const secret of secrets) {
      assert.equal(output.includes(secret), false, `secret leaked: ${secret}`);
    }
    for (const leaked of [
      "tok_bearer_live_1234567890abcdef",
      "kv_secret_value_1",
      "kv_secret_value_2",
      "kv secret value 3",
      "kv_secret_value_4",
      "tok_refresh_value_5",
      "kv_secret_value_6",
      "url_query_secret_7",
      "admin:",
      "-----BEGIN RSA PRIVATE KEY-----",
    ]) {
      assert.equal(output.includes(leaked), false, `secret leaked: ${leaked}`);
    }
    assert.ok(output.includes("[REDACTED]"));
    assert.ok(output.includes("Bearer [REDACTED]"));
    assert.ok(output.includes("postgres://[REDACTED]@db.internal:5432/app?sslmode=require"));
    assert.ok(output.includes('password="[REDACTED]"'));
    assert.ok(output.includes('"apiKey": "[REDACTED]"'));
    assert.ok(output.includes("https://api.example.com/v1?key=[REDACTED]&api-version=1"));
    assert.equal(redactSecrets(output), output, "redaction should be idempotent");
    assert.equal(redactSecrets(""), "");
    assert.equal(
      redactSecrets("node --test test/*.test.mjs failed with exit code 1"),
      "node --test test/*.test.mjs failed with exit code 1",
    );
  });

  test("normalizeErrorSignature strips volatile details deterministically", () => {
    const rawA =
      "2025-03-04T05:06:07.890Z TypeError: EACCES at C:\\Users\\Alice\\proj\\src\\index.ts:42:13 " +
      "(id 123e4567-e89b-12d3-a456-426614174000, addr 0xdeadbeef, sha deadbeef00112233, pid 42) " +
      "/Users/alice/proj/node_modules/pkg/index.js:9:2 token sk-abcdefghijklmnopqrstuvwxyz password=hunter2";
    const rawB =
      "2026-01-01T00:00:00Z TypeError: EACCES at D:\\Other\\repo\\src\\index.ts:7:1 " +
      "(id 123e4567-e89b-12d3-a456-426614174000, addr 0xdeadbeef, sha deadbeef00112233, pid 42) " +
      "/home/bob/repo/index.js:3:4 token sk-zzzzzzzzzzzzzzzzzzzz password=otherpass";

    const signatureA = normalizeErrorSignature(rawA);
    const signatureB = normalizeErrorSignature(rawB);
    assert.equal(signatureA, signatureB);
    assert.ok(signatureA.length <= 240);
    assert.ok(signatureA.includes("TypeError: EACCES"));
    assert.ok(signatureA.includes("<path>"));
    assert.ok(signatureA.includes("<ts>"));
    assert.ok(signatureA.includes("<uuid>"));
    assert.ok(signatureA.includes("<hex>"));
    assert.ok(signatureA.includes("[REDACTED]"));
    for (const volatilePart of [
      "C:\\Users",
      "D:\\Other",
      "/Users/alice",
      "/home/bob",
      ":42:13",
      ":9:2",
      "2025-03-04",
      "123e4567-e89b-12d3-a456-426614174000",
      "0xdeadbeef",
      "deadbeef00112233",
      "sk-abcdefghijklmnopqrstuvwxyz",
      "hunter2",
    ]) {
      assert.equal(signatureA.includes(volatilePart), false, `volatile part remained: ${volatilePart}`);
    }
    assert.equal(normalizeErrorSignature(""), "");
    assert.equal(
      normalizeErrorSignature("failed at src/config.ts:12:3 while parsing"),
      "failed at src/config.ts while parsing",
    );
    assert.equal(
      normalizeErrorSignature("crash at line 12, column 8\n\n  details\there"),
      "crash at details here",
    );
    const longSignature = normalizeErrorSignature(`Error ${"x".repeat(500)}`);
    assert.ok(longSignature.length <= 240);
    assert.ok(longSignature.startsWith("Error x"));
  });
});

describe("shared/paths", () => {
  test("resolves home, data directories, and derived file paths with documented priority", () => {
    const home = nextDir("fake-home");
    mkdirSync(home, { recursive: true });
    assert.equal(resolveHomeDir(home), normalizeRepoPath(home));
    assert.equal(resolveHomeDir(`${home}${sep}`), normalizeRepoPath(home));
    assert.equal(isAbsolute(resolveHomeDir()), true);

    const argDir = nextDir("arg-data");
    const envDir = nextDir("env-data");
    const defaultDir = join(
      normalizeRepoPath(home),
      ".gemini",
      "antigravity",
      "plugin_data",
      PLUGIN_ID,
    );
    assert.equal(
      resolvePluginDataDir({
        argv: [`--data-dir=${argDir}`],
        env: { PLUGIN_DATA: envDir },
        home,
      }),
      normalizeRepoPath(argDir),
    );
    assert.equal(
      resolvePluginDataDir({
        argv: ["--data-dir", argDir],
        env: { PLUGIN_DATA: envDir },
        home,
      }),
      normalizeRepoPath(argDir),
    );
    assert.equal(
      resolvePluginDataDir({ argv: [], env: { PLUGIN_DATA: envDir }, home }),
      normalizeRepoPath(envDir),
    );
    assert.equal(
      resolvePluginDataDir({ argv: [], env: { PLUGIN_DATA: "   " }, home }),
      defaultDir,
    );
    assert.equal(resolvePluginDataDir({ argv: [], env: {}, home }), defaultDir);

    const dataDir = join(home, "data");
    assert.equal(
      resolvePowertoolsProvidersPath(home),
      join(
        normalizeRepoPath(home),
        ".gemini",
        "antigravity",
        "plugin_data",
        "agy-powertools",
        "ai-providers.json",
      ),
    );
    assert.equal(resolveSpoolPath(dataDir), join(dataDir, "spool", "events.jsonl"));
    assert.equal(resolveDbPath(dataDir), join(dataDir, "auto-skill.db"));
    assert.equal(resolveBackupDir(dataDir, "abc123"), join(dataDir, "backups", "abc123"));
    const sanitizedBackup = resolveBackupDir(dataDir, "../evil");
    assert.ok(sanitizedBackup.startsWith(join(dataDir, "backups") + sep));
  });

  test("fileUriToPath, normalizeRepoPath and computeRepoId handle URI and platform forms", () => {
    const samplePath = join(tempRoot, "dir with space", "file.txt");
    assert.equal(fileUriToPath(samplePath), samplePath);
    assert.equal(fileUriToPath(pathToFileURL(samplePath).href), samplePath);
    assert.equal(
      fileUriToPath("file:///C:/Temp/My%20File.txt"),
      process.platform === "win32" ? "C:\\Temp\\My File.txt" : "/C:/Temp/My File.txt",
    );
    assert.equal(
      fileUriToPath("file:///Users/alice/proj/a.ts"),
      process.platform === "win32" ? "\\Users\\alice\\proj\\a.ts" : "/Users/alice/proj/a.ts",
    );

    const normalized = normalizeRepoPath(tempRoot);
    assert.equal(isAbsolute(normalized), true);
    assert.equal(normalizeRepoPath(`${normalized}${sep}`), normalized);
    assert.equal(normalizeRepoPath(pathToFileURL(normalized).href), normalized);
    assert.equal(normalizeRepoPath(`"${normalized}"`), normalized);
    assert.throws(() => normalizeRepoPath("   "));
    if (process.platform === "win32") {
      const lowerDrive = normalized[0].toLowerCase() + normalized.slice(1);
      assert.equal(normalizeRepoPath(lowerDrive), normalized);
      assert.equal(normalizeRepoPath(normalized.replace(/\\/g, "/")), normalized);
      assert.equal(normalizeRepoPath("C:\\"), "C:\\");
      assert.equal(normalizeRepoPath("c:/Temp/Sub/"), "C:\\Temp\\Sub");
    } else {
      assert.equal(normalizeRepoPath("/"), "/");
      assert.equal(normalizeRepoPath("/tmp/foo///"), "/tmp/foo");
    }

    const repoId = computeRepoId(normalized);
    assert.match(repoId, /^[0-9a-f]{16}$/);
    assert.equal(computeRepoId(`${normalized}${sep}`), repoId);
    assert.equal(computeRepoId(pathToFileURL(normalized).href), repoId);
    if (process.platform === "win32") {
      assert.equal(computeRepoId(normalized.toLowerCase()), repoId);
      assert.equal(computeRepoId(normalized.replace(/\\/g, "/")), repoId);
      const expectedId = createHash("sha256")
        .update(normalized.toLowerCase(), "utf8")
        .digest("hex")
        .slice(0, 16);
      assert.equal(repoId, expectedId);
      assert.equal(computeRepoId("C:\\Repos\\Demo"), computeRepoId("c:/repos/demo/"));
    } else {
      assert.equal(
        repoId,
        createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16),
      );
      assert.notEqual(computeRepoId("/Repos/Demo"), computeRepoId("/repos/demo"));
    }
  });

  test("slugify always produces SKILL_SLUG_RE-compatible lowercase slugs", () => {
    assert.equal(slugify("Fix Docker Build Failure!"), "fix-docker-build-failure");
    assert.equal(slugify("  --Hello__World--  "), "hello-world");
    assert.equal(slugify("Café déjà vu"), "cafe-deja-vu");

    const fallback = slugify("修复数据库连接失败");
    assert.match(fallback, /^lesson-[0-9a-f]{8}$/);
    assert.match(fallback, SKILL_SLUG_RE);
    assert.match(slugify(""), SKILL_SLUG_RE);
    assert.match(slugify("a"), SKILL_SLUG_RE);
    assert.match(slugify("!!!"), SKILL_SLUG_RE);

    const longSlug = slugify("word ".repeat(30), 40);
    assert.ok(longSlug.length <= 40);
    assert.match(longSlug, SKILL_SLUG_RE);
    const tinySlug = slugify("中文标题", 8);
    assert.ok(tinySlug.length <= 8);
    assert.match(tinySlug, SKILL_SLUG_RE);
    const maxSlug = slugify("a".repeat(100));
    assert.ok(maxSlug.length <= 49);
    assert.match(maxSlug, SKILL_SLUG_RE);

    // P1: word-boundary truncation avoids chopping the last English word in half.
    const mixedLong = slugify(
      "User correction: 不要再用 npm run test-old 了，这个仓库以后必须使用 pnpm test --filter api 来跑单测。",
    );
    assert.equal(mixedLong, "user-correction-npm-run-test-old-pnpm-test");
    assert.ok(mixedLong.length <= 48);
    assert.match(mixedLong, SKILL_SLUG_RE);
    assert.equal(mixedLong.endsWith("filte"), false);

    // P1: mixed CJK + short English (< 6 chars) appends deterministic hash suffix to prevent collisions.
    const zhNpmA = slugify("不要再用 npm 了");
    const zhNpmB = slugify("修复 npm 缓存权限");
    assert.match(zhNpmA, /^npm-[0-9a-f]{6}$/);
    assert.match(zhNpmB, /^npm-[0-9a-f]{6}$/);
    assert.notEqual(zhNpmA, zhNpmB);
    assert.equal(slugify("不要再用 npm 了"), zhNpmA);

    const zhApiA = slugify("修复 api 超时问题");
    const zhApiB = slugify("禁止 api 直接裸调");
    assert.match(zhApiA, /^api-[0-9a-f]{6}$/);
    assert.match(zhApiB, /^api-[0-9a-f]{6}$/);
    assert.notEqual(zhApiA, zhApiB);

    // Pure-ASCII short slugs stay unchanged.
    assert.equal(slugify("fix"), "fix");
    assert.equal(slugify("npm"), "npm");
    assert.equal(slugify("api"), "api");
  });

  test("isPathWithinRoot rejects traversal and symlink escapes", () => {
    const root = nextDir("root");
    mkdirSync(root, { recursive: true });
    assert.equal(isPathWithinRoot(root, root), true);
    assert.equal(isPathWithinRoot(root, join(root, "src", "new-file.ts")), true);
    assert.equal(isPathWithinRoot(root, join(root, "..", "outside.txt")), false);
    assert.equal(isPathWithinRoot(root, join(`${root}-evil`, "file.txt")), false);
    assert.equal(isPathWithinRoot(root, tempRoot), false);
    assert.equal(isPathWithinRoot(root, ""), false);

    const outsideDir = nextDir("outside");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "secret.txt"), "secret");
    const outsideLink = join(root, "link-out");
    symlinkSync(outsideDir, outsideLink, process.platform === "win32" ? "junction" : "dir");
    assert.equal(isPathWithinRoot(root, join(outsideLink, "secret.txt")), false);
    assert.equal(isPathWithinRoot(root, join(outsideLink, "missing.txt")), false);

    const insideDir = join(root, "inner-real");
    mkdirSync(insideDir, { recursive: true });
    writeFileSync(join(insideDir, "ok.txt"), "ok");
    const insideLink = join(root, "link-in");
    symlinkSync(insideDir, insideLink, process.platform === "win32" ? "junction" : "dir");
    assert.equal(isPathWithinRoot(root, join(insideLink, "ok.txt")), true);
    assert.equal(isPathWithinRoot(root, join(insideLink, "new.txt")), true);
  });

  test("isForbiddenTargetPath blocks agy-powertools plugin data and app.asar targets", () => {
    assert.equal(
      isForbiddenTargetPath(
        join(tempRoot, ".gemini", "antigravity", "plugin_data", "agy-powertools", "ai-providers.json"),
      ),
      true,
    );
    assert.equal(
      isForbiddenTargetPath(
        "C:\\Users\\x\\.gemini\\antigravity\\plugin_data\\agy-powertools/ai-providers.json",
      ),
      true,
    );
    assert.equal(
      isForbiddenTargetPath(
        pathToFileURL(join(tempRoot, "agy-powertools", "ai-providers.json")).href,
      ),
      true,
    );
    assert.equal(
      isForbiddenTargetPath("/Applications/App.app/Contents/Resources/app.asar"),
      true,
    );
    assert.equal(
      isForbiddenTargetPath("C:\\Program Files\\App\\resources\\app.asar\\main.js"),
      true,
    );
    const normalProject = join(tempRoot, "normal-project");
    assert.equal(isForbiddenTargetPath(join(normalProject, "AGENTS.md")), false);
    assert.equal(
      isForbiddenTargetPath(join(normalProject, "app.asar.unpacked", "main.js")),
      false,
    );
    assert.equal(isForbiddenTargetPath(""), false);
  });
});

describe("shared/powertools-meta", () => {
  function providersFilePath(home) {
    return join(home, ".gemini", "antigravity", "plugin_data", "agy-powertools", "ai-providers.json");
  }

  function writeProvidersFile(home, content) {
    const filePath = providersFilePath(home);
    mkdirSync(dirname(filePath), { recursive: true });
    const raw = typeof content === "string" ? content : JSON.stringify(content, null, 2);
    writeFileSync(filePath, raw, "utf8");
    return { filePath, raw };
  }

  test("reads non-secret provider metadata only and never leaks unexpected secret fields", () => {
    const home = nextDir("home-providers");
    const fixture = {
      rootSecret: "sk-root-SUPERSECRET-12345678",
      providers: [
        {
          id: "openai-main",
          name: "OpenAI Main",
          protocol: "openai",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-proj-SUPERSECRET1234567890",
          api_key: "sk-ant-api03-SUPERSECRET",
          token: "ghp_SUPERSECRETTOKEN123456",
          refreshToken: "refresh-SUPERSECRET-value",
          password: "pw-SUPERSECRET",
          headers: { Authorization: "Bearer super-SUPERSECRET-bearer-token" },
          models: [
            "gpt-4.1",
            { id: "o3", name: "o3", apiKey: "sk-model-SUPERSECRET-12345678" },
          ],
        },
        {
          id: "anthropic",
          name: "Anthropic",
          protocol: "anthropic",
          baseUrl: "https://user:pass-SUPERSECRET@api.anthropic.com",
          apiKey: "sk-ant-api03-SUPERSECRET-2",
          models: [],
        },
      ],
    };
    const { filePath, raw } = writeProvidersFile(home, fixture);

    const meta = readPowertoolsProvidersMeta(home);
    assert.equal(meta.available, true);
    assert.equal(meta.path, resolvePowertoolsProvidersPath(home));
    assert.equal(meta.providers.length, 2);
    assert.deepEqual(meta.providers[0], {
      id: "openai-main",
      name: "OpenAI Main",
      protocol: "openai",
      baseUrl: "https://api.openai.com/v1",
      models: ["gpt-4.1", "o3"],
    });
    assert.deepEqual(Object.keys(meta.providers[0]).sort(), [
      "baseUrl",
      "id",
      "models",
      "name",
      "protocol",
    ]);
    assert.equal(meta.providers[1].baseUrl, "https://[REDACTED]@api.anthropic.com");
    const serialized = JSON.stringify(meta);
    for (const forbidden of [
      "SUPERSECRET",
      "apiKey",
      "api_key",
      "refreshToken",
      "Authorization",
      "headers",
      "password",
      "sk-",
    ]) {
      assert.equal(serialized.includes(forbidden), false, `leaked metadata field: ${forbidden}`);
    }
    assert.equal(readFileSync(filePath, "utf8"), raw, "metadata read must be read-only");
  });

  test("supports root array provider lists and rejects missing, invalid, oversized, and linked files", (t) => {
    const homeArray = nextDir("home-array");
    writeProvidersFile(homeArray, [
      {
        id: "google",
        name: "Google",
        protocol: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com",
        apiKey: "AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q",
        models: ["gemini-2.5-pro"],
      },
    ]);
    const arrayMeta = readPowertoolsProvidersMeta(homeArray);
    assert.equal(arrayMeta.available, true);
    assert.deepEqual(arrayMeta.providers, [
      {
        id: "google",
        name: "Google",
        protocol: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com",
        models: ["gemini-2.5-pro"],
      },
    ]);

    const missingHome = nextDir("home-missing");
    mkdirSync(missingHome, { recursive: true });
    assert.deepEqual(readPowertoolsProvidersMeta(missingHome), {
      available: false,
      path: resolvePowertoolsProvidersPath(missingHome),
      providers: [],
    });

    const invalidHome = nextDir("home-invalid");
    writeProvidersFile(invalidHome, "{not valid json");
    assert.equal(readPowertoolsProvidersMeta(invalidHome).available, false);

    const oversizedHome = nextDir("home-oversized");
    writeProvidersFile(
      oversizedHome,
      JSON.stringify({ providers: [], padding: "x".repeat(1024 * 1024 + 16) }),
    );
    assert.equal(readPowertoolsProvidersMeta(oversizedHome).available, false);

    const symlinkHome = nextDir("home-symlink");
    const symlinkPath = providersFilePath(symlinkHome);
    mkdirSync(dirname(symlinkPath), { recursive: true });
    const targetFile = join(tempRoot, "providers-target.json");
    writeFileSync(
      targetFile,
      JSON.stringify({
        providers: [
          { id: "p", name: "P", protocol: "openai", baseUrl: "https://example.test/v1", models: [] },
        ],
      }),
      "utf8",
    );
    try {
      symlinkSync(targetFile, symlinkPath, "file");
    } catch (error) {
      if (!error || (error.code !== "EPERM" && error.code !== "EACCES")) throw error;
      // Windows without symlink privilege: junctions are still linked targets and must be rejected.
      const targetDir = nextDir("providers-dir-target");
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(join(targetDir, "placeholder.txt"), "x", "utf8");
      symlinkSync(targetDir, symlinkPath, "junction");
    }
    const symlinkMeta = readPowertoolsProvidersMeta(symlinkHome);
    assert.equal(symlinkMeta.available, false);
    assert.deepEqual(symlinkMeta.providers, []);
  });
});

describe("storage/db", () => {
  test("openAutoSkillDb configures WAL/pragmas and applies migrations idempotently", (t) => {
    const dir = nextDir("db-migrations");
    const dbPath = join(dir, "nested", "auto-skill.db");
    const first = openAutoSkillDb(dbPath);
    t.after(() => first.close());

    assert.equal(existsSync(dbPath), true);
    const journalRow = first.db.prepare("PRAGMA journal_mode").get();
    assert.equal(String(journalRow.journal_mode).toLowerCase(), "wal");
    const foreignKeysRow = first.db.prepare("PRAGMA foreign_keys").get();
    assert.equal(Number(foreignKeysRow.foreign_keys), 1);
    const busyTimeoutRow = first.db.prepare("PRAGMA busy_timeout").get();
    assert.equal(Number(busyTimeoutRow.timeout), 3000);

    assert.equal(MIGRATIONS[0].version, 1);
    const expectedVersions = MIGRATIONS.map((m) => m.version);
    assert.deepEqual(expectedVersions, [1, 2]);
    const versions = first.db
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all()
      .map((row) => Number(row.version));
    assert.deepEqual(versions, expectedVersions);

    const objectNames = first.db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger', 'index')")
      .all()
      .map((row) => String(row.name));
    for (const expected of [
      "schema_migrations",
      "repos",
      "ingest_cursors",
      "tool_events",
      "candidates",
      "lessons",
      "lessons_fts",
      "audit_log",
      "lessons_ai",
      "lessons_ad",
      "lessons_au",
      "idx_candidates_repo_status",
      "idx_lessons_repo_tier_status",
      "idx_lessons_repo_slug_status",
      "idx_lessons_superseded_by",
      "idx_tool_events_conversation_step",
      "idx_tool_events_created_at",
    ]) {
      assert.ok(objectNames.includes(expected), `missing schema object: ${expected}`);
    }

    first.close();
    first.close();
    const second = openAutoSkillDb(dbPath);
    t.after(() => second.close());
    const versionsAfterReopen = second.db
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all()
      .map((row) => Number(row.version));
    assert.deepEqual(versionsAfterReopen, expectedVersions);
    assert.deepEqual(applyMigrations(second.db), []);
  });

  test("failed migrations roll back and are not recorded", (t) => {
    const { db, close } = openTestDb(t);
    assert.throws(() =>
      applyMigrations(db, [
        {
          version: 99,
          name: "broken",
          sql: "CREATE TABLE migration_partial (id INTEGER); CREATE TABLE broken (;",
        },
      ]),
    );
    const versions = db
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all()
      .map((row) => Number(row.version));
    assert.deepEqual(versions, [1, 2]);
    const partial = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migration_partial'")
      .get();
    assert.equal(partial, undefined);
    assert.equal(close instanceof Function, true);
  });
});

describe("storage/repository", () => {
  test("candidate upsert deduplicates by fingerprint, honors cooldown, and suppresses dismissed entries", (t) => {
    const { repo } = openTestDb(t);
    const repoRecord = repo.upsertRepo({
      rootPath: join(tempRoot, "cand-repo"),
      displayName: "Cand Repo",
      lastSeenAt: "2026-01-01T00:00:00.000Z",
    });
    assert.equal(repoRecord.repoId, computeRepoId(repoRecord.rootPath));
    assert.equal(repoRecord.displayName, "Cand Repo");
    assert.equal(repoRecord.lastSeenAt, "2026-01-01T00:00:00.000Z");

    const renamed = repo.upsertRepo({
      rootPath: `${repoRecord.rootPath}${sep}`,
      displayName: "Renamed Repo",
      lastSeenAt: "2026-01-03T00:00:00.000Z",
    });
    assert.equal(renamed.repoId, repoRecord.repoId);
    assert.equal(renamed.displayName, "Renamed Repo");
    assert.equal(repo.getRepoByRootPath(repoRecord.rootPath).repoId, repoRecord.repoId);
    assert.equal(repo.touchRepo(repoRecord.repoId, "2026-01-04T00:00:00.000Z"), true);
    assert.equal(repo.getRepo(repoRecord.repoId).lastSeenAt, "2026-01-04T00:00:00.000Z");
    assert.ok(repo.listRepos().some((item) => item.repoId === repoRecord.repoId));

    const baseInput = {
      repoId: repoRecord.repoId,
      conversationId: "conv-1",
      signalType: "error_fix_loop",
      recommendedTier: "rule",
      confidence: 0.8,
      fingerprint: "fp-cand-1",
      title: "Original title",
      problemSummary: "Original problem",
      errorSignature: "EACCES permission denied",
      resolutionSummary: "Original resolution",
      draftMarkdown: "Original draft",
      evidence: { conversation: "conv-1", tool: "bash" },
    };

    const first = repo.upsertCandidate(baseInput, { now: "2026-01-02T00:00:00.000Z" });
    assert.equal(first.created, true);
    assert.equal(first.suppressed, false);
    assert.equal(first.candidate.status, "pending");
    assert.equal(first.candidate.occurrenceCount, 1);
    assert.equal(first.candidate.createdAt, "2026-01-02T00:00:00.000Z");
    assert.equal(first.candidate.updatedAt, "2026-01-02T00:00:00.000Z");
    assert.deepEqual(first.candidate.evidence, { conversation: "conv-1", tool: "bash" });

    const second = repo.upsertCandidate(
      {
        ...baseInput,
        title: "Updated title",
        confidence: 0.95,
        draftMarkdown: "Updated draft",
        evidence: { tool: "bash", steps: [1, 2] },
      },
      { now: "2026-01-02T01:00:00.000Z" },
    );
    assert.equal(second.created, false);
    assert.equal(second.suppressed, false);
    assert.equal(second.candidate.id, first.candidate.id);
    assert.equal(second.candidate.occurrenceCount, 2);
    assert.equal(second.candidate.title, "Updated title");
    assert.equal(second.candidate.confidence, 0.95);
    assert.equal(second.candidate.draftMarkdown, "Updated draft");
    assert.equal(second.candidate.createdAt, "2026-01-02T00:00:00.000Z");
    assert.equal(second.candidate.updatedAt, "2026-01-02T01:00:00.000Z");
    assert.deepEqual(second.candidate.evidence, { tool: "bash", steps: [1, 2] });
    assert.equal(repo.listCandidates({ repoId: repoRecord.repoId }).length, 1);
    assert.equal(
      repo.findCandidateByFingerprint(repoRecord.repoId, "fp-cand-1").id,
      first.candidate.id,
    );

    const cooled = repo.upsertCandidate(
      { ...baseInput, title: "Cooldown ignored", draftMarkdown: "Ignored draft" },
      { now: "2026-01-02T02:00:00.000Z", cooldownHours: 24 },
    );
    assert.equal(cooled.created, false);
    assert.equal(cooled.suppressed, false);
    assert.equal(cooled.candidate.occurrenceCount, 3);
    assert.equal(cooled.candidate.title, "Updated title");
    assert.equal(cooled.candidate.updatedAt, "2026-01-02T02:00:00.000Z");

    const afterCooldown = repo.upsertCandidate(
      { ...baseInput, title: "After cooldown", draftMarkdown: "Fresh draft" },
      { now: "2026-01-04T00:00:00.000Z", cooldownHours: 24 },
    );
    assert.equal(afterCooldown.candidate.occurrenceCount, 4);
    assert.equal(afterCooldown.candidate.title, "After cooldown");
    assert.equal(afterCooldown.candidate.draftMarkdown, "Fresh draft");

    const patched = repo.updateCandidateDraft(first.candidate.id, {
      title: "Patched title",
      confidence: 0.99,
      recommendedTier: "skill",
    });
    assert.equal(patched.title, "Patched title");
    assert.equal(patched.confidence, 0.99);
    assert.equal(patched.recommendedTier, "skill");

    const dismissed = repo.updateCandidateStatus(first.candidate.id, "dismissed");
    assert.equal(dismissed.status, "dismissed");
    const suppressed = repo.upsertCandidate(
      { ...baseInput, title: "Resurrect attempt" },
      { now: "2026-01-05T00:00:00.000Z" },
    );
    assert.equal(suppressed.created, false);
    assert.equal(suppressed.suppressed, true);
    assert.equal(suppressed.candidate.id, first.candidate.id);
    assert.equal(suppressed.candidate.status, "dismissed");
    assert.equal(suppressed.candidate.occurrenceCount, 5);
    assert.equal(suppressed.candidate.title, "Patched title");
    assert.equal(repo.listCandidates({ repoId: repoRecord.repoId }).length, 1);
    assert.equal(repo.listCandidates({ repoId: repoRecord.repoId, status: "pending" }).length, 0);

    const other = repo.upsertCandidate(
      { ...baseInput, fingerprint: "fp-cand-2", conversationId: "conv-2" },
      { now: "2026-01-05T00:00:00.000Z" },
    );
    assert.equal(other.created, true);
    assert.notEqual(other.candidate.id, first.candidate.id);
    assert.equal(other.candidate.occurrenceCount, 1);
    assert.equal(repo.countCandidatesByConversation(repoRecord.repoId, "conv-1"), 1);
    assert.equal(repo.getCandidate("missing"), null);
    assert.equal(repo.updateCandidateStatus("missing", "dismissed"), null);
    assert.equal(repo.updateCandidateDraft("missing", { title: "x" }), null);
    assert.equal(repo.deleteCandidate(other.candidate.id), true);
    assert.equal(repo.getCandidate(other.candidate.id), null);
  });

  test("repo scope isolation keeps repo A, repo B, and global lessons separate", (t) => {
    const { repo } = openTestDb(t);
    const repoA = repo.upsertRepo({ rootPath: join(tempRoot, "scope-repo-a"), displayName: "Repo A" });
    const repoB = repo.upsertRepo({ rootPath: join(tempRoot, "scope-repo-b"), displayName: "Repo B" });
    const globalRepo = repo.upsertRepo({
      repoId: GLOBAL_REPO_ID,
      rootPath: join(tempRoot, "scope-global"),
      displayName: "Global",
    });
    assert.equal(globalRepo.repoId, "global");

    const lessonA = repo.insertLesson({
      repoId: repoA.repoId,
      tier: "rule",
      slug: "docker-cache-a",
      title: "Docker build cache permission denied in repo A",
      problem: "docker buildkit cache permission error",
      solution: "fix cache ownership in repo A",
      tags: ["docker", "cache"],
    });
    const lessonB = repo.insertLesson({
      repoId: repoB.repoId,
      tier: "rule",
      slug: "docker-cache-b",
      title: "Docker build cache permission denied in repo B",
      problem: "docker buildkit cache permission error",
      solution: "fix cache ownership in repo B",
      tags: ["docker", "cache"],
    });
    const lessonGlobal = repo.insertLesson({
      repoId: GLOBAL_REPO_ID,
      tier: "memory",
      slug: "docker-cache-global",
      title: "Docker build cache permission denied globally",
      problem: "docker buildkit cache permission error",
      solution: "fix cache ownership globally",
      tags: ["docker", "cache"],
    });

    const resultA = repo.searchLessons("docker build cache permission", { repoId: repoA.repoId });
    assert.deepEqual(
      new Set(resultA.map((item) => item.repoId)),
      new Set([repoA.repoId, GLOBAL_REPO_ID]),
    );
    assert.ok(resultA.some((item) => item.id === lessonA.id));
    assert.ok(resultA.some((item) => item.id === lessonGlobal.id));
    assert.ok(!resultA.some((item) => item.id === lessonB.id));
    assert.equal(resultA[0].repoId, repoA.repoId);

    const resultB = repo.searchLessons("docker build cache permission", { repoId: repoB.repoId });
    assert.ok(resultB.some((item) => item.id === lessonB.id));
    assert.ok(resultB.some((item) => item.id === lessonGlobal.id));
    assert.ok(!resultB.some((item) => item.id === lessonA.id));
    assert.equal(resultB[0].repoId, repoB.repoId);

    const onlyA = repo.searchLessons("docker build cache permission", {
      repoId: repoA.repoId,
      includeGlobal: false,
    });
    assert.deepEqual(onlyA.map((item) => item.id), [lessonA.id]);
    const onlyB = repo.searchLessons("docker build cache permission", {
      repoId: repoB.repoId,
      includeGlobal: false,
    });
    assert.deepEqual(onlyB.map((item) => item.id), [lessonB.id]);

    repo.insertLesson({
      repoId: repoB.repoId,
      tier: "skill",
      slug: "b-only-kubernetes",
      title: "Kubernetes ingress controller retry",
      problem: "ingress retry storm",
      solution: "tune backoff",
      tags: ["kubernetes"],
    });
    assert.equal(repo.searchLessons("kubernetes ingress", { repoId: repoA.repoId }).length, 0);
    assert.equal(repo.searchLessons("kubernetes ingress", { repoId: repoB.repoId }).length, 1);

    const globalOnly = repo.searchLessons("docker build cache permission", {
      repoId: GLOBAL_REPO_ID,
    });
    assert.deepEqual(globalOnly.map((item) => item.id), [lessonGlobal.id]);
    const all = repo.searchLessons("docker build cache permission", { limit: 10 });
    assert.equal(all.length, 3);

    const ruleOnly = repo.searchLessons("docker build cache permission", {
      repoId: repoA.repoId,
      tier: "rule",
    });
    assert.deepEqual(ruleOnly.map((item) => item.id), [lessonA.id]);
    repo.setLessonStatus(lessonA.id, "archived");
    assert.deepEqual(
      repo.searchLessons("docker build cache permission", {
        repoId: repoA.repoId,
        includeGlobal: false,
      }),
      [],
    );
    assert.deepEqual(
      repo
        .searchLessons("docker build cache permission", {
          repoId: repoA.repoId,
          includeGlobal: false,
          status: "archived",
        })
        .map((item) => item.id),
      [lessonA.id],
    );
  });

  test("FTS5 English search, CJK LIKE fallback, sanitization, ranking, hits, and trigger sync", (t) => {
    const { repo } = openTestDb(t);
    const repoA = repo.upsertRepo({ rootPath: join(tempRoot, "fts-repo") });
    repo.upsertRepo({ repoId: GLOBAL_REPO_ID, rootPath: join(tempRoot, "fts-global") });

    const dockerLesson = repo.insertLesson({
      repoId: repoA.repoId,
      tier: "rule",
      slug: "docker-permission-denied",
      title: "Docker build permission denied",
      problem: "The Docker build cache directory returned EACCES permission denied.",
      errorSignature: "EACCES permission denied docker build",
      solution: "Fix ownership with chmod and rebuild.",
      tags: ["docker", "permissions"],
      targetPath: ".agents/rules/docker.md",
      sourceCandidateId: "cand-1",
    });
    assert.equal(dockerLesson.tier, "rule");
    assert.equal(dockerLesson.hitCount, 0);
    assert.equal(dockerLesson.lastHitAt, null);
    assert.match(dockerLesson.contentHash, /^[0-9a-f]{64}$/);
    assert.deepEqual(dockerLesson.tags, ["docker", "permissions"]);
    assert.equal(dockerLesson.targetPath, ".agents/rules/docker.md");
    assert.equal(dockerLesson.sourceCandidateId, "cand-1");

    const english = repo.searchLessons("docker permission denied");
    assert.equal(english.length, 1);
    assert.equal(english[0].id, dockerLesson.id);
    assert.equal(english[0].matchType, "fts");
    assert.equal(english[0].hitCount, 1);
    assert.ok(typeof english[0].lastHitAt === "string" && english[0].lastHitAt.length > 0);
    assert.ok(Number.isFinite(english[0].score));
    const persisted = repo.getLesson(dockerLesson.id);
    assert.equal(persisted.hitCount, 1);
    assert.equal(persisted.lastHitAt, english[0].lastHitAt);

    const englishAgain = repo.searchLessons("docker permission denied");
    assert.equal(englishAgain[0].hitCount, 2);
    assert.equal(repo.getLesson(dockerLesson.id).hitCount, 2);
    repo.searchLessons("docker permission", { recordHits: false });
    assert.equal(repo.getLesson(dockerLesson.id).hitCount, 2);

    assert.doesNotThrow(() =>
      repo.searchLessons('docker AND "build" (permission)* OR NOT NEAR/2 -denied'),
    );
    assert.deepEqual(repo.searchLessons('""" *** () : ^'), []);
    assert.deepEqual(repo.searchLessons(""), []);
    assert.deepEqual(repo.searchLessons("   "), []);

    const cjkLesson = repo.insertLesson({
      repoId: repoA.repoId,
      tier: "skill",
      slug: "cjk-db-connection",
      title: "数据库连接失败排查",
      problem: "PostgreSQL 数据库连接超时，连接池耗尽。",
      errorSignature: "数据库连接超时",
      solution: "检查连接池配置并增加最大连接数。",
      tags: ["数据库", "PostgreSQL"],
    });
    const cjkResults = repo.searchLessons("数据库连接", { repoId: repoA.repoId });
    const cjkHit = cjkResults.find((item) => item.id === cjkLesson.id);
    assert.ok(cjkHit);
    assert.equal(cjkHit.matchType, "like");
    assert.equal(repo.getLesson(cjkLesson.id).hitCount, 1);
    assert.ok(typeof repo.getLesson(cjkLesson.id).lastHitAt === "string");
    assert.equal(
      repo.searchLessons("连接池耗尽", { repoId: repoA.repoId })[0].id,
      cjkLesson.id,
    );
    assert.equal(repo.searchLessons("数据库", { repoId: repoA.repoId })[0].id, cjkLesson.id);

    const globalRich = repo.insertLesson({
      repoId: GLOBAL_REPO_ID,
      tier: "rule",
      slug: "global-permission",
      title: "Docker permission denied Docker permission denied",
      problem: "Docker build permission denied error details",
      errorSignature: "Docker permission denied",
      solution: "Docker permission denied fix",
      tags: ["docker", "permission", "denied"],
    });
    const repoWeak = repo.insertLesson({
      repoId: repoA.repoId,
      tier: "memory",
      slug: "local-permission",
      title: "Local build notes",
      problem: "Local CI notes",
      solution: "Docker permission denied workaround",
      tags: [],
    });
    const prioritized = repo.searchLessons("docker permission denied", {
      repoId: repoA.repoId,
      limit: 10,
    });
    const localIndex = prioritized.findIndex((item) => item.id === repoWeak.id);
    const globalIndex = prioritized.findIndex((item) => item.id === globalRich.id);
    assert.ok(localIndex >= 0 && globalIndex >= 0);
    assert.ok(
      localIndex < globalIndex,
      `expected repo match before global match, got ${localIndex} vs ${globalIndex}`,
    );
    const memoryOnly = repo.searchLessons("docker permission denied", {
      repoId: repoA.repoId,
      tier: "memory",
    });
    assert.ok(memoryOnly.length > 0);
    assert.ok(memoryOnly.every((item) => item.tier === "memory"));

    const syncLesson = repo.insertLesson({
      repoId: repoA.repoId,
      tier: "memory",
      slug: "fts-sync",
      title: "zebrafish deployment failure",
      problem: "zebrafish tokenizer unique",
      solution: "retry zebrafish",
      tags: ["zebrafish"],
    });
    assert.equal(
      repo.searchLessons("zebrafish", { repoId: repoA.repoId, includeGlobal: false })[0].id,
      syncLesson.id,
    );
    const updated = repo.updateLesson(syncLesson.id, {
      title: "quokkatoken deployment failure",
      problem: "quokkatoken tokenizer unique",
      solution: "retry quokkatoken",
      tags: ["quokkatoken"],
    });
    assert.notEqual(updated.contentHash, syncLesson.contentHash);
    assert.equal(
      repo.searchLessons("zebrafish", { repoId: repoA.repoId, includeGlobal: false }).length,
      0,
    );
    assert.equal(
      repo.searchLessons("quokkatoken", { repoId: repoA.repoId, includeGlobal: false })[0].id,
      syncLesson.id,
    );
    assert.equal(repo.deleteLesson(syncLesson.id), true);
    assert.equal(repo.getLesson(syncLesson.id), null);
    assert.equal(
      repo.searchLessons("quokkatoken", { repoId: repoA.repoId, includeGlobal: false }).length,
      0,
    );
    assert.equal(repo.getLessonBySlug(repoA.repoId, "docker-permission-denied").id, dockerLesson.id);
    assert.equal(repo.updateLesson("missing", { title: "x" }), null);
    assert.equal(repo.deleteLesson("missing"), false);
  });

  test("tool event retention pruning, audit log, cursors, and stats", (t) => {
    const { repo } = openTestDb(t);
    const repoA = repo.upsertRepo({ rootPath: join(tempRoot, "ops-repo-a") });
    const repoB = repo.upsertRepo({ rootPath: join(tempRoot, "ops-repo-b") });

    const cursor = repo.upsertCursor({
      conversationId: "conv-1",
      transcriptPath: "/transcripts/conv-1.jsonl",
      byteOffset: 128,
      lastStepIndex: 4,
      updatedAt: "2026-01-10T00:00:00.000Z",
    });
    assert.equal(cursor.byteOffset, 128);
    assert.equal(cursor.lastStepIndex, 4);
    const updatedCursor = repo.upsertCursor({
      conversationId: "conv-1",
      transcriptPath: "/transcripts/conv-1.jsonl",
      byteOffset: 256,
      lastStepIndex: 7,
      updatedAt: "2026-01-11T00:00:00.000Z",
    });
    assert.equal(updatedCursor.byteOffset, 256);
    assert.equal(repo.getCursor("conv-1", "/transcripts/conv-1.jsonl").lastStepIndex, 7);
    assert.equal(repo.getCursor("missing", "/x"), null);

    const oldEvent = repo.insertToolEvent({
      repoId: repoA.repoId,
      conversationId: "conv-old",
      stepIdx: 1,
      toolName: "run_command",
      commandSummary: "npm test",
      isError: true,
      errorSnippet: "exit 1",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const recentEvent = repo.insertToolEvent({
      repoId: repoA.repoId,
      conversationId: "conv-new",
      stepIdx: 2,
      toolName: "run_command",
      commandSummary: "npm run build",
      createdAt: "2026-01-14T00:00:00.000Z",
    });
    const boundaryEvent = repo.insertToolEvent({
      repoId: repoA.repoId,
      conversationId: "conv-cutoff",
      stepIdx: 3,
      toolName: "run_command",
      commandSummary: "boundary",
      createdAt: "2026-01-08T00:00:00.000Z",
    });
    const otherRepoOldEvent = repo.insertToolEvent({
      repoId: repoB.repoId,
      conversationId: "conv-b",
      stepIdx: 1,
      toolName: "run_command",
      commandSummary: "other repo old",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.ok(oldEvent.id > 0);
    assert.equal(oldEvent.isError, true);
    assert.equal(oldEvent.errorSnippet, "exit 1");
    assert.equal(recentEvent.isError, false);
    assert.equal(recentEvent.errorSnippet, "");
    assert.ok(otherRepoOldEvent.id > oldEvent.id);

    const removed = repo.pruneToolEvents(TOOL_EVENT_RETENTION_DAYS, "2026-01-15T00:00:00.000Z");
    assert.equal(removed, 2);
    const remainingIds = new Set(repo.listToolEvents().map((event) => event.id));
    assert.deepEqual(remainingIds, new Set([recentEvent.id, boundaryEvent.id]));
    assert.equal(
      repo.listToolEvents({ conversationId: "conv-new" }).length,
      1,
    );
    assert.equal(repo.getStats(repoA.repoId).toolEvents, 2);
    assert.equal(repo.getStats(repoB.repoId).toolEvents, 0);

    const audit1 = repo.insertAuditLog({
      repoId: repoA.repoId,
      action: "apply_rule",
      targetPath: "/repo/AGENTS.md",
      backupPath: "/backup/AGENTS.md.bak",
      detail: { tier: "rule", candidateId: "cand-1" },
      createdAt: "2026-01-12T00:00:00.000Z",
    });
    const audit2 = repo.insertAuditLog({
      repoId: repoA.repoId,
      action: "dismiss_candidate",
      detail: { candidateId: "cand-2" },
    });
    assert.ok(audit1.id > 0);
    assert.deepEqual(audit1.detail, { tier: "rule", candidateId: "cand-1" });
    assert.equal(audit1.targetPath, "/repo/AGENTS.md");
    assert.equal(audit1.backupPath, "/backup/AGENTS.md.bak");
    assert.equal(audit2.targetPath, "");
    assert.deepEqual(audit2.detail, { candidateId: "cand-2" });
    const logsA = repo.listAuditLogs({ repoId: repoA.repoId });
    assert.equal(logsA.length, 2);
    assert.equal(logsA[0].id, audit2.id);
    assert.equal(repo.listAuditLogs({ action: "apply_rule" }).length, 1);
    assert.equal(repo.listAuditLogs({ repoId: repoB.repoId }).length, 0);
    assert.equal(repo.getAuditLog(audit1.id)?.id, audit1.id);
    assert.equal(repo.getAuditLog(999999), null);
    assert.equal(repo.getAuditLog(0), null);

    const descEvents = repo.listToolEvents({ repoId: repoA.repoId, order: "desc" });
    assert.equal(descEvents.length, 2);
    assert.ok(descEvents[0].id > descEvents[1].id);

    repo.upsertCandidate({
      repoId: repoA.repoId,
      conversationId: "conv-stats",
      signalType: "user_correction",
      recommendedTier: "memory",
      confidence: 0.7,
      fingerprint: "fp-stats",
      title: "Stats",
      problemSummary: "P",
      resolutionSummary: "R",
      draftMarkdown: "D",
    });
    repo.insertLesson({
      repoId: repoA.repoId,
      tier: "rule",
      slug: "stats-lesson",
      title: "Stats lesson",
      problem: "P",
      solution: "S",
    });
    repo.insertLesson({
      repoId: repoA.repoId,
      tier: "memory",
      slug: "stats-archived",
      title: "Archived lesson",
      problem: "P",
      solution: "S",
      status: "archived",
    });
    assert.deepEqual(repo.getStats(repoA.repoId), {
      repos: 1,
      ingestCursors: 1,
      toolEvents: 2,
      candidates: 1,
      pendingCandidates: 1,
      lessons: 2,
      activeLessons: 1,
      auditLogs: 2,
    });
    const statsB = repo.getStats(repoB.repoId);
    assert.equal(statsB.repos, 1);
    assert.equal(statsB.toolEvents, 0);
    assert.equal(statsB.candidates, 0);
    assert.equal(statsB.lessons, 0);
    assert.equal(statsB.auditLogs, 0);
    assert.equal(statsB.ingestCursors, 1);
    const allStats = repo.getStats();
    assert.equal(allStats.repos, 2);
    assert.equal(allStats.toolEvents, 2);
    assert.equal(allStats.candidates, 1);
    assert.equal(allStats.lessons, 2);
    assert.equal(allStats.auditLogs, 2);
    assert.equal(allStats.ingestCursors, 1);

    assert.equal(repo.pruneToolEvents(0, "2026-01-20T00:00:00.000Z"), 2);
    assert.equal(repo.listToolEvents().length, 0);
  });

  test("mixed CJK/Latin tokenization, bigram fallback, similarity matching, lineage, and analytics", (t) => {
    assert.deepEqual(tokenizeMixedQuery("Windows卸载目录占用"), ["Windows", "卸载目录占用"]);
    assert.deepEqual(tokenizeMixedQuery("PostgreSQL数据库连接池"), ["PostgreSQL", "数据库连接池"]);
    assert.deepEqual(extractCjkBigrams("卸载目录占用"), ["卸载", "载目", "目录", "录占", "占用"]);
    assert.ok(
      computeTextSimilarity("Windows 卸载时目录被进程占用", "Windows卸载目录占用排查") > 0.35,
    );
    assert.ok(
      computeTextSimilarity("Docker build cache permission", "Kubernetes ingress timeout") < 0.15,
    );

    const { repo } = openTestDb(t);
    const repoA = repo.upsertRepo({ rootPath: join(tempRoot, "phase2-repo") });

    const winLesson = repo.insertLesson({
      repoId: repoA.repoId,
      tier: "memory",
      slug: "windows-uninstall-lock",
      title: "Windows 卸载时目录被进程占用 EBUSY",
      problem: "卸载插件目录时因 Sidecar 正在运行导致 EBUSY 删除失败",
      errorSignature: "EBUSY resource busy or locked",
      solution: "先在 Plugins 中禁用插件释放文件句柄，再重新执行卸载",
      tags: ["windows", "uninstall", "ebusy"],
    });

    // Mixed script + non-contiguous CJK phrasing should recall via bigram fallback + FTS.
    const mixedHits = repo.searchLessons("Windows卸载目录占用", {
      repoId: repoA.repoId,
      includeGlobal: false,
    });
    assert.equal(mixedHits.length, 1);
    assert.equal(mixedHits[0].id, winLesson.id);
    assert.equal(mixedHits[0].matchType, "fts+like");

    // Pure CJK paraphrased query (non-contiguous substring) recalls via CJK bigrams.
    const bigramHits = repo.searchLessons("卸载目录句柄占用", {
      repoId: repoA.repoId,
      includeGlobal: false,
      recordHits: false,
    });
    assert.equal(bigramHits.length, 1);
    assert.equal(bigramHits[0].id, winLesson.id);
    assert.equal(bigramHits[0].matchType, "like");

    // Similarity detection catches matching error signatures and similar CJK/English phrasing.
    const simBySig = repo.findSimilarLessons(
      {
        title: "完全不同的标题",
        problem: "删除目录报错",
        errorSignature: "EBUSY resource busy or locked",
      },
      { repoId: repoA.repoId, includeGlobal: false },
    );
    assert.equal(simBySig.length, 1);
    assert.equal(simBySig[0].lesson.id, winLesson.id);
    assert.equal(simBySig[0].reason, "error_signature");
    assert.ok(simBySig[0].similarity >= 0.85);

    const simByText = repo.findSimilarLessons(
      {
        title: "Windows 卸载目录被占用",
        problem: "Sidecar 进程占用目录导致删除失败",
      },
      { repoId: repoA.repoId, includeGlobal: false },
    );
    assert.equal(simByText.length, 1);
    assert.equal(simByText[0].lesson.id, winLesson.id);
    assert.equal(simByText[0].reason, "similar_text");
    assert.ok(simByText[0].similarity >= 0.28);

    // Lineage & supersession chain.
    const v1 = repo.insertLesson({
      repoId: repoA.repoId,
      tier: "rule",
      slug: "use-pnpm",
      title: "Use pnpm v1",
      problem: "npm lockfile conflict",
      solution: "Always use pnpm",
      version: 1,
    });
    const v2 = repo.insertLesson({
      repoId: repoA.repoId,
      tier: "rule",
      slug: "use-pnpm",
      title: "Use pnpm v2",
      problem: "npm lockfile conflict",
      solution: "Always use pnpm --frozen-lockfile",
      version: 2,
    });
    const supersededV1 = repo.supersedeLesson(v1.id, v2.id);
    assert.equal(supersededV1.status, "superseded");
    assert.equal(supersededV1.supersededBy, v2.id);
    const historyFromV2 = repo.getLessonHistory(v2.id);
    assert.deepEqual(
      historyFromV2.map((item) => [item.id, item.version, item.status]),
      [
        [v1.id, 1, "superseded"],
        [v2.id, 2, "active"],
      ],
    );
    assert.deepEqual(
      repo.getLessonHistory(v1.id).map((item) => item.id),
      [v1.id, v2.id],
    );

    // Analytics summary.
    repo.upsertCandidate({
      repoId: repoA.repoId,
      conversationId: "conv-a",
      signalType: "error_fix_loop",
      recommendedTier: "rule",
      confidence: 0.85,
      fingerprint: "fp-a1",
      title: "Approved cand",
      problemSummary: "P",
      resolutionSummary: "R",
      draftMarkdown: "D",
    });
    const c1 = repo.findCandidateByFingerprint(repoA.repoId, "fp-a1");
    repo.updateCandidateStatus(c1.id, "approved_rule");
    repo.upsertCandidate({
      repoId: repoA.repoId,
      conversationId: "conv-a",
      signalType: "user_correction",
      recommendedTier: "memory",
      confidence: 0.7,
      fingerprint: "fp-a2",
      title: "Dismissed cand",
      problemSummary: "P",
      resolutionSummary: "R",
      draftMarkdown: "D",
    });
    const c2 = repo.findCandidateByFingerprint(repoA.repoId, "fp-a2");
    repo.updateCandidateStatus(c2.id, "dismissed");

    const futureRef = new Date(Date.now() + 30 * 86_400_000);
    const analytics = repo.getAnalytics(repoA.repoId, {
      staleDays: 14,
      referenceTime: futureRef,
    });
    assert.equal(analytics.tierCounts.memory, 1);
    assert.equal(analytics.tierCounts.rule, 1);
    assert.equal(analytics.tierCounts.skill, 0);
    assert.equal(analytics.acceptanceRate, 0.5);
    assert.equal(analytics.totalHits, 1);
    assert.equal(analytics.topHitLessons[0].id, winLesson.id);
    assert.equal(analytics.staleRuleLessons.length, 1);
    assert.equal(analytics.staleRuleLessons[0].id, v2.id);
  });
});
