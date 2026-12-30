/**
 * Safe HTML, CSS, and pure-DOM inline JS fragments for the Headrace v1.6.0
 * Unified Multi-Harness Sessions Explorer filter bar & interactive session list.
 *
 * Security & compatibility invariants:
 * - Pure DOM ONLY (`createElement`, `textContent`, `replaceChildren`, `className`)
 * - ZERO `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`
 * - ZERO `querySelector`, `classList`, `eval`, `new Function`, `localStorage`, `sessionStorage`, `document.cookie`
 * - Backward-compatible: `#active-sessions-list.children[0]` remains the first rendered session item,
 *   and stalled rows preserve `"STALLED (" + st.tool + "): " + st.stopReason` + `"Handoff"` button.
 */

export function renderSessionsStylesCss(): string {
  return `
    .sessions-filter-bar {
      display: grid;
      gap: 6px;
      margin-bottom: 8px;
    }
    .sessions-chip-row {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      align-items: center;
    }
    button.sessions-chip {
      background: var(--surface-2);
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 2px 8px;
      font-size: 11px;
      font-family: var(--mono);
      font-weight: 600;
      cursor: pointer;
    }
    button.sessions-chip:hover {
      color: var(--text);
      border-color: var(--accent);
    }
    button.sessions-chip.active {
      background: var(--accent);
      color: #06121f;
      border-color: var(--accent);
      font-weight: 700;
    }
    .sessions-chip-label {
      font-size: 10px;
      color: var(--muted);
      font-family: var(--mono);
      text-transform: uppercase;
      margin-right: 2px;
    }
  `;
}

export function renderSessionsFilterBarHtml(): string {
  return `<div class="sessions-filter-bar" id="sessions-filter-bar" role="region" aria-label="Filter Sessions">
        <div class="sessions-chip-row" id="sessions-status-chips">
          <button class="sessions-chip active" id="sessions-status-all" type="button">All</button>
          <button class="sessions-chip" id="sessions-status-active" type="button">Active</button>
          <button class="sessions-chip" id="sessions-status-stalled" type="button">Stalled</button>
        </div>
        <div class="sessions-chip-row" id="sessions-tool-chips">
          <button class="sessions-chip active" id="sessions-tool-all" type="button">All Tools</button>
          <button class="sessions-chip" id="sessions-tool-claude" type="button">claude</button>
          <button class="sessions-chip" id="sessions-tool-codex" type="button">codex</button>
          <button class="sessions-chip" id="sessions-tool-antigravity" type="button">antigravity</button>
          <button class="sessions-chip" id="sessions-tool-gemini" type="button">gemini</button>
        </div>
        <div class="sessions-chip-row" id="sessions-repo-chips" style="display:none;"></div>
      </div>`;
}

export function renderSessionsScriptJs(): string {
  return `(function () {
      const VALID_STATUSES = ["all", "active", "stalled"];
      const VALID_TOOLS = ["", "claude", "codex", "antigravity", "gemini"];

      let currentStatus = "all";
      let currentTool = "";
      let currentRepo = "";
      let cachedSessions = [];
      let knownRepos = [];
      let sessionsReqSeq = 0;
      let sessionsInteractionEpoch = 0;
      let sessionsFilterDirty = false;
      let hasAuthoritativeRemoteSessions = false;
      let activeSessionsAbort = null;

      function sessEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function sessOn(node, eventName, handler) {
        if (node && typeof node.addEventListener === "function") {
          node.addEventListener(eventName, handler);
        }
      }

      function sessFmtTokens(n) {
        if (typeof fmtTokens === "function") return fmtTokens(n);
        const v = Number(n || 0);
        if (!Number.isFinite(v) || v <= 0) return "0";
        if (v >= 1000000) return (v / 1000000).toFixed(2) + "M";
        if (v >= 1000) return (v / 1000).toFixed(1) + "k";
        return String(Math.round(v));
      }

      function sessInferTool(item) {
        if (!item || typeof item !== "object") return "claude";
        const t = typeof item.tool === "string" ? item.tool.toLowerCase() : "";
        if (t === "claude" || t === "codex" || t === "antigravity" || t === "gemini") {
          return t;
        }
        const src = typeof item.source === "string" ? item.source.toLowerCase() : "";
        if (src.includes("claude")) return "claude";
        if (src.includes("codex")) return "codex";
        if (src.includes("antigravity") || src.includes("agy")) return "antigravity";
        if (src.includes("gemini")) return "gemini";
        const prov = typeof item.provider === "string" ? item.provider.toLowerCase() : "";
        if (prov === "anthropic") return "claude";
        if (prov === "openai") return "codex";
        if (prov === "antigravity") return "antigravity";
        if (prov === "google") return "gemini";
        return prov || "claude";
      }

      function sessSafeRepoBasename(raw) {
        if (typeof raw !== "string") return "";
        const cleaned = raw.trim();
        if (!cleaned) return "";
        const norm = cleaned.replace(/\\\\+/g, "/").replace(/\\/+$/, "");
        const base = norm.includes("/") ? norm.slice(norm.lastIndexOf("/") + 1) : norm;
        if (!base || base === "." || base === ".." || base === "unknown") return "";
        return base;
      }

      function sessNormalizeFromUsage(activeSessions, stalledSessions) {
        const merged = new Map();
        const actList = Array.isArray(activeSessions) ? activeSessions : [];
        const stlList = Array.isArray(stalledSessions) ? stalledSessions : [];

        for (let i = 0; i < actList.length; i += 1) {
          const s = actList[i];
          if (!s || typeof s !== "object") continue;
          const tool = sessInferTool(s);
          const sessionId = String(s.sessionId || "");
          const key = tool + ":" + (sessionId || String(i));
          const repo = sessSafeRepoBasename(s.repo || s.cwd) || "unknown";
          const status = String(s.status || "active");
          const isStalled = status === "stalled";
          merged.set(key, {
            sessionId,
            tool,
            provider: String(s.provider || tool),
            state: isStalled ? "stalled" : "active",
            activityState: status,
            idle: !isStalled && status === "idle",
            ageHuman: typeof s.ageHuman === "string" ? s.ageHuman : "",
            repo,
            accountLabel: String(s.accountLabel || s.provider || tool),
            profileLabel: typeof s.profileLabel === "string" ? s.profileLabel : "",
            model: typeof s.model === "string" ? s.model : "",
            stopReason: typeof s.stopReason === "string" ? s.stopReason : "",
            stallDetail: typeof s.stallDetail === "string" ? s.stallDetail : "",
            usage: s.usage && typeof s.usage === "object" ? s.usage : null,
            handoffTarget: s.handoffTarget && typeof s.handoffTarget === "object" ? s.handoffTarget : null,
            recommendedAccountId: typeof s.recommendedAccountId === "string" ? s.recommendedAccountId : "",
          });
        }

        for (let i = 0; i < stlList.length; i += 1) {
          const st = stlList[i];
          if (!st || typeof st !== "object") continue;
          const tool = sessInferTool(st);
          const sessionId = String(st.sessionId || "");
          const key = tool + ":" + (sessionId || "stalled-" + String(i));
          const repo = sessSafeRepoBasename(st.repo || st.cwd || st.workspaceId) || "unknown";
          const prev = merged.get(key);
          const recId =
            (st.handoffTarget && st.handoffTarget.accountId) ||
            (typeof st.recommendedAccountId === "string" ? st.recommendedAccountId : "");
          merged.set(key, {
            sessionId,
            tool,
            provider: String(st.provider || (prev && prev.provider) || tool),
            state: "stalled",
            activityState: "stalled",
            idle: false,
            ageHuman: typeof st.ageHuman === "string" ? st.ageHuman : (prev ? prev.ageHuman : ""),
            repo: repo !== "unknown" ? repo : (prev ? prev.repo : "unknown"),
            accountLabel: String(st.accountLabel || (prev && prev.accountLabel) || tool),
            profileLabel: (prev && prev.profileLabel) || "",
            model: typeof st.model === "string" ? st.model : (prev ? prev.model : ""),
            stopReason: String(st.stopReason || "rate_limit_burst"),
            stallDetail: String(st.stallDetail || st.detail || ""),
            usage: (st.usage && typeof st.usage === "object" ? st.usage : null) || (prev ? prev.usage : null),
            handoffTarget:
              (st.handoffTarget && typeof st.handoffTarget === "object" ? st.handoffTarget : null) ||
              (prev ? prev.handoffTarget : null),
            recommendedAccountId: recId || (prev ? prev.recommendedAccountId : ""),
          });
        }

        return [...merged.values()];
      }

      function sessUpdateChipClasses() {
        const statusMap = {
          all: "sessions-status-all",
          active: "sessions-status-active",
          stalled: "sessions-status-stalled",
        };
        for (let i = 0; i < VALID_STATUSES.length; i += 1) {
          const st = VALID_STATUSES[i];
          const btn = document.getElementById(statusMap[st]);
          if (btn) {
            btn.className = currentStatus === st ? "sessions-chip active" : "sessions-chip";
          }
        }

        const toolMap = {
          "": "sessions-tool-all",
          claude: "sessions-tool-claude",
          codex: "sessions-tool-codex",
          antigravity: "sessions-tool-antigravity",
          gemini: "sessions-tool-gemini",
        };
        for (let i = 0; i < VALID_TOOLS.length; i += 1) {
          const t = VALID_TOOLS[i];
          const btn = document.getElementById(toolMap[t]);
          if (btn) {
            btn.className = currentTool === t ? "sessions-chip active" : "sessions-chip";
          }
        }
      }

      function sessRenderRepoChips() {
        const row = document.getElementById("sessions-repo-chips");
        if (!row) return;
        if (typeof row.replaceChildren === "function") {
          row.replaceChildren();
        }
        const concreteRepos = knownRepos.filter((r) => r && r !== "unknown");
        if (concreteRepos.length === 0) {
          if (row.style) row.style.display = "none";
          return;
        }
        if (row.style) row.style.display = "flex";
        row.append(sessEl("span", "sessions-chip-label", "Repo:"));

        const allRepoBtn = sessEl(
          "button",
          currentRepo === "" ? "sessions-chip active" : "sessions-chip",
          "All Repos",
        );
        allRepoBtn.type = "button";
        sessOn(allRepoBtn, "click", () => {
          setFilter({ repo: "" });
        });
        row.append(allRepoBtn);

        const visibleRepos = concreteRepos.slice(0, 12);
        for (let i = 0; i < visibleRepos.length; i += 1) {
          const repoName = visibleRepos[i];
          const btn = sessEl(
            "button",
            currentRepo === repoName ? "sessions-chip active" : "sessions-chip",
            repoName,
          );
          btn.type = "button";
          sessOn(btn, "click", () => {
            setFilter({ repo: currentRepo === repoName ? "" : repoName });
          });
          row.append(btn);
        }
      }

      function sessCollectReposFromList(list) {
        const set = new Set();
        for (let i = 0; i < list.length; i += 1) {
          const r = list[i] && typeof list[i].repo === "string" ? list[i].repo : "";
          if (r && r !== "unknown") set.add(r);
        }
        return [...set].sort();
      }

      function sessRenderList(items) {
        const listEl = document.getElementById("active-sessions-list");
        if (!listEl) return;
        if (typeof listEl.replaceChildren === "function") {
          listEl.replaceChildren();
        }

        const filtered = (Array.isArray(items) ? items : []).filter((item) => {
          if (!item || typeof item !== "object") return false;
          if (currentStatus === "active" && item.state !== "active") return false;
          if (currentStatus === "stalled" && item.state !== "stalled") return false;
          if (currentTool && item.tool !== currentTool) return false;
          if (currentRepo && item.repo !== currentRepo) return false;
          return true;
        });

        if (filtered.length === 0) {
          const msg =
            currentStatus !== "all" || currentTool || currentRepo
              ? "No sessions match the active filters."
              : "No active or stalled CLI/IDE sessions detected right now.";
          listEl.append(sessEl("div", "acc-sub", msg));
          return;
        }

        const activeItems = [];
        const stalledItems = [];
        for (let i = 0; i < filtered.length; i += 1) {
          if (filtered[i].state === "stalled") stalledItems.push(filtered[i]);
          else activeItems.push(filtered[i]);
        }

        for (let i = 0; i < activeItems.length && i < 12; i += 1) {
          const s = activeItems[i];
          const box = sessEl("div", "session-item");
          const top = sessEl("div", "dag-head");
          const rightWrap = sessEl("div", "hive-actions");
          const stateText = s.idle ? "idle" : String(s.activityState || "active");
          rightWrap.append(
            sessEl(
              "span",
              s.idle ? "badge critical" : "badge healthy",
              String(s.provider || s.tool) + " · " + stateText,
            ),
          );
          if (s.handoffTarget && s.handoffTarget.accountId) {
            rightWrap.append(
              sessEl("span", "badge family", "handoff -> " + String(s.handoffTarget.accountId)),
            );
          }
          top.append(sessEl("strong", "", String(s.accountLabel || s.provider || s.tool)), rightWrap);
          box.append(top);

          const parts = ["id=" + String(s.sessionId || "").slice(0, 18)];
          if (s.model) parts.push("model=" + String(s.model));
          if (s.repo && s.repo !== "unknown") parts.push("repo=" + String(s.repo));
          if (s.ageHuman) parts.push("age=" + String(s.ageHuman));
          if (s.usage && (s.usage.totalTokens > 0 || s.usage.estimatedCostUsd > 0)) {
            parts.push(
              sessFmtTokens(s.usage.totalTokens) +
                " tok ($" +
                Number(s.usage.estimatedCostUsd || 0).toFixed(2) +
                (s.usage.scope === "repo_shared" ? " repo" : "") +
                ")",
            );
          }
          box.append(sessEl("div", "acc-sub", parts.join(" · ")));
          listEl.append(box);
        }

        for (let i = 0; i < stalledItems.length && i < 12; i += 1) {
          const st = stalledItems[i];
          const box = sessEl("div", "session-item");
          const top = sessEl("div", "dag-head");
          const rightWrap = sessEl("div", "hive-actions");
          const targetId =
            (st.handoffTarget && st.handoffTarget.accountId) ||
            (typeof st.recommendedAccountId === "string" ? st.recommendedAccountId : "");
          rightWrap.append(
            sessEl("span", "badge throttled", targetId ? "handoff -> " + String(targetId) : "stalled"),
          );
          if (st.sessionId) {
            const handoffBtn = sessEl("button", "secondary small", "Handoff");
            sessOn(handoffBtn, "click", () => {
              if (
                typeof globalThis !== "undefined" &&
                globalThis.__headraceHandoffUi &&
                typeof globalThis.__headraceHandoffUi.inspectSessionHandoff === "function"
              ) {
                void globalThis.__headraceHandoffUi.inspectSessionHandoff(String(st.sessionId));
              }
            });
            rightWrap.append(handoffBtn);
          }
          top.append(
            sessEl(
              "strong",
              "",
              "STALLED (" + String(st.tool || "session") + "): " + String(st.stopReason || ""),
            ),
            rightWrap,
          );
          box.append(top);

          const metaParts = [];
          if (st.repo && st.repo !== "unknown") metaParts.push("repo=" + String(st.repo));
          if (st.ageHuman) metaParts.push("age=" + String(st.ageHuman));
          if (st.stallDetail) metaParts.push(String(st.stallDetail).slice(0, 140));
          box.append(sessEl("div", "acc-sub", metaParts.join(" · ")));
          listEl.append(box);
        }
      }

      function abortActiveSessionsFetch() {
        if (activeSessionsAbort) {
          try {
            activeSessionsAbort.abort();
          } catch {}
          activeSessionsAbort = null;
        }
      }

      function buildSessionsQuery(status, tool, repo, forceRefresh) {
        const pairs = [];
        if (status && status !== "all") {
          pairs.push(["status", status]);
        }
        if (tool) {
          pairs.push(["tool", tool]);
        }
        if (repo) {
          pairs.push(["repo", repo]);
        }
        if (forceRefresh === true) {
          pairs.push(["refresh", "1"]);
        }
        if (pairs.length === 0) return "";
        if (typeof URLSearchParams === "function") {
          const qs = new URLSearchParams();
          for (let i = 0; i < pairs.length; i += 1) {
            qs.set(pairs[i][0], pairs[i][1]);
          }
          return qs.toString();
        }
        const encoded = [];
        for (let i = 0; i < pairs.length; i += 1) {
          encoded.push(encodeURIComponent(pairs[i][0]) + "=" + encodeURIComponent(pairs[i][1]));
        }
        return encoded.join("&");
      }

      async function fetchFilteredSessions(forceRefresh) {
        const reqStatus = currentStatus;
        const reqTool = currentTool;
        const reqRepo = currentRepo;
        const reqSeq = (sessionsReqSeq += 1);
        sessionsInteractionEpoch += 1;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        abortActiveSessionsFetch();
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeSessionsAbort = controller;

        const queryStr = buildSessionsQuery(reqStatus, reqTool, reqRepo, forceRefresh);
        const url = queryStr ? "/api/sessions?" + queryStr : "/api/sessions";

        const isCurrent = () =>
          reqSeq === sessionsReqSeq &&
          (typeof sessionSeq !== "number" || reqSession === sessionSeq) &&
          currentStatus === reqStatus &&
          currentTool === reqTool &&
          currentRepo === reqRepo;

        try {
          let result;
          if (typeof fetchJsonSafe === "function") {
            result = await fetchJsonSafe(
              url,
              controller ? { signal: controller.signal } : {},
              false,
            );
          } else {
            try {
              const opts = controller ? { signal: controller.signal } : {};
              if (typeof authHeaders === "function") {
                opts.headers = authHeaders({}, false);
              }
              const res = await fetch(url, opts);
              const data = await res.json().catch(() => null);
              if (!res.ok) {
                result = {
                  ok: false,
                  status: res.status,
                  data,
                  error:
                    data && typeof data === "object" && typeof data.error === "string"
                      ? data.error
                      : "Request failed (HTTP " + res.status + ")",
                };
              } else {
                result = { ok: true, status: res.status, data, error: null };
              }
            } catch (err) {
              result = {
                ok: false,
                status: 0,
                data: null,
                error: err && err.message ? err.message : String(err),
              };
            }
          }

          if (!isCurrent()) return null;
          if (!result.ok) {
            if (result.status === 401 && typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401).");
            }
            return null;
          }

          const data = result.data;
          if (!data || typeof data !== "object" || !Array.isArray(data.sessions)) {
            return null;
          }

          hasAuthoritativeRemoteSessions = true;

          if (reqStatus === "all" && !reqTool && !reqRepo) {
            cachedSessions = data.sessions;
            knownRepos =
              data.summary && Array.isArray(data.summary.repos)
                ? data.summary.repos.filter((r) => r && r !== "unknown")
                : sessCollectReposFromList(data.sessions);
            sessRenderRepoChips();
          } else if (data.summary && Array.isArray(data.summary.repos)) {
            const mergedRepos = new Set(knownRepos);
            for (let i = 0; i < data.summary.repos.length; i += 1) {
              const r = data.summary.repos[i];
              if (r && r !== "unknown") mergedRepos.add(r);
            }
            knownRepos = [...mergedRepos].sort();
            sessRenderRepoChips();
          }

          sessRenderList(data.sessions);
          return data;
        } finally {
          if (activeSessionsAbort === controller) {
            activeSessionsAbort = null;
          }
        }
      }

      function setFilter(patch, opts) {
        sessionsReqSeq += 1;
        sessionsInteractionEpoch += 1;
        abortActiveSessionsFetch();
        sessionsFilterDirty = true;
        if (patch && typeof patch === "object") {
          if (
            typeof patch.status === "string" &&
            VALID_STATUSES.indexOf(patch.status) >= 0
          ) {
            currentStatus = patch.status;
          }
          if (
            typeof patch.tool === "string" &&
            VALID_TOOLS.indexOf(patch.tool) >= 0
          ) {
            currentTool = patch.tool;
          }
          if (typeof patch.repo === "string") {
            currentRepo = patch.repo;
          }
        }
        sessUpdateChipClasses();
        sessRenderRepoChips();
        sessRenderList(cachedSessions);
        if (!opts || opts.fetchRemote !== false) {
          void fetchFilteredSessions(false);
        }
      }

      function syncFromUsage(activeSessions, stalledSessions, meta) {
        const hasMeta = Boolean(meta && typeof meta === "object");
        const hasStartedEpoch = hasMeta && typeof meta.startedAtEpoch === "number";
        const startedAtEpoch = hasStartedEpoch ? meta.startedAtEpoch : sessionsInteractionEpoch;
        const forceRefresh = hasMeta && meta.forceRefresh === true;
        const hasActiveFilter =
          currentStatus !== "all" || Boolean(currentTool) || Boolean(currentRepo);

        if (hasStartedEpoch && startedAtEpoch < sessionsInteractionEpoch) {
          return;
        }

        if (hasActiveFilter || sessionsFilterDirty || hasAuthoritativeRemoteSessions) {
          void fetchFilteredSessions(forceRefresh);
          return;
        }

        sessionsReqSeq += 1;
        abortActiveSessionsFetch();

        cachedSessions = sessNormalizeFromUsage(activeSessions, stalledSessions);
        knownRepos = sessCollectReposFromList(cachedSessions);
        if (currentRepo && knownRepos.indexOf(currentRepo) < 0) {
          currentRepo = "";
        }
        sessUpdateChipClasses();
        sessRenderRepoChips();
        sessRenderList(cachedSessions);
      }

      function clearSessionsView() {
        sessionsReqSeq += 1;
        sessionsInteractionEpoch += 1;
        sessionsFilterDirty = false;
        hasAuthoritativeRemoteSessions = false;
        abortActiveSessionsFetch();
        currentStatus = "all";
        currentTool = "";
        currentRepo = "";
        cachedSessions = [];
        knownRepos = [];
        sessUpdateChipClasses();
        const repoRow = document.getElementById("sessions-repo-chips");
        if (repoRow) {
          if (typeof repoRow.replaceChildren === "function") repoRow.replaceChildren();
          if (repoRow.style) repoRow.style.display = "none";
        }
        const listEl = document.getElementById("active-sessions-list");
        if (listEl && typeof listEl.replaceChildren === "function") {
          listEl.replaceChildren();
        }
      }

      sessOn(document.getElementById("sessions-status-all"), "click", () => {
        setFilter({ status: "all" });
      });
      sessOn(document.getElementById("sessions-status-active"), "click", () => {
        setFilter({ status: "active" });
      });
      sessOn(document.getElementById("sessions-status-stalled"), "click", () => {
        setFilter({ status: "stalled" });
      });
      sessOn(document.getElementById("sessions-tool-all"), "click", () => {
        setFilter({ tool: "" });
      });
      sessOn(document.getElementById("sessions-tool-claude"), "click", () => {
        setFilter({ tool: "claude" });
      });
      sessOn(document.getElementById("sessions-tool-codex"), "click", () => {
        setFilter({ tool: "codex" });
      });
      sessOn(document.getElementById("sessions-tool-antigravity"), "click", () => {
        setFilter({ tool: "antigravity" });
      });
      sessOn(document.getElementById("sessions-tool-gemini"), "click", () => {
        setFilter({ tool: "gemini" });
      });

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceSessionsUi = {
          syncFromUsage,
          loadSessions: fetchFilteredSessions,
          setFilter,
          clearSessionsView,
          getInteractionEpoch: () => sessionsInteractionEpoch,
          getFilterState: () => ({
            status: currentStatus,
            tool: currentTool,
            repo: currentRepo,
          }),
        };
      }
    })();`;
}
