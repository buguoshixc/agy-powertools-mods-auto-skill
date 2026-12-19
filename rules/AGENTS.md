# Auto-Skill Local Memory & Rules Guidance

Use the `agy-powertools-mods-auto-skill_auto-skill` MCP server to reuse local project lessons and keep rule context lean:

1. **Check pitfalls first**: Before coding or troubleshooting, prefer calling `search_lessons` on `agy-powertools-mods-auto-skill_auto-skill` to check historical pitfalls for the current repository.
2. **Record reusable lessons**: After solving a non-obvious issue or receiving a user correction, call `record_lesson` to capture the lesson:
   - `tier: "memory"` (default) writes only to the local SQLite database.
   - `tier: "rule"` and `tier: "skill"` only create pending candidates in the Auto-Skill Sidecar panel for manual review and **never** write repository files silently.
3. **Check Rule budget before editing rules**: Before adding or modifying repository rule files (`AGENTS.md`, `GEMINI.md`, `.agents/rules/*`), call `get_rules_budget` to check the Rule context budget and avoid bloating always-loaded context.
