# Auto-Skill（Agy Powertools Companion Mod）

`agy-powertools-mods-auto-skill` 是面向 **Antigravity 2.0** 与 **Agy Powertools** 的零配置经验沉淀插件：在本地自动捕获踩坑与修复循环、用户纠正、多步工作流，按 **Rule → Progressive Skill → Local SQLite FTS5 Memory** 三层蒸馏，并始终把「是否写入仓库文件」的决定权留给用户。

- 插件 ID：`agy-powertools-mods-auto-skill`
- 仓库地址：https://github.com/buguoshixc/agy-powertools-mods-auto-skill
- 版本：`0.2.0`（Local-First Phase 2）
- 运行环境：Node.js `>= 22.13.0`（使用内置 `node:sqlite` / FTS5，**零第三方运行时依赖**）
- 许可证：MIT

---

## 1. 概述

Auto-Skill 由五个本地组件协作组成，全部只依赖 Node.js 内置模块：

| 组件 | 入口 | 职责 |
| --- | --- | --- |
| Plugin Rules | `rules/AGENTS.md` | 极简纯 Markdown 插件规则（`<= 2 KiB`、无 YAML frontmatter），引导 Agent 优先查询历史经验、规范记录经验（明确 `rule`/`skill` 仅生成待审候选不静默写盘）并在改规则前检查预算 |
| Hooks | `dist/hooks/entry.js` | 接收 `PostToolUse` / `Stop` 事件，仅做轻量截断并追加到本地 Spool，保持在 20ms 内、失败开放（fail-open） |
| MCP Server（`auto-skill`） | `dist/mcp/server.js` | 通过 stdio 暴露 `search_lessons`、`record_lesson`、`get_rules_budget` |
| Sidecar Panel | `sidecars/panel/main.mjs` → `dist/sidecar/server.js` | 本地回环 HTTP 服务 + Aux Pane Web UI：排空 Spool、审阅候选、预览 Diff、落盘 Rule/Skill、管理 Memory 与 Rule 预算 |
| Sniffer / Storage / Writer | `dist/sniffer/*`、`dist/storage/*`、`dist/writer/*` | 增量读取 transcript、启发式识别信号、SQLite FTS5 检索与审计、安全原子写入与备份 |

核心工作流：

```text
Antigravity 2.0 任务执行
  └─ Hooks (PostToolUse / Stop) ──> 本地 Spool (spool/events.jsonl)
                                      └─ Sidecar 排空 / 手动「同步」
                                           └─ Sniffer 识别信号并生成「待审候选」（写入 SQLite）
                                                └─ 用户在 Sidecar 面板预览 Diff 并确认
                                                     ├─ Tier 1 Rule   → .agents/rules/auto-skill-<slug>.md 或 AGENTS.md 托管块
                                                     ├─ Tier 2 Skill  → .agents/skills/<slug>/SKILL.md
                                                     └─ Tier 3 Memory → 仅写入本地 SQLite FTS5（不写仓库文件）
```

**安全不变量**：Hooks 与 MCP 永远不会静默修改仓库文件；`record_lesson` 与面板手动记录在 `rule` / `skill` 层级只会创建待审候选，只有用户在 Sidecar 面板显式点击「确认落盘」后才会写入对应仓库文件。

---

## 2. 三层经验蒸馏体系

| 层级 | 定位 | 默认落点 | 预算 / 约束 | 典型来源 |
| --- | --- | --- | --- | --- |
| **Tier 1 · Rule** | 短小、强约束、每次任务都应加载的硬规则 | `.agents/rules/auto-skill-<slug>.md`，或 `AGENTS.md` 内由 `<!-- agy-auto-skill:start -->` / `<!-- agy-auto-skill:end -->` 包裹的托管块 | 单文件 `<= 24,000` 字节；全部 Rule 合计估算 `<= 20,000` tokens；达到 80% 即告警 | 简短的 `user_correction`；重复出现且非长堆栈的 `error_fix_loop` |
| **Tier 2 · Progressive Skill** | 按需加载的多步骤流程 / 操作手册 | `.agents/skills/<slug>/SKILL.md`（含 `name` / `description` frontmatter） | 不占用常驻 Rule 预算，渐进式披露 | 多步工作流（`multi_step_workflow`）、长步骤用户纠正 |
| **Tier 3 · Local SQLite FTS5 Memory** | 海量可检索的踩坑记忆库 | `<plugin_data>/auto-skill.db`（`lessons` + `lessons_fts`） | 本地 FTS5 全文检索（`unicode61`）+ 混合中英文分词与 CJK 2-gram（Bigram）加权回退 + 本地余弦相似度检测 | 环境类坑、长堆栈错误、用户直接记录的 `memory` 经验 |

关键机制：

- **三类信号识别与会话上限**：`error_fix_loop`（报错 → 修复 → 验证通过）、`user_correction`（中英文纠正线索 + 具体技术实体）、`multi_step_workflow`（`NO_TOOL_CALL` 收尾且包含多步编辑/命令/验证或用户显式要求沉淀）。跨多轮 `Stop` 事件严格遵守每次会话最多产生 3 条候选，按指纹去重合并、支持冷却时间与已忽略抑制。
- **混合检索与相似经验提示**：支持中英文无空格混排查询（如 `Windows卸载目录占用`）与中文非连续改写（2-gram 回退）；在 Sidecar 待审卡片与 `record_lesson` 中自动提示相似已有经验，支持一键复用 Slug 升级版本。
- **版本演进、降级与冲突安全合并**：覆盖同 Slug 资产或降级（Rule → Skill / Memory、Skill → Memory）时自动建立 `version` / `superseded_by` 演进链；降级 `AGENTS.md` 托管条目时支持自动清理并备份；预览与落盘间具备内容哈希冲突检测（HTTP 409 自动刷新最新 Diff），对 `AGENTS.md` 托管块外的并发修改执行冲突安全合并。
- **脱敏经验包导入/导出**：支持导出不含密钥与本地绝对路径的 JSON 经验包；导入支持 Dry-run 预演，Memory 直接入库去重，Rule / Skill 仍只进入「待审候选」绝不静默写盘。
- **Rule 预算守护与安全回滚**：`get_rules_budget` 与 Sidecar「预算与诊断」只读扫描工作区与全局规则文件，估算 CJK 感知 token 数、解析 `@[label](path)` 引用、识别长期零命中的陈旧 Rule；所有落盘操作记录 SQLite `audit_log` 并在覆盖前备份到 `<plugin_data>/backups/<repoId>/`，支持预览回滚 Diff 与二次安全备份回滚。

---

## 3. 设计原则

1. **Zero API Key 冷启动**
   无需配置任何 API Key、模型或在线服务。信号识别、分类、草稿生成、校验全部由本地确定性启发式与 Node.js 内置能力完成，开箱即用。
2. **Zero DOM Hack**
   不向 Antigravity 主界面注入 DOM，不修改 `app.asar`，不依赖私有前端内部结构。面板通过官方 Sidecar 机制以独立 Aux Pane Web UI 呈现；页面只使用 `document.createElement` + `textContent`，零 `innerHTML` / `eval` / 内联事件处理器，并启用严格 CSP 与 Sidecar Token 鉴权。
3. **`<20ms` Hook + Spool 解耦**
   Hook 入口只导入 Node.js 内置模块，读取 stdin 后追加一行 JSON 到本地 Spool 即退出（`{}`、退出码 0、任何异常都 fail-open），不读 SQLite、不解析 transcript。重量级的增量 transcript 解析、信号识别与候选入库全部由 Sidecar 后台排空异步完成。
4. **KV Cache 友好**
   常驻上下文只保留短小、稳定的 Tier 1 Rule；详细步骤与长尾经验下沉到按需加载的 Skill 或本地检索的 Memory，避免规则文件持续膨胀导致提示词前缀频繁变化。内置 24 KB 单文件上限与 20k tokens 聚合预算预警。
5. **零运行时依赖 · 本地优先 · 最小权限**
   运行时仅使用 Node.js `>= 22.13.0` 内置模块；Phase 1 不发起任何外部网络请求，不申请管理员权限，不注册系统服务或开机启动项。

---

## 4. 环境要求与构建

```bash
# 需要 Node.js >= 22.13.0
node --version

# 安装开发依赖（仅 TypeScript 与 @types/node，不进入运行时）
npm install

# 类型检查、构建、测试
npm run typecheck
npm run build
npm test
```

`npm run build` 会：

1. 使用 `tsc -p tsconfig.json` 将 `src/` 编译到 `dist/`；
2. 运行 `scripts/copy-ui-assets.mjs`，把 `src/sidecar/ui/*` 复制到 `dist/sidecar/ui/`。

必须存在的构建产物：`dist/hooks/entry.js`、`dist/mcp/server.js`、`dist/sidecar/server.js`、`dist/sidecar/ui/index.html`。安装脚本会校验它们，缺失时提示先执行 `npm run build`。

---

## 5. 安装

```bash
npm run build && npm run install:plugin
```

等价 CLI：

```bash
node scripts/install.mjs
node scripts/install.mjs --home <dir> --node <node 可执行文件路径> --dry-run --json
```

| 参数 | 说明 |
| --- | --- |
| `--home <dir>` | 覆盖用户主目录（默认取当前用户 home；测试/多环境隔离用） |
| `--node <path>` | 固定 Hooks / MCP / Sidecar 使用的 Node 可执行文件；默认 `process.execPath`（当前运行安装脚本的 Node） |
| `--source <dir>` | 插件源码目录，默认为本仓库根目录 |
| `--dry-run` | 只校验并输出计划，不写入任何文件/目录 |
| `--json` | 以 JSON 输出安装结果 |

安装脚本 `scripts/install.mjs` 导出 `installPlugin(opts?)` 并执行以下步骤：

1. 校验当前 Node.js 版本满足 `>= 22.13.0`（`major > 22 || (major === 22 && minor >= 13)`）。
2. 校验 `plugin.json` 为普通文件且 `<= 32 KiB`、`name` 与插件 ID 一致、logo 文件存在；校验所有必需构建产物存在。
3. 校验目标目录不是符号链接，且严格位于 `<home>/.gemini/config/plugins/` 之内（同时校验真实路径，拒绝 junction/符号链接逃逸）。
4. 以「临时暂存目录 + 切换」方式干净复制（重复安装幂等，不残留旧文件）：
   - `plugin.json`、`LICENSE`、`README.md`（存在时）、`assets/`、`rules/`（校验 `rules/AGENTS.md` 为非空普通文件且 `<= 2 KiB`）、完整 `dist/`（含 `dist/sidecar/ui/`）、`sidecars/panel/main.mjs`；
   - 最小运行时 `package.json`：`{ name, version, type: "module", private: true, engines }`（无 `devDependencies` / `dependencies`）；
   - 安装后的配置写回固定 Node 路径：
     - `sidecars/panel/sidecar.json` 的 `command`；
     - `mcp_config.json` 中 `mcpServers["auto-skill"].command`（保留 `${PLUGIN_ROOT}`、`${PLUGIN_DATA}` 参数与 `NODE_USE_ENV_PROXY=0`）；
     - `hooks.json` 的 `PostToolUse` / `Stop` 命令改为 `"<node>" "<installDir>/dist/hooks/entry.js" PostToolUse|Stop`（按 Windows / POSIX shell 规则加引号与转义）。
5. 创建隔离数据目录 `<home>/.gemini/antigravity/plugin_data/agy-powertools-mods-auto-skill`。
6. 输出后续操作说明（包含 WSL2 下非标准 Node 路径提示）。

> **WSL2 提示**：如果 Antigravity 2.0 运行在 Windows 而你在 WSL2 中安装，且 `node` 位于 nvm 等非标准 Linux 路径，安装脚本会提示使用 `--node` 指向 Windows 可访问的 Node 可执行文件（例如 Windows 的 `node.exe` 或 `\\wsl$\<distro>\...` 路径）。

---

## 6. 在 Antigravity 2.0 中启用并打开 Sidecar

安装完成后**无需关闭或重启 Antigravity 客户端**：

1. 打开 Antigravity 2.0 → **Customizations** → **Plugins / Companion**。
2. 找到 **Auto-Skill (Powertools Mod)** 并启用。
3. 在 Customizations / Sidecar 启动器中打开 **Auto-Skill** 侧边面板（Aux Pane，`SIDECAR_UI_ENTRYPOINT_AUX_PANE`）。
4. 面板包含三个页签：
   - **待审候选**：筛选 `pending` / `dismissed` / 全部，支持批量勾选忽略与恢复待审、展示相似已有经验并一键复用 Slug 升级、编辑标题/Slug/Markdown 草稿、选择目标层级（Rule 文件 / `AGENTS.md` 托管块 / Skill / Memory）、「预览 Diff」只读预演、「确认落盘」带并发冲突保护与自动备份。
   - **记忆与资产**：混合中英文与 Bigram 搜索、按层级/状态（`active` / `superseded` / `archived` / `all`）筛选、内联编辑/归档/恢复/删除（仅改 SQLite 不删仓库文件）、查看版本演进链、Rule/Skill 一键预演并降级、以及脱敏经验包导出/导入。
   - **预算与诊断**：Rule 上下文预算条与文件明细、效能分析（层级分布、累计命中、候选采纳率、高频 Top 经验与长期零命中陈旧 Rule 降级入口）、Spool 实时字节状态、最近 Hook 捕获事件流、审计日志与一键安全回滚、以及只读 Powertools AI Providers 元数据预览。
5. 点击「同步」可立即排空 Spool；Sidecar 运行期间也会通过文件监听与周期扫描自动排空。

---

## 7. MCP 工具

注册的 MCP Server 名称为 `auto-skill`（`mcp_config.json`），通过 stdio 通信，参数使用 `${PLUGIN_ROOT}` 与 `${PLUGIN_DATA}`，并设置 `NODE_USE_ENV_PROXY=0`。

| 工具 | 必填参数 | 可选参数 | 行为 |
| --- | --- | --- | --- |
| `search_lessons` | `query` | `repoPath`、`tier`（`rule`/`skill`/`memory`）、`includeGlobal`（默认 `true`）、`limit`（1–50，默认 10） | 在当前仓库 + 全局作用域检索活跃经验；英文走 FTS5 BM25，中文/CJK 自动走 `LIKE` 子串加权回退，仓库内经验优先；返回结果会累加 `hitCount` 并记录 `lastHitAt` |
| `record_lesson` | `title`、`problem`、`solution` | `errorSignature`、`tags`、`repoPath`、`tier` | 写入前统一脱敏。`tier` 省略或为 `memory` 时直接写入本地 SQLite Tier 3；`rule` / `skill` 只创建待审候选（`writtenToDisk: false`），必须在 Sidecar 面板人工预览并确认后才会落盘 |
| `get_rules_budget` | `repoPath` | `includeGlobal`（默认 `true`） | 只读扫描工作区与全局规则文件，返回每个文件的字节数、估算 tokens、是否超过 24 KB、`@[label](path)` include 引用，以及聚合 20k token 预算占用、告警状态与降级建议 |

说明：`get_rules_budget` 扫描的工作区文件包括 `AGENTS.md`、`GEMINI.md`、`.agents/rules/*.md`、`.agent/rules/*.md` 以及最多 3 层子目录中的 `AGENTS.md` / `GEMINI.md`（跳过 `node_modules`、`.git`、`dist`、`.venv`，不跟随目录符号链接）；全局范围包括 `~/.gemini/config/AGENTS.md`、`GEMINI.md` 与 `rules/*.md`。

---

## 8. 透明安全、存储与网络披露

### 8.1 注册的组件与权限

| 清单文件 | 注册内容 | 说明 |
| --- | --- | --- |
| `rules/AGENTS.md` | 轻量插件规则（纯 Markdown、无 YAML frontmatter、`<= 2 KiB`） | 引导 Agent 优先调用 `search_lessons`、`record_lesson`、`get_rules_budget`，并声明 `rule`/`skill` 仅创建 Sidecar 待审候选而不静默写盘 |
| `hooks.json` | `PostToolUse`（分组 `matcher: "*"` + `hooks`，`timeout: 5`）与 `Stop`（扁平数组，`timeout: 5`） | 仅当工具可写/命令执行/失败或会话停止时追加 Spool；只读成功调用会被跳过 |
| `mcp_config.json` | `mcpServers["auto-skill"]`，`env.NODE_USE_ENV_PROXY = "0"` | 仅交付上表 3 个工具；rule/skill 不直接写盘 |
| `sidecars/panel/sidecar.json` | `has_web_ui: true`，Aux Pane 视图 `SIDECAR_UI_ENTRYPOINT_AUX_PANE`，`agent_permissions.allows_user_interactions: false`，`restart_policy: "always"` | 仅绑定回环地址 `127.0.0.1`，API 需 `x-sidecar-token`（或 `token` 查询参数），未认证请求返回 401 |

仓库内的清单模板使用 `node` 作为命令；安装到本机后的副本由 `scripts/install.mjs` 写入固定的 Node 绝对路径。`plugin.json` 仅包含 Antigravity 允许的顶层字段，且为 `<= 32 KiB` 的普通文件。

### 8.2 本地读取路径（只读）

- **Hook 事件 stdin**：Antigravity 通过 stdin 传入的 `PostToolUse` / `Stop` JSON 载荷（包含 `conversationId`、`workspacePaths`、`cwd`、`transcriptPath`、最近用户输入片段、工具名/参数摘要、错误片段等）。
- **会话 Transcript JSONL**：仅读取 Hook 载荷中 `transcriptPath` 指向的文件，按字节偏移增量读取（`ingest_cursors` 记录进度），不修改、不删除。
- **仓库规则文件（预算扫描）**：工作区 `AGENTS.md`、`GEMINI.md`、`.agents/rules/*.md`、`.agent/rules/*.md` 与最多 3 层子目录内的 `AGENTS.md` / `GEMINI.md`；全局 `~/.gemini/config/AGENTS.md`、`~/.gemini/config/GEMINI.md`、`~/.gemini/config/rules/*.md`。
- **Powertools 提供商元数据（只读）**：`<home>/.gemini/antigravity/plugin_data/agy-powertools/ai-providers.json`（拒绝符号链接与超过 1 MiB 的文件）。只提取 `id` / `name` / `protocol` / `baseUrl` / `models` 等非敏感元数据字段，并对字符串做密钥脱敏；**不会修改该文件，也不会在 API 响应、日志、界面或数据库中输出 API Key**。
- **宿主 Sidecar preload（只读，可选）**：`<home>/.gemini/antigravity/lib/node_modules/sidecar_sdk/preload.js` 或 `$ANTIGRAVITY_APP_DATA_DIR/lib/node_modules/sidecar_sdk/preload.js`；不存在时使用内置安全最小 shim。

### 8.3 本地写入路径

- **插件安装目录**（仅 `scripts/install.mjs` / `scripts/uninstall.mjs` 操作）：
  `<home>/.gemini/config/plugins/agy-powertools-mods-auto-skill/`
  （Windows 通常为 `%USERPROFILE%\.gemini\config\plugins\agy-powertools-mods-auto-skill\`）
- **隔离数据目录**：
  `<home>/.gemini/antigravity/plugin_data/agy-powertools-mods-auto-skill/`
  - `spool/events.jsonl`：Hook 追加的截断原始事件（含最近用户输入、命令摘要、错误片段，单行 JSON）；仅为本地短期缓冲，排空完成后文件超过 5 MiB 且全部消费时截断。
  - `spool/events.offset.json`：Spool 消费字节偏移。
  - `auto-skill.db`（以及 SQLite 的 `-wal` / `-shm` 伴随文件）：仓库、抓取游标、工具事件（默认保留 7 天）、待审候选、经验记忆与 FTS5 索引、审计日志。
  - `backups/<repoId>/<filename>.<timestamp>.<random>.bak`：覆盖已有 Rule / Skill 文件前的备份。
- **仓库文件（仅在用户于 Sidecar 面板显式确认落盘后）**：
  - Tier 1 Rule：`<repo>/.agents/rules/auto-skill-<slug>.md`，或 `<repo>/AGENTS.md` 内 `<!-- agy-auto-skill:start -->` 与 `<!-- agy-auto-skill:end -->` 之间的托管块；
  - Tier 2 Skill：`<repo>/.agents/skills/<slug>/SKILL.md`；
  - Tier 3 Memory：**不写任何仓库文件**。
  写入采用同目录临时文件 + 原子重命名，并在写入前拒绝仓库外路径、符号链接/联接点路径、`app.asar` 以及 Powertools 插件目录等禁止目标。
- **脱敏**：Sidecar 排空与写入链路在生成候选、更新存储、写入仓库文件前，统一对 API Key、Bearer Token、JWT、PEM 私钥、URL 凭据、`password` / `secret` / `token` 键值对等做脱敏；Hook 阶段为保证 `<20ms` 只做截断并写入本地 spool，不进行网络传输。

### 8.4 明确不会触碰的内容

- **不会读取或修改 `app.asar`**，不会向 Antigravity 应用包写入任何内容；
- **不会修改 `agy-powertools/` 插件目录**：其配置、数据库与插件实现文件零访问；仅以只读方式解析 `ai-providers.json` 中的非敏感元数据，且从不回写；
- **不会修改 `~/.gemini/config/config.json`**；
- **不会访问系统钥匙串 / keyring / 凭据管理器**；
- **不会关闭或重启 Antigravity 客户端**，不注册系统服务、计划任务或开机启动项；
- 卸载时只会删除本插件自己的安装目录（详见第 9 节）。

### 8.5 网络披露

- **Phase 1 零外联**：Hooks、MCP Server、Sniffer、SQLite 存储、Writer 全程不发起任何出站网络连接，无遥测、无更新检查、无 CDN 资源、无远程字体/脚本。
- **Sidecar 仅本地回环**：HTTP 服务只监听 `127.0.0.1`（端口来自宿主环境变量 `ANTIGRAVITY_SIDECAR_WEB_PORT` 或临时端口），静态 UI 资源全部由本地 `dist/sidecar/ui/` 提供（CSP `default-src 'self'`）；对外请求必须携带每进程随机生成的 Token（或宿主注入的 `ANTIGRAVITY_SIDECAR_UI_TOKEN`）。
- **代理隔离**：`mcp_config.json` 与 `sidecars/panel/sidecar.json` 均设置 `"NODE_USE_ENV_PROXY": "0"`，避免代理环境变量影响本地进程。
- **第三方依赖为零**：`package.json` 没有 `dependencies`；`devDependencies` 仅用于本地构建与类型检查，不会复制到安装目录。

---

## 9. 干净卸载

```bash
# 移除插件安装目录，默认保留本地数据（SQLite 记忆 / Spool / 备份）
npm run uninstall:plugin

# 同时清理本地数据目录
npm run uninstall:plugin -- --purge-data

# 或直接调用脚本（支持 --home / --dry-run / --json）
node scripts/uninstall.mjs --home <dir> --dry-run --json
node scripts/uninstall.mjs --purge-data
```

`scripts/uninstall.mjs` 导出 `uninstallPlugin(opts?)`，行为严格限定为：

1. **只删除** `<home>/.gemini/config/plugins/agy-powertools-mods-auto-skill/`（拒绝符号链接/联接点逃逸）。
2. **绝不触碰**同级其他插件目录（包括 `agy-powertools/`）与 `~/.gemini/config/config.json`。
3. 默认**保留** `<home>/.gemini/antigravity/plugin_data/agy-powertools-mods-auto-skill/`；只有显式传入 `purgeData: true` / `--purge-data` 时才会一并删除。
4. 不会自动删除已经确认写入仓库的 `.agents/rules/*`、`.agents/skills/*` 或 `AGENTS.md` 托管块；这些是仓库资产，如需移除请手动清理（可先删除 `<!-- agy-auto-skill:start --> ... <!-- agy-auto-skill:end -->` 托管块）。

> 已写入仓库的 Rule / Skill 文件属于用户项目文件，卸载脚本不会擅自改写。

---

## 10. 演进路线图

`v0.2.0` 已在保持**零运行时依赖、零外联**前提下完成本地检索增强（混合分词 + CJK Bigram + 本地余弦相似度）、版本演进链与 `superseded` 自动关联、Rule/Skill 安全降级、`AGENTS.md` 冲突安全合并、脱敏经验包导入/导出、安全备份回滚与效能分析面板。

后续规划（Phase 3）：

- **可选 LLM 蒸馏（显式联网开关）**：基于只读的 Powertools `ai-providers.json` 元数据，由用户显式选择提供商与模型，把候选草稿润色/归类为更高质量的 Rule / Skill；默认关闭，启用前明确披露网络目标与数据范围。
- **跨仓库 Skill 合并（Merge）与双向同步**：将多个相关候选或碎片 Skill 合并为单一结构化 Skill，并支持与仓库内手动编辑过的 `.agents/skills/*/SKILL.md` 进行双向变更比对。
- **更细粒度的信号质量反馈**：根据用户采纳/忽略历史动态校准本地启发式置信度，进一步降低低价值候选噪音。

---

## 11. 项目结构

```text
plugin.json / hooks.json / mcp_config.json     Antigravity 插件清单
rules/AGENTS.md                                极简插件规则（<= 2 KiB、KV-cache 友好）
sidecars/panel/                                Sidecar 面板启动器与 sidecar.json
src/shared/                                    常量、类型、路径/安全工具、脱敏、本地相似度、Powertools 元数据只读解析
src/storage/                                   SQLite schema/migrations (v1/v2)、FTS5 + Bigram 仓库层与效能统计
src/hooks/entry.ts                             轻量 Hook 入口（仅 Node 内置模块）
src/sniffer/                                   transcript 增量读取、启发式信号识别、分类草稿、Spool 排空
src/writer/                                    Rule/Skill 原子写入、冲突安全合并、降级、安全回滚、预算扫描、Unified Diff
src/transfer/                                  脱敏经验包导出与安全导入引擎
src/mcp/                                       JSON-RPC stdio 协议与 3 个 MCP 工具
src/sidecar/                                   回环 HTTP API + 静态安全 UI
scripts/install.mjs / scripts/uninstall.mjs    跨平台安装/卸载脚本
scripts/copy-ui-assets.mjs                     构建时复制 UI 资源
test/                                          manifest/safety、install/uninstall 及各模块测试
```

---

## English Summary

**Auto-Skill** (`agy-powertools-mods-auto-skill`) is a zero-config, local-first companion plugin for Antigravity 2.0 and Agy Powertools. It captures pitfalls, user corrections, and multi-step workflows via lightweight hooks, then distills them into a three-tier hierarchy:

1. **Tier 1 · Rule** — short, always-loaded constraints in `.agents/rules/auto-skill-<slug>.md` or a managed `AGENTS.md` block (24 KB per-file limit, 20k-token aggregate budget, 80% warning threshold).
2. **Tier 2 · Progressive Skill** — on-demand workflows in `.agents/skills/<slug>/SKILL.md` with YAML frontmatter.
3. **Tier 3 · Local SQLite FTS5 Memory** — searchable long-tail lessons stored locally in `auto-skill.db` (FTS5 with CJK `LIKE` fallback).

**Design principles:** zero API keys and zero third-party runtime dependencies (Node.js `>= 22.13.0` built-ins only); zero DOM hacks (official Sidecar Aux Pane web UI, textContent-only rendering, strict CSP, loopback-only with token auth); `<20ms` fail-open hooks decoupled from heavy processing via a local spool; KV-cache-friendly context through concise rules and tiered demotion.

**Build, install, and enable:**

```bash
npm install
npm run build && npm run install:plugin
```

The installer validates Node `>= 22.13.0`, required `dist/` outputs, `plugin.json` (`<= 32 KiB` regular file), `rules/AGENTS.md` (non-empty regular file `<= 2 KiB`), and target path containment (no symlink/junction escapes). It copies a clean bundle (including `rules/AGENTS.md`) to `~/.gemini/config/plugins/agy-powertools-mods-auto-skill`, pins the absolute Node executable into installed `hooks.json`, `mcp_config.json`, and `sidecars/panel/sidecar.json`, writes a minimal runtime `package.json`, and creates `<home>/.gemini/antigravity/plugin_data/agy-powertools-mods-auto-skill`. Re-installs are idempotent. Then open **Antigravity 2.0 → Customizations → Plugins / Companion**, enable **Auto-Skill (Powertools Mod)**, and open the Sidecar Aux Pane — no need to close or restart Antigravity.

**Plugin rules (`rules/AGENTS.md`):** A concise (`<= 2 KiB`, no YAML frontmatter) guidance file instructing the agent to check `search_lessons` first, record reusable lessons via `record_lesson` (`memory` writes only to local SQLite; `rule`/`skill` create pending Sidecar candidates without writing repository files silently), and check `get_rules_budget` before editing rule files.

**MCP tools (`auto-skill`, stdio):** `search_lessons` (FTS5 + CJK fallback recall, increments hit counts), `record_lesson` (memory written directly to SQLite; rule/skill become pending candidates requiring Sidecar approval), and `get_rules_budget` (read-only rule context budget, include refs, and downgrade suggestions).

**Transparency & security:** Phase 1 makes **zero outbound network connections**. Local reads are limited to hook stdin payloads, the transcript JSONL path supplied by the host, repository/global rule files, optional host Sidecar preload, and read-only non-secret metadata from `~/.gemini/antigravity/plugin_data/agy-powertools/ai-providers.json`. Local writes go only to the plugin install directory (install/uninstall) and the plugin data directory (`spool/`, `auto-skill.db`, `backups/`); repository files are written **only after explicit user approval** in the Sidecar panel, with backup, atomic rename, and secret redaction. The plugin never reads or modifies `app.asar`, never modifies `agy-powertools/` plugin files, `~/.gemini/config/config.json`, or the OS keyring, and never closes or restarts Antigravity. See `plugin.json` (`<= 32 KiB`, allowed Antigravity fields only), `rules/AGENTS.md` (`<= 2 KiB`), and `hooks.json` / `mcp_config.json` / `sidecar.json` for the exact registrations.

**Clean uninstall:**

```bash
npm run uninstall:plugin                 # removes only the plugin install directory
npm run uninstall:plugin -- --purge-data # also removes plugin_data/agy-powertools-mods-auto-skill
```

Sibling plugins, `config.json`, and previously promoted repository Rule/Skill files are untouched by uninstall.

**Phase 2 roadmap:** opt-in LLM polishing using read-only Powertools provider metadata (explicit network disclosure), semantic/hybrid retrieval, skill evolution and supersession, portable shareable lesson packs, conflict-safe multi-writer `AGENTS.md` merging, and richer budget/analytics UI.

---

## License

[MIT](./LICENSE)
