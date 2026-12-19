(function () {
  "use strict";

  var PREFIX = "ptmod-auto-skill-";
  var TOKEN_HEADER = "x-sidecar-token";
  var DEFAULT_TOKEN_BUDGET = 20000;
  var DEFAULT_FILE_LIMIT = 24000;
  var WARN_RATIO = 0.8;
  var POLL_INTERVAL_MS = 5000;

  var TIER_LABELS = { rule: "Rule", skill: "Skill", memory: "Memory" };
  var SIGNAL_LABELS = {
    error_fix_loop: "错误修复循环",
    user_correction: "用户纠正",
    multi_step_workflow: "多步工作流",
  };
  var STATUS_LABELS = {
    pending: "待审",
    approved_rule: "已落盘 Rule",
    approved_skill: "已落盘 Skill",
    approved_memory: "已入库 Memory",
    dismissed: "已忽略",
  };
  var LESSON_STATUS_LABELS = {
    active: "活跃",
    archived: "已归档",
    superseded: "已替代",
  };
  var TARGET_MODES = [
    { value: "rule_file", label: "Rule 文件（.agents/rules/）" },
    { value: "agents_md_block", label: "Rule 托管块（AGENTS.md）" },
    { value: "skill", label: "Skill（.agents/skills/<slug>/SKILL.md）" },
    { value: "memory", label: "Memory（仅入库，不写文件）" },
  ];

  var state = {
    root: null,
    token: "",
    repos: [],
    activeRepoId: "",
    overview: null,
    activeTab: "candidates",
    candidateStatus: "pending",
    candidates: [],
    drafts: {},
    previews: {},
    expanded: {},
    pending: {},
    lessons: [],
    lessonQuery: "",
    lessonTier: "",
    lessonFormOpen: false,
    manualDraft: { title: "", problem: "", solution: "", errorSignature: "", tags: "", tier: "memory" },
    notice: null,
    lastRevision: "",
    lastPendingCandidates: 0,
    lastActiveLessons: 0,
    pendingUpdate: null,
    pollTimer: null,
    pollInFlight: false,
    updateBannerEl: null,
    candidatesTabEl: null,
    assetsTabEl: null,
  };

  function cls(name) {
    return PREFIX + name;
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function buildField(labelText, control, hintText) {
    var field = el("div", cls("field"));
    field.appendChild(el("span", cls("field-label"), labelText));
    field.appendChild(control);
    if (hintText) field.appendChild(el("span", cls("field-hint"), hintText));
    return field;
  }

  function reportError(error) {
    var text = error && error.message ? error.message : String(error || "未知错误");
    setNotice("error", text);
  }

  function setNotice(type, text) {
    state.notice = text ? { type: type || "info", text: String(text) } : null;
  }

  function setPending(key, value) {
    if (value) state.pending[key] = true;
    else delete state.pending[key];
  }

  function isPending(key) {
    return Boolean(state.pending[key]);
  }

  function formatNumber(value) {
    var num = Number(value);
    if (!isFinite(num)) num = 0;
    return num.toLocaleString("en-US");
  }

  function formatPercent(ratio) {
    var num = Number(ratio);
    if (!isFinite(num) || num < 0) num = 0;
    return (num * 100).toFixed(1) + "%";
  }

  function formatTime(iso) {
    if (typeof iso !== "string" || !iso) return "—";
    var date = new Date(iso);
    if (isNaN(date.getTime())) return iso;
    return date.toLocaleString();
  }

  function findRepoById(repoId) {
    for (var i = 0; i < state.repos.length; i += 1) {
      if (state.repos[i].repoId === repoId) return state.repos[i];
    }
    return null;
  }

  function findCandidateById(candidateId) {
    for (var i = 0; i < state.candidates.length; i += 1) {
      if (state.candidates[i].id === candidateId) return state.candidates[i];
    }
    return null;
  }

  function tierBadgeClass(tier) {
    if (tier === "rule") return cls("badge-rule");
    if (tier === "skill") return cls("badge-skill");
    if (tier === "memory") return cls("badge-memory");
    return cls("badge-muted");
  }

  function readToken() {
    var config = window.__ANTIGRAVITY_SIDECAR_CONFIG__;
    if (config && typeof config.token === "string" && config.token.trim()) {
      return config.token.trim();
    }
    try {
      var fromQuery = new URLSearchParams(window.location.search).get("token");
      if (fromQuery && fromQuery.trim()) return fromQuery.trim();
    } catch (error) {
      // Ignore malformed query strings.
    }
    return "";
  }

  function buildQuery(params) {
    var search = new URLSearchParams();
    Object.keys(params).forEach(function (key) {
      var value = params[key];
      if (value === undefined || value === null || value === "") return;
      search.set(key, String(value));
    });
    var text = search.toString();
    return text ? "?" + text : "";
  }

  async function apiRequest(method, path, options) {
    var opts = options || {};
    var url = path + (opts.query ? buildQuery(opts.query) : "");
    var headers = { Accept: "application/json" };
    if (state.token) headers[TOKEN_HEADER] = state.token;
    var init = { method: method, headers: headers, cache: "no-store" };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    var response = await fetch(url, init);
    var data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    if (!response.ok) {
      var message = data && typeof data.error === "string" ? data.error : "HTTP " + response.status;
      if (response.status === 401) message = "未授权：Sidecar Token 缺失或无效";
      var failure = new Error(message);
      failure.status = response.status;
      throw failure;
    }
    return data || {};
  }

  function defaultTargetMode(candidate) {
    if (candidate.recommendedTier === "skill") return "skill";
    if (candidate.recommendedTier === "memory") return "memory";
    return "rule_file";
  }

  function updateDraftDirty(draft) {
    draft.dirty =
      draft.title !== draft.baseTitle ||
      draft.slug !== draft.baseSlug ||
      draft.markdownContent !== draft.baseMarkdownContent ||
      draft.targetMode !== draft.baseTargetMode;
  }

  function ensureDraft(candidate) {
    var existing = state.drafts[candidate.id];
    var baseTitle = candidate.title || "";
    var baseSlug = "";
    var baseMarkdownContent = candidate.draftMarkdown || "";
    var baseTargetMode = defaultTargetMode(candidate);
    if (existing) {
      if (existing.dirty) {
        existing.updatedAt = candidate.updatedAt;
        existing.baseTitle = baseTitle;
        existing.baseSlug = baseSlug;
        existing.baseMarkdownContent = baseMarkdownContent;
        existing.baseTargetMode = baseTargetMode;
        return existing;
      }
      if (existing.updatedAt === candidate.updatedAt) return existing;
    }
    var draft = {
      updatedAt: candidate.updatedAt,
      title: baseTitle,
      slug: baseSlug,
      markdownContent: baseMarkdownContent,
      targetMode: baseTargetMode,
      baseTitle: baseTitle,
      baseSlug: baseSlug,
      baseMarkdownContent: baseMarkdownContent,
      baseTargetMode: baseTargetMode,
      dirty: false,
    };
    state.drafts[candidate.id] = draft;
    return draft;
  }

  function hasDirtyCandidateDraft() {
    var ids = Object.keys(state.drafts);
    for (var i = 0; i < ids.length; i += 1) {
      var draft = state.drafts[ids[i]];
      if (draft && draft.dirty === true) return true;
    }
    return false;
  }

  function hasDirtyManualDraft() {
    if (!state.lessonFormOpen) return false;
    var draft = state.manualDraft;
    if (!draft) return false;
    if (String(draft.title || "").trim()) return true;
    if (String(draft.problem || "").trim()) return true;
    if (String(draft.solution || "").trim()) return true;
    if (String(draft.errorSignature || "").trim()) return true;
    if (String(draft.tags || "").trim()) return true;
    if (draft.tier && draft.tier !== "memory") return true;
    return false;
  }

  function isEditableElementFocused() {
    var active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) return false;
    var tag = typeof active.tagName === "string" ? active.tagName.toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (active.isContentEditable) return true;
    return false;
  }

  function hasActiveEditingState() {
    return hasDirtyCandidateDraft() || hasDirtyManualDraft() || isEditableElementFocused();
  }

  function hasAnyPendingAction() {
    return Object.keys(state.pending).length > 0;
  }

  function syncRevisionBaseline(overview) {
    if (!overview || typeof overview !== "object") return;
    if (typeof overview.revision === "string" && overview.revision) {
      state.lastRevision = overview.revision;
    }
    var stats = overview.globalStats || overview.stats;
    if (stats && typeof stats === "object") {
      state.lastPendingCandidates = Number(stats.pendingCandidates) || 0;
      state.lastActiveLessons = Number(stats.activeLessons) || 0;
    }
  }

  function computeDeltaCount(pendingCandidates, activeLessons) {
    var nextTotal = (Number(pendingCandidates) || 0) + (Number(activeLessons) || 0);
    var prevTotal = (Number(state.lastPendingCandidates) || 0) + (Number(state.lastActiveLessons) || 0);
    var diff = nextTotal - prevTotal;
    return diff > 0 ? diff : 0;
  }

  function buildPromotionPayload(candidate) {
    var draft = ensureDraft(candidate);
    var repo = findRepoById(candidate.repoId);
    if (!repo && state.overview && state.overview.activeRepo) repo = state.overview.activeRepo;
    var payload = {
      title: draft.title,
      slug: draft.slug,
      markdownContent: draft.markdownContent,
    };
    if (repo && repo.rootPath) payload.repoPath = repo.rootPath;
    if (draft.targetMode === "rule_file" || draft.targetMode === "agents_md_block") {
      payload.targetTier = "rule";
      payload.ruleMode = draft.targetMode;
    } else {
      payload.targetTier = draft.targetMode;
    }
    return payload;
  }

  async function loadOverview(repoPathOverride) {
    var query = {};
    if (repoPathOverride) query.repoPath = repoPathOverride;
    else if (state.activeRepoId) query.repoId = state.activeRepoId;
    var overview = await apiRequest("GET", "/api/overview", { query: query });
    state.overview = overview;
    state.repos = Array.isArray(overview.repos) ? overview.repos : [];
    if (overview.activeRepo && overview.activeRepo.repoId) {
      state.activeRepoId = overview.activeRepo.repoId;
    } else if (state.activeRepoId && !findRepoById(state.activeRepoId)) {
      state.activeRepoId = "";
    }
  }

  async function loadCandidates() {
    var query = { limit: "200" };
    if (state.candidateStatus && state.candidateStatus !== "all") {
      query.status = state.candidateStatus;
    }
    var data = await apiRequest("GET", "/api/candidates", { query: query });
    state.candidates = Array.isArray(data.candidates) ? data.candidates : [];
    var present = {};
    state.candidates.forEach(function (candidate) {
      present[candidate.id] = true;
      ensureDraft(candidate);
    });
    Object.keys(state.drafts).forEach(function (id) {
      if (!present[id]) delete state.drafts[id];
    });
    Object.keys(state.previews).forEach(function (id) {
      if (!present[id]) delete state.previews[id];
    });
  }

  async function loadLessons() {
    var query = { includeGlobal: "true", limit: "200" };
    if (state.activeRepoId) query.repoId = state.activeRepoId;
    if (state.lessonTier) query.tier = state.lessonTier;
    var text = state.lessonQuery.trim();
    if (text) query.q = text;
    var data = await apiRequest("GET", "/api/lessons", { query: query });
    state.lessons = Array.isArray(data.lessons) ? data.lessons : [];
  }

  async function refreshAll(options) {
    var opts = options || {};
    var silent = Boolean(opts.silent);
    var prevPending = state.lastPendingCandidates;
    var prevActive = state.lastActiveLessons;
    try {
      var repoPath = opts.repoPath ? opts.repoPath : "";
      await loadOverview(repoPath);
      await Promise.all([loadCandidates(), loadLessons()]);
    } catch (error) {
      if (silent) return;
      reportError(error);
    }
    if (silent && (hasActiveEditingState() || hasAnyPendingAction())) {
      var overview = state.overview || {};
      var stats = overview.globalStats || overview.stats || {};
      var pendingCandidates =
        opts.revisionInfo && typeof opts.revisionInfo.pendingCandidates === "number"
          ? opts.revisionInfo.pendingCandidates
          : Number(stats.pendingCandidates) || 0;
      var activeLessons =
        opts.revisionInfo && typeof opts.revisionInfo.activeLessons === "number"
          ? opts.revisionInfo.activeLessons
          : Number(stats.activeLessons) || 0;
      var nextRevision =
        (typeof overview.revision === "string" && overview.revision) ||
        (opts.revisionInfo && opts.revisionInfo.revision) ||
        state.lastRevision;
      var delta = pendingCandidates + activeLessons - (prevPending + prevActive);
      state.pendingUpdate = {
        revision: nextRevision,
        pendingCandidates: pendingCandidates,
        activeLessons: activeLessons,
        deltaCount: delta > 0 ? delta : 0,
      };
      syncUpdateBannerInPlace();
      syncTabCountsInPlace();
      return;
    }
    syncRevisionBaseline(state.overview);
    state.pendingUpdate = null;
    render();
  }

  async function pollRevision() {
    if (state.pollInFlight) return;
    if (!state.token) return;
    if (document.visibilityState === "hidden") return;
    state.pollInFlight = true;
    try {
      var info = await apiRequest("GET", "/api/revision");
      var revision = typeof info.revision === "string" ? info.revision : "";
      if (!revision) return;
      if (!state.lastRevision) {
        state.lastRevision = revision;
        if (typeof info.pendingCandidates === "number") {
          state.lastPendingCandidates = info.pendingCandidates;
        }
        if (typeof info.activeLessons === "number") {
          state.lastActiveLessons = info.activeLessons;
        }
        return;
      }
      if (revision === state.lastRevision) return;
      if (state.pendingUpdate && state.pendingUpdate.revision === revision) return;

      var pendingCandidates = Number(info.pendingCandidates) || 0;
      var activeLessons = Number(info.activeLessons) || 0;
      var deltaCount = computeDeltaCount(pendingCandidates, activeLessons);

      if (hasActiveEditingState() || hasAnyPendingAction()) {
        state.pendingUpdate = {
          revision: revision,
          pendingCandidates: pendingCandidates,
          activeLessons: activeLessons,
          deltaCount: deltaCount,
        };
        syncUpdateBannerInPlace();
        syncTabCountsInPlace();
        return;
      }

      await refreshAll({ silent: true, revisionInfo: info });
    } catch (error) {
      // Ignore transient background polling errors so UI state stays intact.
    } finally {
      state.pollInFlight = false;
    }
  }

  function startPolling() {
    if (state.pollTimer !== null) {
      window.clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    state.pollTimer = window.setInterval(function () {
      void pollRevision();
    }, POLL_INTERVAL_MS);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState !== "hidden") {
        void pollRevision();
      }
    });
    window.addEventListener("beforeunload", function () {
      if (state.pollTimer !== null) {
        window.clearInterval(state.pollTimer);
        state.pollTimer = null;
      }
    });
  }

  async function handleDrain() {
    setPending("drain", true);
    render();
    try {
      var result = await apiRequest("POST", "/api/drain");
      var processed = formatNumber(result.processedEvents || 0);
      var created = formatNumber(result.createdCandidates || 0);
      var merged = formatNumber(result.mergedCandidates || 0);
      setNotice("success", "同步完成：处理 " + processed + " 条事件，新增 " + created + " 条候选，合并 " + merged + " 条");
    } catch (error) {
      reportError(error);
    }
    setPending("drain", false);
    await refreshAll();
  }

  async function handlePreview(candidateId) {
    var candidate = findCandidateById(candidateId);
    if (!candidate) return;
    setPending("preview:" + candidateId, true);
    render();
    try {
      var preview = await apiRequest(
        "POST",
        "/api/candidates/" + encodeURIComponent(candidateId) + "/preview",
        { body: buildPromotionPayload(candidate) },
      );
      state.previews[candidateId] = preview;
      setNotice(
        "info",
        preview.targetRelativePath
          ? "预览已生成：" + preview.targetRelativePath
          : "预览已生成：仅写入本地 Memory，不修改仓库文件",
      );
    } catch (error) {
      reportError(error);
    }
    setPending("preview:" + candidateId, false);
    render();
  }

  async function handleApply(candidateId) {
    var candidate = findCandidateById(candidateId);
    if (!candidate) return;
    setPending("apply:" + candidateId, true);
    render();
    try {
      var result = await apiRequest(
        "POST",
        "/api/candidates/" + encodeURIComponent(candidateId) + "/apply",
        { body: buildPromotionPayload(candidate) },
      );
      delete state.previews[candidateId];
      delete state.drafts[candidateId];
      var summary = result.targetRelativePath
        ? "已落盘：" + result.targetRelativePath
        : "已写入本地 Memory（未修改仓库文件）";
      if (result.backupPath) summary += "；已备份原文件：" + result.backupPath;
      setNotice("success", summary);
    } catch (error) {
      reportError(error);
    }
    setPending("apply:" + candidateId, false);
    await refreshAll();
  }

  async function handleDismiss(candidateId) {
    setPending("dismiss:" + candidateId, true);
    render();
    try {
      await apiRequest("POST", "/api/candidates/" + encodeURIComponent(candidateId) + "/dismiss");
      delete state.previews[candidateId];
      delete state.drafts[candidateId];
      setNotice("success", "已忽略该候选");
    } catch (error) {
      reportError(error);
    }
    setPending("dismiss:" + candidateId, false);
    await refreshAll();
  }

  async function handleArchive(lessonId) {
    setPending("archive:" + lessonId, true);
    render();
    try {
      await apiRequest("POST", "/api/lessons/" + encodeURIComponent(lessonId) + "/archive");
      setNotice("success", "已归档该记忆（不会删除已写入磁盘的 Rule / Skill 文件）");
    } catch (error) {
      reportError(error);
    }
    setPending("archive:" + lessonId, false);
    await refreshAll();
  }

  async function handleManualSubmit(event) {
    event.preventDefault();
    var draft = state.manualDraft;
    if (!draft.title.trim() || !draft.problem.trim() || !draft.solution.trim()) {
      setNotice("error", "标题、问题与方案均不能为空");
      render();
      return;
    }
    setPending("manual", true);
    render();
    try {
      var tags = draft.tags
        .split(/[,，]/)
        .map(function (tag) {
          return tag.trim();
        })
        .filter(function (tag) {
          return tag.length > 0;
        });
      var payload = {
        title: draft.title,
        problem: draft.problem,
        solution: draft.solution,
        errorSignature: draft.errorSignature,
        tags: tags,
        tier: draft.tier,
      };
      if (state.activeRepoId) {
        var activeRepo = findRepoById(state.activeRepoId);
        if (activeRepo && activeRepo.rootPath) payload.repoPath = activeRepo.rootPath;
      }
      var result = await apiRequest("POST", "/api/lessons", { body: payload });
      var savedTitle = draft.title;
      state.manualDraft = {
        title: "",
        problem: "",
        solution: "",
        errorSignature: "",
        tags: "",
        tier: "memory",
      };
      state.lessonFormOpen = false;
      if (result.recorded) {
        setNotice("success", "已直接写入本地 Memory：" + savedTitle);
      } else {
        setNotice(
          "success",
          "已创建待审 " +
            (TIER_LABELS[result.tier] || result.tier) +
            " 候选，请在「待审候选」中预览并确认（未写入任何仓库文件）",
        );
        state.activeTab = "candidates";
        state.candidateStatus = "pending";
      }
    } catch (error) {
      reportError(error);
    }
    setPending("manual", false);
    await refreshAll();
  }

  function normalizePathKey(value) {
    return String(value || "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .toLowerCase();
  }

  function extractWorkspacePath(payload) {
    if (!payload) return "";
    if (typeof payload === "string") return payload.trim();
    if (Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 0) {
      var first = payload.workspacePaths[0];
      if (typeof first === "string" && first.trim()) return first.trim();
    }
    var keys = ["workspacePath", "repoPath", "rootPath", "path", "cwd"];
    for (var i = 0; i < keys.length; i += 1) {
      var value = payload[keys[i]];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
  }

  function handleWorkspaceChange(repoPath) {
    if (!repoPath) return;
    var key = normalizePathKey(repoPath);
    var match = null;
    state.repos.forEach(function (repo) {
      if (normalizePathKey(repo.rootPath) === key) match = repo;
    });
    if (match) {
      if (state.activeRepoId === match.repoId) return;
      state.activeRepoId = match.repoId;
      void refreshAll();
      return;
    }
    void refreshAll({ repoPath: repoPath });
  }

  function subscribeWorkspace() {
    var sidecar = window.sidecar;
    var subscribeFn = sidecar && typeof sidecar === "object" ? sidecar.onWorkspaceChange : null;
    if (typeof subscribeFn === "function") {
      try {
        subscribeFn.call(sidecar, function (payload) {
          handleWorkspaceChange(extractWorkspacePath(payload));
        });
        return;
      } catch (error) {
        // Fall through to the postMessage listener.
      }
    }
    window.addEventListener("message", function (event) {
      var data = event ? event.data : null;
      if (!data || data.type !== "workspace-change") return;
      if (event.origin && event.origin !== window.location.origin && event.origin !== "null") return;
      handleWorkspaceChange(
        extractWorkspacePath(data.payload !== undefined ? data.payload : data),
      );
    });
  }

  function getBudgetInfo() {
    var budget = state.overview ? state.overview.budget : null;
    var limit =
      budget && Number(budget.aggregateTokenBudget) > 0
        ? Number(budget.aggregateTokenBudget)
        : DEFAULT_TOKEN_BUDGET;
    var tokens =
      budget && isFinite(Number(budget.totalEstimatedTokens))
        ? Number(budget.totalEstimatedTokens)
        : 0;
    var ratio = limit > 0 ? tokens / limit : 0;
    var danger = Boolean(budget && (budget.overBudget || ratio >= 1));
    var warn = Boolean(budget && (budget.warn || ratio >= WARN_RATIO)) && !danger;
    var stateName = danger ? "danger" : warn ? "warn" : "normal";
    return { budget: budget, limit: limit, tokens: tokens, ratio: ratio, stateName: stateName };
  }

  function budgetFillClass(stateName) {
    if (stateName === "danger") return cls("budget-fill") + " " + cls("budget-danger");
    if (stateName === "warn") return cls("budget-fill") + " " + cls("budget-warn");
    return cls("budget-fill") + " " + cls("budget-normal");
  }

  function renderBudgetBar(ratio, stateName, compact) {
    var bar = el("div", compact ? cls("budget-bar") + " " + cls("budget-bar-compact") : cls("budget-bar"));
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    bar.setAttribute("aria-valuenow", String(Math.round(Math.min(1, Math.max(0, ratio)) * 100)));
    var fill = el("div", budgetFillClass(stateName));
    fill.style.width = (Math.min(100, Math.max(0, ratio * 100))).toFixed(1) + "%";
    bar.appendChild(fill);
    return bar;
  }

  function renderBudgetSummary() {
    var info = getBudgetInfo();
    var box = el(
      "div",
      cls("budget-summary") + " " + cls("budget-summary-" + info.stateName),
    );
    var head = el("div", cls("budget-head"));
    head.appendChild(el("span", cls("budget-label"), "Rule Budget"));
    head.appendChild(
      el(
        "span",
        cls("budget-value"),
        formatNumber(info.tokens) +
          " / " +
          formatNumber(info.limit) +
          " tokens · " +
          formatPercent(info.ratio),
      ),
    );
    box.appendChild(head);
    box.appendChild(renderBudgetBar(info.ratio, info.stateName, true));
    return box;
  }

  function renderTopbar() {
    var header = el("header", cls("topbar"));
    var row = el("div", cls("title-row"));
    var block = el("div", cls("title-block"));
    block.appendChild(el("h1", cls("title"), "Auto-Skill"));
    block.appendChild(el("span", cls("subtitle"), "经验沉淀 · 预算守护"));
    row.appendChild(block);

    var controls = el("div", cls("repo-controls"));
    var select = el("select", cls("select") + " " + cls("repo-select"));
    select.setAttribute("aria-label", "选择仓库");
    if (state.repos.length === 0) {
      var emptyOption = el("option", "", "尚无仓库记录");
      emptyOption.value = "";
      select.appendChild(emptyOption);
    } else {
      state.repos.forEach(function (repo) {
        var option = el("option", "", repo.displayName || repo.repoId);
        option.value = repo.repoId;
        option.setAttribute("title", repo.rootPath || "");
        if (repo.repoId === state.activeRepoId) option.setAttribute("selected", "");
        select.appendChild(option);
      });
    }
    select.addEventListener("change", function () {
      if (!select.value) return;
      state.activeRepoId = select.value;
      void refreshAll();
    });
    controls.appendChild(select);

    var drainBusy = isPending("drain");
    var drainBtn = el(
      "button",
      cls("button") + " " + cls("button-primary"),
      drainBusy ? "同步中…" : "同步",
    );
    drainBtn.setAttribute("type", "button");
    if (drainBusy) drainBtn.setAttribute("disabled", "");
    drainBtn.addEventListener("click", function () {
      void handleDrain();
    });
    controls.appendChild(drainBtn);
    row.appendChild(controls);
    header.appendChild(row);
    header.appendChild(renderBudgetSummary());
    return header;
  }

  function ensureUpdateBannerSlot() {
    if (!state.updateBannerEl) {
      var slot = el("div", cls("update-banner-slot"));
      slot.setAttribute("aria-live", "polite");
      state.updateBannerEl = slot;
    }
    return state.updateBannerEl;
  }

  function syncUpdateBannerInPlace() {
    var slot = state.updateBannerEl;
    if (!slot) return;
    clearNode(slot);
    var update = state.pendingUpdate;
    if (!update) {
      slot.setAttribute("hidden", "");
      return;
    }
    slot.removeAttribute("hidden");
    var banner = el("div", cls("update-banner"));
    banner.setAttribute("role", "status");
    var text =
      update.deltaCount > 0
        ? "检测到 " + formatNumber(update.deltaCount) + " 条新数据，点击刷新"
        : "检测到新数据变更，点击刷新";
    banner.appendChild(el("span", cls("update-banner-text"), text));

    var actions = el("div", cls("update-actions"));
    var refreshBtn = el(
      "button",
      cls("button") + " " + cls("button-primary") + " " + cls("button-small"),
      "立即刷新",
    );
    refreshBtn.setAttribute("type", "button");
    refreshBtn.addEventListener("click", function () {
      state.pendingUpdate = null;
      syncUpdateBannerInPlace();
      void refreshAll();
    });
    actions.appendChild(refreshBtn);

    var laterBtn = el("button", cls("button") + " " + cls("button-small"), "稍后");
    laterBtn.setAttribute("type", "button");
    laterBtn.addEventListener("click", function () {
      if (update.revision) state.lastRevision = update.revision;
      if (typeof update.pendingCandidates === "number") {
        state.lastPendingCandidates = update.pendingCandidates;
      }
      if (typeof update.activeLessons === "number") {
        state.lastActiveLessons = update.activeLessons;
      }
      state.pendingUpdate = null;
      syncUpdateBannerInPlace();
    });
    actions.appendChild(laterBtn);

    banner.appendChild(actions);
    slot.appendChild(banner);
  }

  function getPendingCandidatesCount() {
    var pendingCount = 0;
    state.candidates.forEach(function (candidate) {
      if (candidate.status === "pending") pendingCount += 1;
    });
    return pendingCount;
  }

  function syncTabCountsInPlace() {
    var update = state.pendingUpdate;
    if (state.candidatesTabEl) {
      var candidateCount =
        update && typeof update.pendingCandidates === "number"
          ? update.pendingCandidates
          : getPendingCandidatesCount();
      state.candidatesTabEl.textContent = "待审候选 (" + candidateCount + ")";
    }
    if (state.assetsTabEl) {
      var lessonCount =
        update && typeof update.activeLessons === "number"
          ? update.activeLessons
          : state.lessons.length;
      state.assetsTabEl.textContent = "记忆与资产 (" + lessonCount + ")";
    }
  }

  function renderNotice() {
    var notice = state.notice;
    var box = el("div", cls("notice") + " " + cls("notice-" + (notice.type || "info")));
    box.setAttribute("role", notice.type === "error" ? "alert" : "status");
    box.appendChild(el("span", cls("notice-text"), notice.text));
    return box;
  }

  function renderTabs() {
    var nav = el("nav", cls("tabs"));
    nav.setAttribute("role", "tablist");
    state.candidatesTabEl = null;
    state.assetsTabEl = null;
    var pendingCount = getPendingCandidatesCount();
    var tabs = [
      { key: "candidates", label: "待审候选 (" + pendingCount + ")" },
      { key: "assets", label: "记忆与资产 (" + state.lessons.length + ")" },
      { key: "diagnostics", label: "预算与诊断" },
    ];
    tabs.forEach(function (tab) {
      var active = state.activeTab === tab.key;
      var button = el(
        "button",
        cls("tab") + (active ? " " + cls("tab-active") : ""),
        tab.label,
      );
      button.setAttribute("type", "button");
      button.setAttribute("role", "tab");
      button.setAttribute("aria-selected", active ? "true" : "false");
      button.addEventListener("click", function () {
        if (state.activeTab === tab.key) return;
        state.activeTab = tab.key;
        render();
      });
      if (tab.key === "candidates") state.candidatesTabEl = button;
      else if (tab.key === "assets") state.assetsTabEl = button;
      nav.appendChild(button);
    });
    syncTabCountsInPlace();
    return nav;
  }

  function renderCandidatesToolbar() {
    var bar = el("div", cls("toolbar"));
    var row = el("div", cls("toolbar-row"));
    row.appendChild(el("span", cls("toolbar-label"), "状态"));
    var select = el("select", cls("select"));
    select.setAttribute("aria-label", "候选状态筛选");
    var filterOptions = [
      { value: "pending", label: "待审 (pending)" },
      { value: "all", label: "全部状态" },
    ];
    filterOptions.forEach(function (item) {
      var option = el("option", "", item.label);
      option.value = item.value;
      if (item.value === state.candidateStatus) option.setAttribute("selected", "");
      select.appendChild(option);
    });
    select.addEventListener("change", function () {
      state.candidateStatus = select.value;
      loadCandidates()
        .then(render)
        .catch(function (error) {
          reportError(error);
          render();
        });
    });
    row.appendChild(select);
    bar.appendChild(row);
    bar.appendChild(el("span", cls("toolbar-count"), "共 " + state.candidates.length + " 条"));
    return bar;
  }

  function diffLineClass(line) {
    if (line.indexOf("+++") === 0 || line.indexOf("---") === 0) {
      return cls("diff-line") + " " + cls("diff-meta");
    }
    if (line.indexOf("@@") === 0) return cls("diff-line") + " " + cls("diff-hunk");
    if (line.charAt(0) === "+") return cls("diff-line") + " " + cls("diff-add");
    if (line.charAt(0) === "-") return cls("diff-line") + " " + cls("diff-del");
    return cls("diff-line") + " " + cls("diff-context");
  }

  function renderPreview(preview) {
    var box = el("div", cls("preview"));
    var head = el("div", cls("preview-head"));
    head.appendChild(el("span", cls("preview-label"), "目标"));
    head.appendChild(
      el(
        "code",
        cls("code-inline"),
        preview.targetRelativePath || "SQLite Memory（不写仓库文件）",
      ),
    );
    if (preview.exists) {
      head.appendChild(el("span", cls("badge") + " " + cls("badge-warn"), "覆盖已有文件（自动备份）"));
    }
    box.appendChild(head);

    if (preview.budgetImpact) {
      var impact = preview.budgetImpact;
      var perFile =
        preview.budgetBefore && Number(preview.budgetBefore.perFileLimitBytes) > 0
          ? Number(preview.budgetBefore.perFileLimitBytes)
          : DEFAULT_FILE_LIMIT;
      var impactState =
        impact.exceedsFileLimit || impact.exceedsAggregateBudget
          ? "budget-danger"
          : impact.warn
            ? "budget-warn"
            : "budget-normal";
      box.appendChild(
        el(
          "div",
          cls("budget-impact-line") + " " + cls(impactState),
          "写入后 Rule 预算：" +
            formatNumber(impact.nextTotalTokens) +
            " tokens（" +
            formatPercent(impact.nextUsageRatio) +
            "）；目标文件 " +
            formatNumber(impact.nextFileBytes) +
            " B / " +
            formatNumber(perFile) +
            " B",
        ),
      );
    }

    if (Array.isArray(preview.warnings) && preview.warnings.length > 0) {
      var warningList = el("ul", cls("warnings"));
      preview.warnings.forEach(function (warning) {
        warningList.appendChild(el("li", cls("warning-item"), warning));
      });
      box.appendChild(warningList);
    }

    var diffText = typeof preview.unifiedDiff === "string" ? preview.unifiedDiff : "";
    if (diffText.trim()) {
      var diff = el("div", cls("diff"));
      diffText
        .replace(/\r\n/g, "\n")
        .replace(/\n$/, "")
        .split("\n")
        .forEach(function (line) {
          diff.appendChild(el("span", diffLineClass(line), line));
        });
      box.appendChild(diff);
    } else if (preview.targetRelativePath) {
      box.appendChild(el("p", cls("muted-note"), "目标文件内容无变化，无需写入（无 Diff）。"));
    } else {
      box.appendChild(
        el(
          "p",
          cls("muted-note"),
          "Memory 模式不生成文件 Diff；确认后将直接写入本地 SQLite，不会改动仓库文件。",
        ),
      );
    }
    return box;
  }

  function renderCandidateCard(candidate) {
    var draft = ensureDraft(candidate);
    var card = el("article", cls("card"));

    var header = el("div", cls("card-header"));
    header.appendChild(el("h3", cls("card-title"), draft.title || candidate.title || "未命名候选"));
    var badges = el("div", cls("card-badges"));
    badges.appendChild(
      el(
        "span",
        cls("badge") + " " + cls("badge-signal"),
        SIGNAL_LABELS[candidate.signalType] || candidate.signalType || "signal",
      ),
    );
    badges.appendChild(
      el(
        "span",
        cls("badge") + " " + cls("badge-tier") + " " + tierBadgeClass(candidate.recommendedTier),
        "推荐 " + (TIER_LABELS[candidate.recommendedTier] || candidate.recommendedTier),
      ),
    );
    badges.appendChild(
      el(
        "span",
        cls("badge") + " " + cls("badge-occurrence"),
        "出现 " + formatNumber(candidate.occurrenceCount || 1) + " 次",
      ),
    );
    var statusClass =
      candidate.status === "pending"
        ? "badge-muted"
        : candidate.status === "dismissed"
          ? "badge-danger"
          : "badge-ok";
    badges.appendChild(
      el(
        "span",
        cls("badge") + " " + cls(statusClass),
        STATUS_LABELS[candidate.status] || candidate.status,
      ),
    );
    header.appendChild(badges);
    card.appendChild(header);

    var repo = findRepoById(candidate.repoId);
    var repoLabel = repo ? repo.displayName || repo.rootPath || repo.repoId : candidate.repoId;
    var meta = el("div", cls("card-meta"));
    meta.appendChild(el("span", "", "仓库：" + repoLabel));
    meta.appendChild(el("span", "", "更新：" + formatTime(candidate.updatedAt)));
    meta.appendChild(
      el(
        "span",
        "",
        "置信度：" + Math.round((Number(candidate.confidence) || 0) * 100) + "%",
      ),
    );
    card.appendChild(meta);

    if (candidate.problemSummary) {
      var problemSection = el("div", cls("card-section"));
      problemSection.appendChild(el("span", cls("card-section-title"), "问题"));
      problemSection.appendChild(el("p", cls("card-summary"), candidate.problemSummary));
      card.appendChild(problemSection);
    }
    if (candidate.errorSignature) {
      card.appendChild(el("pre", cls("card-code"), candidate.errorSignature));
    }
    if (candidate.resolutionSummary) {
      var fixSection = el("div", cls("card-section"));
      fixSection.appendChild(el("span", cls("card-section-title"), "方案"));
      fixSection.appendChild(el("p", cls("card-summary"), candidate.resolutionSummary));
      card.appendChild(fixSection);
    }

    var actions = el("div", cls("card-actions"));
    var tierSelect = el("select", cls("select"));
    tierSelect.setAttribute("aria-label", "目标层级");
    TARGET_MODES.forEach(function (mode) {
      var option = el("option", "", mode.label);
      option.value = mode.value;
      if (mode.value === draft.targetMode) option.setAttribute("selected", "");
      tierSelect.appendChild(option);
    });
    tierSelect.addEventListener("change", function () {
      draft.targetMode = tierSelect.value;
      updateDraftDirty(draft);
      render();
    });
    actions.appendChild(tierSelect);

    var previewBusy = isPending("preview:" + candidate.id);
    var previewBtn = el(
      "button",
      cls("button") + " " + cls("button-secondary"),
      previewBusy ? "生成中…" : "预览 Diff",
    );
    previewBtn.setAttribute("type", "button");
    if (previewBusy) previewBtn.setAttribute("disabled", "");
    previewBtn.addEventListener("click", function () {
      void handlePreview(candidate.id);
    });
    actions.appendChild(previewBtn);

    if (candidate.status === "pending") {
      var applyBusy = isPending("apply:" + candidate.id);
      var writesFile = draft.targetMode !== "memory";
      var applyBtn = el(
        "button",
        cls("button") + " " + cls("button-primary"),
        applyBusy ? "处理中…" : writesFile ? "确认落盘" : "确认入库",
      );
      applyBtn.setAttribute("type", "button");
      if (applyBusy) applyBtn.setAttribute("disabled", "");
      applyBtn.addEventListener("click", function () {
        void handleApply(candidate.id);
      });
      actions.appendChild(applyBtn);

      var dismissBusy = isPending("dismiss:" + candidate.id);
      var dismissBtn = el(
        "button",
        cls("button") + " " + cls("button-danger"),
        dismissBusy ? "忽略中…" : "忽略",
      );
      dismissBtn.setAttribute("type", "button");
      if (dismissBusy) dismissBtn.setAttribute("disabled", "");
      dismissBtn.addEventListener("click", function () {
        void handleDismiss(candidate.id);
      });
      actions.appendChild(dismissBtn);
    }
    card.appendChild(actions);

    var details = el("details", cls("editor"));
    if (state.expanded[candidate.id]) details.setAttribute("open", "");
    details.addEventListener("toggle", function () {
      state.expanded[candidate.id] = details.open;
    });
    details.appendChild(el("summary", cls("editor-summary"), "编辑标题 / Slug / Markdown 草稿"));
    var editorBody = el("div", cls("editor-body"));

    var titleInput = el("input", cls("input"));
    titleInput.setAttribute("type", "text");
    titleInput.setAttribute("aria-label", "候选标题");
    titleInput.value = draft.title;
    titleInput.addEventListener("input", function () {
      draft.title = titleInput.value;
      updateDraftDirty(draft);
    });
    editorBody.appendChild(buildField("标题", titleInput));

    var slugInput = el("input", cls("input"));
    slugInput.setAttribute("type", "text");
    slugInput.setAttribute("aria-label", "Slug");
    slugInput.setAttribute("placeholder", "留空则按标题自动生成");
    slugInput.value = draft.slug;
    slugInput.addEventListener("input", function () {
      draft.slug = slugInput.value;
      updateDraftDirty(draft);
    });
    editorBody.appendChild(buildField("Slug（文件名）", slugInput));

    var markdownInput = el("textarea", cls("textarea"));
    markdownInput.setAttribute("aria-label", "Markdown 草稿");
    markdownInput.setAttribute("rows", "8");
    markdownInput.value = draft.markdownContent;
    markdownInput.addEventListener("input", function () {
      draft.markdownContent = markdownInput.value;
      updateDraftDirty(draft);
    });
    editorBody.appendChild(
      buildField(
        "Markdown 内容",
        markdownInput,
        "写入 .agents/rules 或 .agents/skills 的正文；Memory 模式下仅作为记录内容保存。",
      ),
    );

    details.appendChild(editorBody);
    card.appendChild(details);

    var preview = state.previews[candidate.id];
    if (preview) card.appendChild(renderPreview(preview));
    return card;
  }

  function renderCandidatesPanel(panel) {
    panel.appendChild(renderCandidatesToolbar());
    if (state.candidates.length === 0) {
      panel.appendChild(
        el(
          "div",
          cls("empty-state"),
          state.candidateStatus === "pending"
            ? "暂无待审候选。运行一次任务或点击「同步」以处理 Hook 捕获的事件。"
            : "暂无候选记录。",
        ),
      );
      return;
    }
    state.candidates.forEach(function (candidate) {
      panel.appendChild(renderCandidateCard(candidate));
    });
  }

  function renderManualForm() {
    var form = el("form", cls("form-grid"));
    var draft = state.manualDraft;

    var titleInput = el("input", cls("input"));
    titleInput.setAttribute("type", "text");
    titleInput.setAttribute("aria-label", "标题");
    titleInput.setAttribute("placeholder", "一句话总结可复用的经验");
    titleInput.value = draft.title;
    titleInput.addEventListener("input", function () {
      draft.title = titleInput.value;
    });
    form.appendChild(buildField("标题 *", titleInput));

    var problemInput = el("textarea", cls("textarea"));
    problemInput.setAttribute("aria-label", "问题");
    problemInput.setAttribute("rows", "3");
    problemInput.setAttribute("placeholder", "遇到的问题、报错或误区");
    problemInput.value = draft.problem;
    problemInput.addEventListener("input", function () {
      draft.problem = problemInput.value;
    });
    form.appendChild(buildField("问题 *", problemInput));

    var solutionInput = el("textarea", cls("textarea"));
    solutionInput.setAttribute("aria-label", "方案");
    solutionInput.setAttribute("rows", "3");
    solutionInput.setAttribute("placeholder", "解决步骤或正确做法");
    solutionInput.value = draft.solution;
    solutionInput.addEventListener("input", function () {
      draft.solution = solutionInput.value;
    });
    form.appendChild(buildField("方案 *", solutionInput));

    var errorInput = el("input", cls("input"));
    errorInput.setAttribute("type", "text");
    errorInput.setAttribute("aria-label", "错误签名");
    errorInput.setAttribute("placeholder", "可选，如 error TS2304");
    errorInput.value = draft.errorSignature;
    errorInput.addEventListener("input", function () {
      draft.errorSignature = errorInput.value;
    });
    form.appendChild(buildField("错误签名（可选）", errorInput));

    var tagsInput = el("input", cls("input"));
    tagsInput.setAttribute("type", "text");
    tagsInput.setAttribute("aria-label", "标签");
    tagsInput.setAttribute("placeholder", "用逗号分隔，如 typescript, build");
    tagsInput.value = draft.tags;
    tagsInput.addEventListener("input", function () {
      draft.tags = tagsInput.value;
    });
    form.appendChild(buildField("标签（可选）", tagsInput));

    var tierSelect = el("select", cls("select"));
    tierSelect.setAttribute("aria-label", "记录层级");
    var manualTiers = [
      { value: "memory", label: "Memory（直接写入本地 SQLite）" },
      { value: "rule", label: "Rule（创建待审候选，不直接落盘）" },
      { value: "skill", label: "Skill（创建待审候选，不直接落盘）" },
    ];
    manualTiers.forEach(function (item) {
      var option = el("option", "", item.label);
      option.value = item.value;
      if (item.value === draft.tier) option.setAttribute("selected", "");
      tierSelect.appendChild(option);
    });
    tierSelect.addEventListener("change", function () {
      draft.tier = tierSelect.value;
    });
    form.appendChild(
      buildField(
        "层级",
        tierSelect,
        "Rule / Skill 必须经过「待审候选」预览确认后才会写入仓库文件。",
      ),
    );

    var actions = el("div", cls("form-actions"));
    var submitBusy = isPending("manual");
    var submitBtn = el(
      "button",
      cls("button") + " " + cls("button-primary"),
      submitBusy ? "保存中…" : "保存记录",
    );
    submitBtn.setAttribute("type", "submit");
    if (submitBusy) submitBtn.setAttribute("disabled", "");
    actions.appendChild(submitBtn);
    form.appendChild(actions);
    form.addEventListener("submit", function (event) {
      void handleManualSubmit(event);
    });
    return form;
  }

  function renderLessonCard(lesson) {
    var card = el("article", cls("card"));

    var header = el("div", cls("card-header"));
    header.appendChild(el("h3", cls("card-title"), lesson.title || "未命名记忆"));
    var badges = el("div", cls("card-badges"));
    badges.appendChild(
      el(
        "span",
        cls("badge") + " " + tierBadgeClass(lesson.tier),
        TIER_LABELS[lesson.tier] || lesson.tier,
      ),
    );
    if (lesson.status && lesson.status !== "active") {
      badges.appendChild(
        el(
          "span",
          cls("badge") + " " + cls("badge-muted"),
          LESSON_STATUS_LABELS[lesson.status] || lesson.status,
        ),
      );
    }
    if (typeof lesson.score === "number") {
      badges.appendChild(
        el("span", cls("badge") + " " + cls("badge-primary"), "相关度 " + Math.round(lesson.score)),
      );
    }
    header.appendChild(badges);
    card.appendChild(header);

    var meta = el("div", cls("lesson-meta"));
    meta.appendChild(el("span", "", "命中 " + formatNumber(lesson.hitCount || 0) + " 次"));
    meta.appendChild(
      el(
        "span",
        "",
        "最近命中：" + (lesson.lastHitAt ? formatTime(lesson.lastHitAt) : "尚未命中"),
      ),
    );
    meta.appendChild(el("span", "", "Slug：" + (lesson.slug || "—")));
    meta.appendChild(el("span", "", "更新：" + formatTime(lesson.updatedAt)));
    card.appendChild(meta);

    card.appendChild(
      el(
        "code",
        cls("target-path"),
        lesson.targetPath
          ? "目标文件：" + lesson.targetPath
          : "存储位置：仅本地 SQLite Memory（无关联文件）",
      ),
    );

    if (lesson.problem) {
      var problemSection = el("div", cls("card-section"));
      problemSection.appendChild(el("span", cls("card-section-title"), "问题"));
      problemSection.appendChild(el("p", cls("lesson-problem"), lesson.problem));
      card.appendChild(problemSection);
    }
    if (lesson.errorSignature) {
      card.appendChild(el("pre", cls("card-code"), lesson.errorSignature));
    }
    if (lesson.solution) {
      var solutionSection = el("div", cls("card-section"));
      solutionSection.appendChild(el("span", cls("card-section-title"), "方案"));
      solutionSection.appendChild(el("p", cls("lesson-solution"), lesson.solution));
      card.appendChild(solutionSection);
    }
    if (Array.isArray(lesson.tags) && lesson.tags.length > 0) {
      var tags = el("div", cls("tags"));
      lesson.tags.forEach(function (tag) {
        tags.appendChild(el("span", cls("tag"), tag));
      });
      card.appendChild(tags);
    }

    if (lesson.status === "active") {
      var actions = el("div", cls("card-actions"));
      var archiveBusy = isPending("archive:" + lesson.id);
      var archiveBtn = el(
        "button",
        cls("button") + " " + cls("button-danger"),
        archiveBusy ? "归档中…" : "归档",
      );
      archiveBtn.setAttribute("type", "button");
      if (archiveBusy) archiveBtn.setAttribute("disabled", "");
      archiveBtn.addEventListener("click", function () {
        void handleArchive(lesson.id);
      });
      actions.appendChild(archiveBtn);
      card.appendChild(actions);
    }
    return card;
  }

  function renderLessonsPanel(panel) {
    var toolbar = el("div", cls("toolbar"));
    var form = el("form", cls("toolbar-row"));
    form.setAttribute("role", "search");
    var searchInput = el("input", cls("input"));
    searchInput.setAttribute("type", "search");
    searchInput.setAttribute("aria-label", "搜索记忆与资产");
    searchInput.setAttribute("placeholder", "搜索标题、错误签名、标签、方案…");
    searchInput.value = state.lessonQuery;
    searchInput.addEventListener("input", function () {
      state.lessonQuery = searchInput.value;
    });
    form.appendChild(searchInput);
    var searchBtn = el("button", cls("button"), "搜索");
    searchBtn.setAttribute("type", "submit");
    form.appendChild(searchBtn);
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      state.lessonQuery = searchInput.value;
      loadLessons()
        .then(render)
        .catch(function (error) {
          reportError(error);
          render();
        });
    });
    toolbar.appendChild(form);

    var tierSelect = el("select", cls("select") + " " + cls("toolbar-select"));
    tierSelect.setAttribute("aria-label", "按层级筛选");
    var tierOptions = [
      { value: "", label: "全部层级" },
      { value: "rule", label: "Rule" },
      { value: "skill", label: "Skill" },
      { value: "memory", label: "Memory" },
    ];
    tierOptions.forEach(function (item) {
      var option = el("option", "", item.label);
      option.value = item.value;
      if (item.value === state.lessonTier) option.setAttribute("selected", "");
      tierSelect.appendChild(option);
    });
    tierSelect.addEventListener("change", function () {
      state.lessonTier = tierSelect.value;
      loadLessons()
        .then(render)
        .catch(function (error) {
          reportError(error);
          render();
        });
    });
    toolbar.appendChild(tierSelect);

    var toggleBtn = el(
      "button",
      cls("button") + " " + cls("button-primary"),
      state.lessonFormOpen ? "收起手动记录" : "+ 手动记录",
    );
    toggleBtn.setAttribute("type", "button");
    toggleBtn.addEventListener("click", function () {
      state.lessonFormOpen = !state.lessonFormOpen;
      render();
    });
    toolbar.appendChild(toggleBtn);
    panel.appendChild(toolbar);

    if (state.lessonFormOpen) panel.appendChild(renderManualForm());

    if (state.lessons.length === 0) {
      panel.appendChild(
        el(
          "div",
          cls("empty-state"),
          state.lessonQuery.trim() ? "未找到匹配的记忆或资产。" : "暂无记忆或资产。",
        ),
      );
      return;
    }
    state.lessons.forEach(function (lesson) {
      panel.appendChild(renderLessonCard(lesson));
    });
  }

  function renderBudgetSection() {
    var section = el("section", cls("section"));
    section.appendChild(el("h3", cls("section-title"), "Rule 上下文预算"));
    var info = getBudgetInfo();
    var hero = el("div", cls("budget-hero"));
    var heroTop = el("div", cls("budget-hero-top"));
    heroTop.appendChild(
      el(
        "span",
        cls("budget-hero-value"),
        formatNumber(info.tokens) +
          " / " +
          formatNumber(info.limit) +
          " tokens（" +
          formatPercent(info.ratio) +
          "）",
      ),
    );
    var badgeClass =
      info.stateName === "danger"
        ? "badge-danger"
        : info.stateName === "warn"
          ? "badge-warn"
          : "badge-ok";
    var badgeText =
      info.stateName === "danger" ? "超预算" : info.stateName === "warn" ? "接近上限" : "健康";
    heroTop.appendChild(el("span", cls("badge") + " " + cls(badgeClass), badgeText));
    hero.appendChild(heroTop);
    hero.appendChild(renderBudgetBar(info.ratio, info.stateName, false));

    var recommendationText = "未选择仓库或尚未扫描到 Rule 文件。";
    if (info.budget) {
      if (info.budget.recommendation === "over_budget_demote") {
        recommendationText = "建议：将低频细节降级为 Skill 或 Memory，避免继续膨胀 Rule 上下文。";
      } else if (info.budget.recommendation === "warn_prefer_skill_or_memory") {
        recommendationText = "建议：Rule 预算接近上限，新经验优先写入 Skill 或 Memory。";
      } else {
        recommendationText = "建议：预算健康，可继续沉淀短小精悍的 Rule。";
      }
    } else if (state.overview && state.overview.budgetError) {
      recommendationText = "预算扫描失败：" + state.overview.budgetError;
    }
    hero.appendChild(el("p", cls("budget-recommendation"), recommendationText));
    section.appendChild(hero);

    var files = info.budget && Array.isArray(info.budget.files) ? info.budget.files : [];
    if (files.length === 0) {
      section.appendChild(
        el(
          "p",
          cls("muted-note"),
          info.budget
            ? "当前仓库与全局配置中未发现 AGENTS.md / GEMINI.md / rules 文件。"
            : "选择仓库后显示 Rule 文件明细。",
        ),
      );
      return section;
    }
    var perFileLimit =
      Number(info.budget.perFileLimitBytes) > 0
        ? Number(info.budget.perFileLimitBytes)
        : DEFAULT_FILE_LIMIT;
    var list = el("div", cls("rule-list"));
    files.forEach(function (file) {
      var item = el("div", cls("rule-item"));
      var head = el("div", cls("rule-head"));
      head.appendChild(el("span", cls("rule-path"), file.relativePath || file.path));
      head.appendChild(
        el(
          "span",
          cls("badge") + " " + cls(file.scope === "global" ? "badge-muted" : "badge-primary"),
          file.scope === "global" ? "全局" : "工作区",
        ),
      );
      if (file.overFileLimit) {
        head.appendChild(el("span", cls("badge") + " " + cls("badge-danger"), "超过 24 KB"));
      } else if (file.nearFileLimit) {
        head.appendChild(el("span", cls("badge") + " " + cls("badge-warn"), "接近 24 KB"));
      }
      item.appendChild(head);
      var meta = el("div", cls("rule-meta"));
      meta.appendChild(
        el(
          "span",
          "",
          formatNumber(file.bytes) + " B / " + formatNumber(perFileLimit) + " B",
        ),
      );
      meta.appendChild(el("span", "", formatNumber(file.estimatedTokens) + " tokens"));
      item.appendChild(meta);
      if (Array.isArray(file.includeRefs) && file.includeRefs.length > 0) {
        var refs = el("div", cls("rule-refs"));
        refs.appendChild(el("span", cls("toolbar-label"), "@include"));
        file.includeRefs.forEach(function (ref) {
          refs.appendChild(el("span", cls("chip"), ref));
        });
        item.appendChild(refs);
      }
      list.appendChild(item);
    });
    section.appendChild(list);
    return section;
  }

  function renderStatsSection() {
    var section = el("section", cls("section"));
    section.appendChild(el("h3", cls("section-title"), "本地 DB / Hook 诊断"));
    var overview = state.overview;
    if (!overview) {
      section.appendChild(el("p", cls("muted-note"), "尚未加载诊断数据。"));
      return section;
    }
    var stats = overview.stats || {};
    var items = [
      { label: "仓库数", value: stats.repos },
      { label: "工具事件", value: stats.toolEvents },
      { label: "候选总数", value: stats.candidates },
      { label: "待审候选", value: stats.pendingCandidates },
      { label: "记忆总数", value: stats.lessons },
      { label: "活跃记忆", value: stats.activeLessons },
      { label: "审计日志", value: stats.auditLogs },
      { label: "抓取游标", value: stats.ingestCursors },
    ];
    var grid = el("div", cls("stats-grid"));
    items.forEach(function (item) {
      var cell = el("div", cls("stat"));
      cell.appendChild(el("span", cls("stat-label"), item.label));
      cell.appendChild(el("span", cls("stat-value"), formatNumber(item.value || 0)));
      grid.appendChild(cell);
    });
    section.appendChild(grid);

    var activeRepo = overview.activeRepo;
    section.appendChild(
      el(
        "p",
        cls("section-note"),
        "当前仓库：" +
          (activeRepo
            ? (activeRepo.displayName || activeRepo.repoId) + " · " + activeRepo.rootPath
            : "未选择（统计数据为全局）"),
      ),
    );
    section.appendChild(
      el(
        "p",
        cls("section-note"),
        "最近 Spool 同步：" +
          (overview.spoolLastDrain ? formatTime(overview.spoolLastDrain) : "尚未同步"),
      ),
    );
    if (overview.dataDir) {
      var dataLine = el("p", cls("section-note"));
      dataLine.appendChild(el("span", "", "数据目录："));
      dataLine.appendChild(el("code", cls("code-inline"), overview.dataDir));
      section.appendChild(dataLine);
    }
    if (overview.globalStats && activeRepo) {
      section.appendChild(
        el(
          "p",
          cls("section-note"),
          "全局统计：候选 " +
            formatNumber(overview.globalStats.candidates || 0) +
            " · 待审 " +
            formatNumber(overview.globalStats.pendingCandidates || 0) +
            " · 记忆 " +
            formatNumber(overview.globalStats.lessons || 0) +
            " · 审计 " +
            formatNumber(overview.globalStats.auditLogs || 0),
        ),
      );
    }
    return section;
  }

  function renderProvidersSection() {
    var section = el("section", cls("section"));
    var title = el("h3", cls("section-title"));
    title.appendChild(el("span", "", "Powertools AI Providers"));
    title.appendChild(
      el("span", cls("badge") + " " + cls("badge-muted"), "Phase 2 预览 · 只读 · 非敏感元数据"),
    );
    section.appendChild(title);
    section.appendChild(
      el(
        "p",
        cls("section-note"),
        "仅只读展示 ai-providers.json 中脱敏后的提供商、协议、Base URL 与模型列表；不会修改 Powertools 配置，也不读取或显示 API Key。",
      ),
    );

    var meta = state.overview ? state.overview.powertoolsMeta : null;
    if (!meta) {
      section.appendChild(el("p", cls("muted-note"), "尚未加载提供商元数据。"));
      return section;
    }
    if (meta.path) {
      var pathLine = el("p", cls("section-note"));
      pathLine.appendChild(el("span", "", "元数据文件："));
      pathLine.appendChild(el("code", cls("code-inline"), meta.path));
      section.appendChild(pathLine);
    }
    var providers = Array.isArray(meta.providers) ? meta.providers : [];
    if (!meta.available || providers.length === 0) {
      section.appendChild(
        el(
          "p",
          cls("muted-note"),
          meta.available
            ? "ai-providers.json 中未发现可展示的提供商条目。"
            : "未检测到可读的 ai-providers.json（Phase 2 只读预览不可用）。",
        ),
      );
      return section;
    }

    var list = el("div", cls("provider-list"));
    providers.forEach(function (provider) {
      var item = el("div", cls("provider-item"));
      var head = el("div", cls("provider-head"));
      head.appendChild(
        el("span", cls("provider-name"), provider.name || provider.id || "未命名提供商"),
      );
      if (provider.protocol) {
        head.appendChild(el("span", cls("badge") + " " + cls("badge-primary"), provider.protocol));
      }
      item.appendChild(head);

      var metaLine = el("div", cls("provider-meta"));
      if (provider.id) metaLine.appendChild(el("span", "", "ID：" + provider.id));
      if (provider.baseUrl) metaLine.appendChild(el("span", "", "Base URL：" + provider.baseUrl));
      item.appendChild(metaLine);

      var modelsBox = el("div", cls("provider-models"));
      modelsBox.appendChild(el("span", cls("toolbar-label"), "模型"));
      if (Array.isArray(provider.models) && provider.models.length > 0) {
        provider.models.forEach(function (model) {
          modelsBox.appendChild(el("span", cls("chip"), model));
        });
      } else {
        modelsBox.appendChild(el("span", cls("muted-note"), "未列出"));
      }
      item.appendChild(modelsBox);
      list.appendChild(item);
    });
    section.appendChild(list);
    section.appendChild(
      el(
        "p",
        cls("provider-note"),
        "Read-only 元数据预览（Phase 2）。如需增删或测试提供商，请前往 Powertools 管理页面操作。",
      ),
    );
    return section;
  }

  function renderDiagnosticsPanel(panel) {
    panel.appendChild(renderBudgetSection());
    panel.appendChild(renderStatsSection());
    panel.appendChild(renderProvidersSection());
  }

  function render() {
    var root = state.root;
    if (!root) return;
    clearNode(root);
    root.appendChild(renderTopbar());
    var bannerSlot = ensureUpdateBannerSlot();
    syncUpdateBannerInPlace();
    root.appendChild(bannerSlot);
    if (state.notice) root.appendChild(renderNotice());
    root.appendChild(renderTabs());
    var panel = el("section", cls("panel"));
    panel.setAttribute("role", "tabpanel");
    if (state.activeTab === "candidates") renderCandidatesPanel(panel);
    else if (state.activeTab === "assets") renderLessonsPanel(panel);
    else renderDiagnosticsPanel(panel);
    root.appendChild(panel);
  }

  function boot() {
    var root = document.getElementById("ptmod-auto-skill-root");
    if (!root) root = document.querySelector("." + cls("root"));
    if (!root) {
      root = el("main", cls("root"));
      root.setAttribute("id", "ptmod-auto-skill-root");
      document.body.appendChild(root);
    }
    state.root = root;
    state.token = readToken();
    subscribeWorkspace();
    if (!state.token) {
      setNotice(
        "error",
        "未找到 Sidecar Token：请通过 Antigravity Sidecar 面板打开，或在 URL 中附加 ?token=... 参数。",
      );
    }
    render();
    void refreshAll();
    startPolling();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
