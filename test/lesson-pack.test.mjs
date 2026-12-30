import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import {
  AutoSkillRepository,
  LESSON_PACK_SCHEMA_VERSION,
  PLUGIN_ID,
  applyLessonPackImport,
  exportLessonPack,
  openAutoSkillDb,
  parseLessonPack,
  previewLessonPackImport,
} from "../dist/index.js";

const tempRoot = mkdtempSync(join(tmpdir(), "agy-auto-skill-pack-"));
after(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

let seq = 0;
function setupDb(t, name) {
  seq += 1;
  const dir = join(tempRoot, `${name}-${seq}`);
  mkdirSync(dir, { recursive: true });
  const handle = openAutoSkillDb(join(dir, "auto-skill.db"));
  t.after(() => handle.close());
  return { dir, repo: new AutoSkillRepository(handle.db) };
}

describe("transfer/pack: sanitized lesson pack export and import", () => {
  test("exports sanitized lessons without secrets or local absolute paths", (t) => {
    const { dir, repo } = setupDb(t, "export");
    const repoPath = join(dir, "secret-repo");
    mkdirSync(repoPath, { recursive: true });
    const repoRecord = repo.upsertRepo({ rootPath: repoPath, displayName: "Demo Repo" });
    const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";

    repo.insertLesson({
      repoId: repoRecord.repoId,
      tier: "rule",
      slug: "use-pnpm",
      title: `Always use pnpm with ${secret}`,
      problem: "npm breaks lockfile password=topsecretpass",
      errorSignature: "ERR_PNPM_LOCKFILE",
      solution: "Run pnpm install --frozen-lockfile",
      tags: ["pnpm", "lockfile"],
      targetPath: ".agents/rules/auto-skill-use-pnpm.md",
      version: 2,
    });
    repo.insertLesson({
      repoId: repoRecord.repoId,
      tier: "memory",
      slug: "abs-path-test",
      title: "Absolute path stripping",
      problem: "Hit local build failure",
      solution: "Clean dist directory",
      targetPath: join(repoPath, "secret.md"),
    });
    repo.insertLesson({
      repoId: repoRecord.repoId,
      tier: "memory",
      slug: "archived-skip",
      title: "Archived lesson should not export",
      problem: "Old",
      solution: "Old",
      status: "archived",
    });

    const pack = exportLessonPack(repo, { repoId: repoRecord.repoId, includeGlobal: false });
    assert.equal(pack.schemaVersion, LESSON_PACK_SCHEMA_VERSION);
    assert.equal(pack.pluginId, PLUGIN_ID);
    assert.equal(pack.sourceRepoName, "Demo Repo");
    assert.equal(pack.count, 2);
    const serialized = JSON.stringify(pack);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes("topsecretpass"), false);
    assert.equal(serialized.includes(repoPath), false);
    const ruleItem = pack.lessons.find((item) => item.slug === "use-pnpm");
    assert.ok(ruleItem);
    assert.equal(ruleItem.version, 2);
    assert.equal(ruleItem.targetHint, ".agents/rules/auto-skill-use-pnpm.md");
    const absItem = pack.lessons.find((item) => item.slug === "abs-path-test");
    assert.ok(absItem);
    assert.equal(absItem.targetHint, "");
  });

  test("previews and imports memory directly while queuing rule/skill as pending candidates without writing repo files", (t) => {
    const source = setupDb(t, "src");
    const srcRepoDir = join(source.dir, "src-repo");
    mkdirSync(srcRepoDir, { recursive: true });
    const srcRepo = source.repo.upsertRepo({ rootPath: srcRepoDir, displayName: "Source Repo" });

    source.repo.insertLesson({
      repoId: srcRepo.repoId,
      tier: "memory",
      slug: "windows-ebusy",
      title: "Windows EBUSY uninstall lock",
      problem: "Sidecar locks plugin directory on Windows",
      errorSignature: "EBUSY resource busy",
      solution: "Disable plugin before uninstall",
      tags: ["windows", "ebusy"],
    });
    source.repo.insertLesson({
      repoId: srcRepo.repoId,
      tier: "rule",
      slug: "no-inner-html",
      title: "Never use innerHTML in Sidecar UI",
      problem: "XSS and CSP safety invariant",
      solution: "Use document.createElement and textContent only",
      tags: ["security", "ui"],
      targetPath: ".agents/rules/auto-skill-no-inner-html.md",
    });
    source.repo.insertLesson({
      repoId: srcRepo.repoId,
      tier: "skill",
      slug: "release-checklist",
      title: "Release packaging workflow",
      problem: "Ensure consistent release archives",
      solution: "Run typecheck, build, test, and pack:release",
      tags: ["release"],
      targetPath: ".agents/skills/release-checklist/SKILL.md",
    });

    const pack = exportLessonPack(source.repo, { repoId: srcRepo.repoId, includeGlobal: false });
    assert.equal(pack.count, 3);

    const dest = setupDb(t, "dest");
    const destRepoDir = join(dest.dir, "dest-repo");
    mkdirSync(destRepoDir, { recursive: true });

    // Dry-run preview must not mutate DB or repo directory.
    const preview = previewLessonPackImport(pack, dest.repo, { repoPath: destRepoDir });
    assert.equal(preview.ok, true);
    assert.equal(preview.total, 3);
    assert.equal(preview.willImportMemory, 1);
    assert.equal(preview.willQueueCandidates, 2);
    assert.equal(preview.willSkipDuplicates, 0);
    assert.equal(preview.writtenToDisk, false);
    assert.equal(dest.repo.getStats().lessons, 0);
    assert.equal(dest.repo.getStats().candidates, 0);
    assert.deepEqual(readdirSync(destRepoDir), []);

    // Apply import: memory goes directly to SQLite; rule/skill become pending candidates.
    const applied = applyLessonPackImport(pack, dest.repo, { repoPath: destRepoDir });
    assert.equal(applied.ok, true);
    assert.equal(applied.importedMemoryCount, 1);
    assert.equal(applied.queuedCandidateCount, 2);
    assert.equal(applied.skippedDuplicateCount, 0);
    assert.equal(applied.writtenToDisk, false);
    assert.equal(existsSync(join(destRepoDir, ".agents")), false);
    assert.deepEqual(readdirSync(destRepoDir), []);

    const destRepoRecord = dest.repo.getRepoByRootPath(destRepoDir);
    assert.ok(destRepoRecord);
    const activeLessons = dest.repo.listLessons({
      repoId: destRepoRecord.repoId,
      includeGlobal: false,
    });
    assert.equal(activeLessons.length, 1);
    assert.equal(activeLessons[0].tier, "memory");

    const pendingCandidates = dest.repo.listCandidates({
      repoId: destRepoRecord.repoId,
      status: "pending",
    });
    assert.equal(pendingCandidates.length, 2);
    assert.deepEqual(
      new Set(pendingCandidates.map((c) => c.recommendedTier)),
      new Set(["rule", "skill"]),
    );

    // Re-importing the exact same pack skips all 3 duplicates idempotently.
    const secondPreview = previewLessonPackImport(pack, dest.repo, { repoPath: destRepoDir });
    assert.equal(secondPreview.willSkipDuplicates, 3);
    assert.equal(secondPreview.willImportMemory, 0);
    assert.equal(secondPreview.willQueueCandidates, 0);

    const secondApply = applyLessonPackImport(pack, dest.repo, { repoPath: destRepoDir });
    assert.equal(secondApply.skippedDuplicateCount, 3);
    assert.equal(secondApply.importedMemoryCount, 0);
    assert.equal(secondApply.queuedCandidateCount, 0);
  });

  test("rejects malformed or unsupported lesson packs cleanly", () => {
    assert.throws(() => parseLessonPack("{bad json"), /Invalid lesson pack JSON/i);
    assert.throws(() => parseLessonPack({ schemaVersion: 99, lessons: [] }), /Unsupported lesson pack/i);
    assert.throws(() => parseLessonPack({ schemaVersion: 1, lessons: [] }), /no lessons/i);
    assert.throws(
      () =>
        parseLessonPack({
          schemaVersion: 1,
          lessons: [{ tier: "invalid", title: "A", problem: "B", solution: "C" }],
        }),
      /invalid tier/i,
    );
  });
});
