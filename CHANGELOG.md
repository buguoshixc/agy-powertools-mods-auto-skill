# Changelog

All notable changes to `agy-powertools-mods-auto-skill` are documented in this file.

## [0.2.0] - 2026-12-30

### Added
- **Hybrid CJK/Latin Retrieval & Local Similarity Engine** (`src/shared/similarity.ts`, `src/storage/repository.ts`):
  - Mixed-script query tokenization splitting CJK and Latin boundaries (e.g., `Windows卸载目录占用`).
  - CJK 2-gram (bigram) weighted fallback search for non-contiguous paraphrased queries, combined with logarithmic hit-count ranking boost.
  - Zero-dependency local TF cosine similarity matching (`findSimilarLessons`), surfaced in Sidecar pending candidate cards ("Reuse Slug to Upgrade") and MCP `record_lesson` responses.
- **Lesson Version Lineage, Supersession & Safe Demotion** (`src/storage/schema.ts` v2, `src/writer/applier.ts`):
  - SQLite migration v2 adding `version` and `superseded_by` columns plus supporting indexes.
  - Automatic supersession when updating an active Rule/Skill with the same slug or explicitly superseding an existing lesson, with full chain traversal (`getLessonHistory`, `GET /api/lessons/:id/history`).
  - Guided Rule → Skill/Memory and Skill → Memory demotion (`previewDemotion` / `applyDemotion`, `POST /api/lessons/:id/demote-preview`, `POST /api/lessons/:id/demote`) with optional backup-protected cleanup of `AGENTS.md` managed entries (`removeAgentsMdManagedEntry`).
- **Conflict-Safe Merging & Optimistic Locking** (`src/writer/applier.ts`, `src/sidecar/server.ts`):
  - `previewPromotion` returns `baseContentHash` and `managedEntryHash`; `applyPromotion` detects external file modifications and returns HTTP `409` (`PromotionConflictError`) with a refreshed diff preview.
  - Non-conflicting external edits outside a managed `AGENTS.md` entry are merged automatically without losing teammate changes.
- **Sanitized Lesson Pack Export / Import** (`src/transfer/pack.ts`, `GET /api/packs/export`, `POST /api/packs/import-preview`, `POST /api/packs/import`):
  - Exports active lessons with secrets redacted and absolute local paths stripped.
  - Supports dry-run import preview, duplicate skipping, direct Tier 3 Memory import, and mandatory Sidecar candidate queueing for Rule/Skill items (never writing repository files silently).
- **Analytics, Safe Rollback & Lifecycle Polish**:
  - Analytics summary (`getAnalytics`) tracking tier distribution, total hits, candidate acceptance rate, top hit lessons, and stale zero-hit Rules (also surfaced in MCP `get_rules_budget` and Sidecar Diagnostics).
  - Safe backup rollback with read-only diff preview and secondary safety backup before restoring (`previewRollback` / `applyRollback`, `/api/audit/:id/rollback*`).
  - Batch candidate dismiss, dismissed candidate restore, full lesson edit/restore/delete (SQLite-only, never deleting repository files), and real-time Spool/Hook diagnostics stream.
  - Cross-turn enforcement of `MAX_CANDIDATES_PER_SESSION` in `drainSpool` and cross-manifest version consistency assertions in `manifest-and-safety.test.mjs`.

## [0.1.0] - 2026-12-19

### Added
- Initial local-first Phase 1 release with zero runtime dependencies (Node.js `>= 22.13.0`):
  - Lightweight `<20ms` fail-open Hooks (`PostToolUse` / `Stop`) decoupled via local JSONL Spool.
  - Incremental transcript reader, three-signal heuristic sniffer, classifier, and SQLite FTS5 storage layer.
  - Atomic Rule/Skill writer with secret redaction, backups, Unified Diff preview, and Rule context budget scanner.
  - Stdio MCP server (`search_lessons`, `record_lesson`, `get_rules_budget`) and concise plugin rules (`rules/AGENTS.md`).
  - Loopback-authenticated Sidecar Aux Pane Web UI with strict CSP and DOM-safe `textContent` rendering.
  - Cross-platform install, uninstall (with Windows lock handling), and release packaging scripts.
