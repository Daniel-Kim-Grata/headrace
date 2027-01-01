/**
 * Safe HTML, responsive dark-mode CSS, and pure-DOM inline JS fragments for the
 * Cockpit Cross-Harness Workspaces Explorer & Zero-PII Handoff Dossier viewer
 * (`#workspaces-explorer-section`).
 *
 * Uses strictly safe DOM creation APIs compatible with browsers and minimal node:vm harnesses.
 */

export function renderWorkspacesStylesCss(): string {
  return `
    .ws-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }
    .ws-head-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .ws-controls {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    #workspaces-hours-select {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 5px 9px;
      font-size: 12px;
      font-family: var(--mono);
      min-width: 0;
      max-width: 100%;
    }
    .ws-kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 10px;
      margin-bottom: 12px;
    }
    #workspaces-kpis:empty {
      display: none;
    }
    .ws-kpi {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      min-width: 0;
    }
    .ws-kpi-label {
      font-size: 11px;
      color: var(--muted);
    }
    .ws-kpi-val {
      font-size: 20px;
      font-weight: 700;
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .ws-kpi-val.good { color: var(--green); }
    .ws-kpi-val.warn { color: var(--amber); }
    .ws-kpi-val.bad { color: var(--red); }
    .ws-kpi-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .ws-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      font-family: var(--mono);
      min-width: 720px;
    }
    .ws-table th,
    .ws-table td {
      text-align: left;
      padding: 8px 8px;
      border-bottom: 1px solid rgba(38, 49, 71, 0.7);
      vertical-align: top;
    }
    .ws-table th {
      color: var(--muted);
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .ws-table th.num,
    .ws-table td.num {
      text-align: right;
    }
    .ws-repo-main {
      font-weight: 700;
      color: var(--text);
      overflow-wrap: anywhere;
    }
    .ws-sub {
      font-size: 11px;
      color: var(--muted);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .ws-pill-row {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      align-items: center;
    }
    .ws-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    .ws-copy-status {
      margin-top: 10px;
      padding: 7px 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      font-family: var(--mono);
      font-size: 12px;
      overflow-wrap: anywhere;
    }
    .ws-copy-status.ok {
      color: var(--green);
      border-color: rgba(52, 211, 153, 0.4);
      background: rgba(52, 211, 153, 0.08);
    }
    .ws-copy-status.warn {
      color: var(--amber);
      border-color: rgba(251, 191, 36, 0.45);
      background: rgba(251, 191, 36, 0.08);
    }
    .ws-copy-status.err {
      color: var(--red);
      border-color: rgba(248, 113, 113, 0.45);
      background: rgba(248, 113, 113, 0.08);
    }
    .ws-detail-panel {
      margin-top: 14px;
      padding: 14px;
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      display: grid;
      gap: 12px;
    }
    .ws-detail-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .ws-detail-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    .ws-detail-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
      gap: 10px;
    }
    .ws-detail-box {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      display: grid;
      gap: 6px;
      align-content: start;
      min-width: 0;
      overflow-wrap: anywhere;
    }
    .ws-detail-box-title {
      font-size: 11px;
      font-family: var(--mono);
      color: var(--muted);
      text-transform: uppercase;
    }
    .ws-commands-list {
      display: grid;
      gap: 5px;
    }
    .ws-cmd-line {
      font-family: var(--mono);
      font-size: 12px;
      color: var(--accent);
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 5px 8px;
      overflow-wrap: anywhere;
    }
    .ws-handoff-pre {
      margin: 0;
      max-height: 300px;
      overflow-y: auto;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    @media (max-width: 720px) {
      .ws-controls,
      .ws-detail-actions {
        width: 100%;
        flex-direction: column;
        align-items: stretch;
      }
      #workspaces-hours-select,
      #workspaces-refresh-btn,
      #workspace-copy-handoff-btn,
      #workspace-open-hive-btn,
      #workspace-detail-close-btn {
        width: 100%;
        flex: 0 0 auto;
      }
      .ws-kpis,
      .ws-detail-grid {
        grid-template-columns: 1fr;
      }
      .ws-table {
        min-width: 560px;
      }
    }
  `;
}

export function renderWorkspacesSectionHtml(): string {
  return `<section class="card" id="workspaces-explorer-section">
      <div class="ws-head">
        <div class="ws-head-group">
          <h2 style="margin:0;">Cross-Harness Workspaces Explorer &amp; Handoff Dossiers</h2>
          <span class="badge muted-badge" id="workspaces-count-badge">0 workspaces</span>
        </div>
        <div class="ws-controls" id="workspaces-controls">
          <label for="workspaces-hours-select" class="acc-sub">Window</label>
          <select id="workspaces-hours-select" aria-label="Workspaces Time Window">
            <option value="6">6h</option>
            <option value="24" selected>24h</option>
            <option value="72">72h</option>
            <option value="168">7d (168h)</option>
          </select>
          <button class="secondary small" id="workspaces-refresh-btn" type="button">Refresh</button>
        </div>
      </div>
      <div class="ws-kpis" id="workspaces-kpis"></div>
      <div class="table-scroll" id="workspaces-table-wrap"></div>
      <div class="ws-copy-status" id="workspace-copy-status" style="display:none;"></div>
      <div class="ws-detail-panel" id="workspace-detail-panel" style="display:none;">
        <div class="ws-detail-head">
          <div class="ws-head-group">
            <strong id="workspace-detail-title"></strong>
            <span class="badge family" id="workspace-detail-meta"></span>
          </div>
          <div class="ws-detail-actions">
            <button class="small" id="workspace-copy-handoff-btn" type="button">Copy Handoff Markdown</button>
            <button class="secondary small" id="workspace-open-hive-btn" type="button">Open in Hive</button>
            <button class="secondary small" id="workspace-detail-close-btn" type="button">Close</button>
          </div>
        </div>
        <div class="ws-detail-grid" id="workspace-detail-summary"></div>
        <div id="workspace-next-commands"></div>
        <div>
          <div class="acc-sub" style="text-transform:uppercase; margin-bottom:6px;">Zero-PII Handoff Dossier (Markdown)</div>
          <pre class="out ws-handoff-pre" id="workspace-handoff-preview"></pre>
        </div>
      </div>
    </section>`;
}

export function renderWorkspacesScriptJs(): string {
  return `(function () {
      let listSeq = 0;
      let detailSeq = 0;
      let handoffSeq = 0;
      let copySeq = 0;
      let wsSessionSeq = 0;
      let activeListAbort = null;
      let activeDetailAbort = null;
      let activeHandoffAbort = null;
      let activeCopyAbort = null;
      let selectedRepo = "";
      let selectedHandoffRepo = "";
      let selectedHandoffHours = 0;
      let selectedHandoffMarkdown = "";

      const SAFE_REPO_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
      const FORBIDDEN_REPO_SLUGS = new Set([
        ".",
        "..",
        "unknown",
        "~home",
        "__proto__",
        "constructor",
        "prototype",
      ]);

      const CLOSED_NEXT_COMMAND_PATTERNS = [
        /^headrace handoff [a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/,
        /^headrace sessions --repo [a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/,
        /^headrace workspace show [a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/,
        /^headrace workspace handoff [a-zA-Z0-9][a-zA-Z0-9._-]{0,63}(?: --format (?:markdown|json))?$/,
        /^headrace efficiency --hours \\d{1,3}$/,
        /^headrace swarm status [a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/,
      ];

      function wsEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function wsIsUnsafeKey(raw) {
        return raw === "__proto__" || raw === "constructor" || raw === "prototype";
      }

      function wsValidateRepo(raw) {
        if (typeof raw !== "string") return "";
        const trimmed = raw.trim();
        if (!trimmed) return "";
        const lower = trimmed.toLowerCase();
        if (wsIsUnsafeKey(trimmed) || wsIsUnsafeKey(lower) || FORBIDDEN_REPO_SLUGS.has(lower)) {
          return "";
        }
        if (trimmed.indexOf("..") !== -1) return "";
        if (!SAFE_REPO_SLUG_RE.test(trimmed)) return "";
        return trimmed;
      }

      function wsNormalizeHours(raw) {
        const n = Number(raw);
        if (Number.isInteger(n) && n >= 1 && n <= 720) return n;
        return 24;
      }

      function wsGetSelectedHours() {
        const sel = document.getElementById("workspaces-hours-select");
        if (sel && sel.value !== undefined && sel.value !== "") {
          return wsNormalizeHours(sel.value);
        }
        return 24;
      }

      function wsSetSelectIfSupported(selectEl, nextValue) {
        if (!selectEl || typeof nextValue !== "string") return false;
        const opts = selectEl.options;
        if (opts && typeof opts.length === "number" && opts.length > 0) {
          let found = false;
          for (let i = 0; i < opts.length; i += 1) {
            const opt = opts[i];
            if (opt && opt.value === nextValue) {
              found = true;
              break;
            }
          }
          if (!found) return false;
        }
        selectEl.value = nextValue;
        return true;
      }

      function wsScrubString(raw, preserveNewlines) {
        if (typeof raw !== "string" || !raw) return "";
        let out = "";
        let i = 0;
        const len = raw.length;
        while (i < len) {
          const c = raw.charCodeAt(i);
          if (c === 0x1b) {
            const nxt = i + 1 < len ? raw.charCodeAt(i + 1) : -1;
            if (nxt === 0x5b) {
              i += 2;
              while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
              while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
              if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
              continue;
            }
            if (nxt === 0x5d) {
              i += 2;
              while (i < len) {
                const oc = raw.charCodeAt(i);
                if (oc === 0x07 || oc === 0x9c) {
                  i += 1;
                  break;
                }
                if (oc === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
                  i += 2;
                  break;
                }
                i += 1;
              }
              continue;
            }
            if (nxt === 0x50 || nxt === 0x58 || nxt === 0x5e || nxt === 0x5f) {
              i += 2;
              while (i < len) {
                const dc = raw.charCodeAt(i);
                if (dc === 0x9c) {
                  i += 1;
                  break;
                }
                if (dc === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
                  i += 2;
                  break;
                }
                i += 1;
              }
              continue;
            }
            i += nxt >= 0x40 && nxt <= 0x7e ? 2 : 1;
            continue;
          }
          if (c === 0x9b) {
            i += 1;
            while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
            while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
            if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
            continue;
          }
          if (c === 0x9d) {
            i += 1;
            while (i < len) {
              const oc = raw.charCodeAt(i);
              if (oc === 0x07 || oc === 0x9c) {
                i += 1;
                break;
              }
              if (oc === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
                i += 2;
                break;
              }
              i += 1;
            }
            continue;
          }
          if (c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f) {
            i += 1;
            while (i < len) {
              const dc = raw.charCodeAt(i);
              if (dc === 0x9c) {
                i += 1;
                break;
              }
              if (dc === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
                i += 2;
                break;
              }
              i += 1;
            }
            continue;
          }
          if (c === 0x0a) {
            out += preserveNewlines ? "\\n" : " ";
          } else if (c === 0x0d) {
            if (!preserveNewlines) out += " ";
          } else if (c === 0x09) {
            out += " ";
          } else if (c >= 0x20 && c !== 0x7f && (c < 0x80 || c > 0x9f)) {
            out += raw.charAt(i);
          }
          i += 1;
        }
        out = out
          .replace(/file:\\/\\/[^\\s"'<>|;:,)]+/gi, "<redacted-path>")
          .replace(/(?:\\/private)?(?:\\/Users|\\/home)\\/[^\\s"'<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/[A-Za-z]:[\\\\/]Users[\\\\/][^\\s"'<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/(?:\\/private)?\\/(?:var\\/folders|tmp)\\/[^\\s"'<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/\\/private\\/[^\\s"'<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/\\bBearer[ \\t]+\\S{4,}/gi, "Bearer [REDACTED]")
          .replace(/(?:AIza|AKIA|ASIA|eyJ)[A-Za-z0-9._-]{3,}/g, "[REDACTED]")
          .replace(/(?:hrgw_|github_pat_|glpat-|xox[baprs]-|ya29\\.|xai-|gsk_)[A-Za-z0-9._-]{3,}/gi, "[REDACTED]")
          .replace(/(?:^|[^A-Za-z0-9])((?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)[A-Za-z0-9._-]{3,})/gi, function (m, tok) {
            return m.slice(0, m.length - tok.length) + "[REDACTED]";
          })
          .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/g, "[redacted-email]")
          .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "[redacted-uuid]")
          .replace(/[0-9a-f]{32,}/gi, "[REDACTED]");
        return preserveNewlines ? out.trim() : out.replace(/\\s+/g, " ").trim();
      }

      function wsScrubText(raw) {
        return wsScrubString(raw, false);
      }

      function wsScrubMarkdown(raw) {
        return wsScrubString(raw, true);
      }

      function wsIsClosedCommand(raw) {
        if (typeof raw !== "string") return false;
        const clean = wsScrubText(raw);
        for (let i = 0; i < CLOSED_NEXT_COMMAND_PATTERNS.length; i += 1) {
          if (CLOSED_NEXT_COMMAND_PATTERNS[i].test(clean)) return true;
        }
        return false;
      }

      function wsFmtUsd(n) {
        const v = Number(n || 0);
        if (!Number.isFinite(v) || v < 0) return "$0.00";
        return "$" + v.toFixed(2);
      }

      function wsFmtTokens(n) {
        const v = Number(n || 0);
        if (!Number.isFinite(v) || v <= 0) return "0";
        if (v >= 1000000) return (v / 1000000).toFixed(2) + "M";
        if (v >= 1000) return (v / 1000).toFixed(1) + "k";
        return String(Math.round(v));
      }

      function wsFmtTimestamp(raw) {
        if (typeof raw !== "string" || !raw.trim()) return "—";
        const trimmed = raw.trim();
        if (trimmed.length >= 19 && trimmed.charAt(10) === "T") {
          return trimmed.slice(0, 10) + " " + trimmed.slice(11, 16) + "Z";
        }
        return wsScrubText(trimmed) || "—";
      }

      function wsBuildListUrl(hours) {
        if (typeof URLSearchParams === "function") {
          const qs = new URLSearchParams();
          qs.set("hours", String(hours));
          qs.set("limit", "20");
          return "/api/workspaces?" + qs.toString();
        }
        return "/api/workspaces?hours=" + encodeURIComponent(String(hours)) + "&limit=20";
      }

      function wsBuildDetailUrl(safeRepo, hours) {
        const base = "/api/workspaces/" + encodeURIComponent(safeRepo);
        if (typeof URLSearchParams === "function") {
          const qs = new URLSearchParams();
          qs.set("hours", String(hours));
          return base + "?" + qs.toString();
        }
        return base + "?hours=" + encodeURIComponent(String(hours));
      }

      function wsBuildHandoffUrl(safeRepo, hours) {
        const base = "/api/workspaces/" + encodeURIComponent(safeRepo) + "/handoff";
        if (typeof URLSearchParams === "function") {
          const qs = new URLSearchParams();
          qs.set("format", "markdown");
          qs.set("hours", String(hours));
          return base + "?" + qs.toString();
        }
        return (
          base +
          "?format=markdown&hours=" +
          encodeURIComponent(String(hours))
        );
      }

      function abortControllerSafe(ctrl) {
        if (ctrl) {
          try {
            ctrl.abort();
          } catch {}
        }
      }

      function abortListFetch() {
        abortControllerSafe(activeListAbort);
        activeListAbort = null;
      }

      function abortDetailFetch() {
        abortControllerSafe(activeDetailAbort);
        activeDetailAbort = null;
      }

      function abortHandoffFetch() {
        abortControllerSafe(activeHandoffAbort);
        activeHandoffAbort = null;
      }

      function abortCopyFetch() {
        abortControllerSafe(activeCopyAbort);
        activeCopyAbort = null;
      }

      function wsSetCopyStatus(msg, tone) {
        const statusEl = document.getElementById("workspace-copy-status");
        if (!statusEl) return;
        const clean = wsScrubText(msg);
        if (!clean) {
          statusEl.textContent = "";
          statusEl.className = "ws-copy-status";
          statusEl.style.display = "none";
          return;
        }
        statusEl.textContent = clean;
        statusEl.className =
          tone === "ok" || tone === "warn" || tone === "err"
            ? "ws-copy-status " + tone
            : "ws-copy-status";
        statusEl.style.display = "block";
      }

      async function wsFetchJson(url, init) {
        if (typeof fetchJsonSafe === "function") {
          return fetchJsonSafe(url, init || {}, false);
        }
        try {
          const opts = Object.assign({}, init || {});
          if (typeof authHeaders === "function") {
            opts.headers = authHeaders(opts.headers || {}, false);
          }
          const raw = await fetch(url, opts);
          const data = await raw.json().catch(() => null);
          if (!raw.ok) {
            return {
              ok: false,
              status: raw.status,
              data,
              error:
                data && typeof data === "object" && typeof data.error === "string"
                  ? data.error
                  : "Request failed (HTTP " + String(raw.status) + ")",
            };
          }
          return { ok: true, status: raw.status, data, error: null };
        } catch (err) {
          return {
            ok: false,
            status: 0,
            data: null,
            error: err && err.message ? err.message : String(err),
          };
        }
      }

      async function wsFetchMarkdown(url, signal) {
        try {
          const opts = {};
          if (signal) opts.signal = signal;
          const baseHeaders = { accept: "text/markdown, text/plain" };
          opts.headers =
            typeof authHeaders === "function" ? authHeaders(baseHeaders, false) : baseHeaders;
          const raw = await fetch(url, opts);
          if (raw.status === 401) {
            return { ok: false, status: 401, text: "", error: "Unauthorized" };
          }
          const bodyText =
            typeof raw.text === "function" ? await raw.text().catch(() => "") : "";
          if (!raw.ok) {
            let errText = "Request failed (HTTP " + String(raw.status) + ")";
            if (bodyText) {
              try {
                const parsed = JSON.parse(bodyText);
                if (parsed && typeof parsed === "object" && typeof parsed.error === "string") {
                  errText = parsed.error;
                } else {
                  errText = bodyText;
                }
              } catch {
                errText = bodyText;
              }
            }
            return { ok: false, status: raw.status, text: "", error: wsScrubText(errText) };
          }
          return { ok: true, status: raw.status, text: wsScrubMarkdown(bodyText), error: null };
        } catch (err) {
          return {
            ok: false,
            status: 0,
            text: "",
            error: wsScrubText(err && err.message ? err.message : String(err)),
          };
        }
      }

      function renderWorkspacesList(report, fallbackHours) {
        const kpisEl = document.getElementById("workspaces-kpis");
        const wrapEl = document.getElementById("workspaces-table-wrap");
        const badgeEl = document.getElementById("workspaces-count-badge");

        if (kpisEl && typeof kpisEl.replaceChildren === "function") {
          kpisEl.replaceChildren();
        }
        if (wrapEl && typeof wrapEl.replaceChildren === "function") {
          wrapEl.replaceChildren();
        }

        if (!report || typeof report !== "object") {
          if (badgeEl) {
            badgeEl.className = "badge muted-badge";
            badgeEl.textContent = "0 workspaces";
          }
          if (wrapEl) {
            wrapEl.append(wsEl("div", "acc-sub", "No cross-harness workspace activity reported yet."));
          }
          return;
        }

        const hours = wsNormalizeHours(report.hours !== undefined ? report.hours : fallbackHours);
        const rawList = Array.isArray(report.workspaces) ? report.workspaces : [];
        const workspaces = [];
        for (let i = 0; i < rawList.length; i += 1) {
          const item = rawList[i];
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const safeRepo = wsValidateRepo(item.repo);
          if (!safeRepo) continue;
          workspaces.push(Object.assign({}, item, { repo: safeRepo }));
        }

        const totalCount =
          typeof report.totalCount === "number" && Number.isFinite(report.totalCount)
            ? Math.max(workspaces.length, Math.floor(report.totalCount))
            : workspaces.length;

        let activeSessionsSum = 0;
        let stalledSessionsSum = 0;
        let activeClaimsSum = 0;

        for (let i = 0; i < workspaces.length; i += 1) {
          const w = workspaces[i];
          activeSessionsSum += Math.max(0, Math.floor(Number(w.activeSessions || 0)));
          stalledSessionsSum += Math.max(0, Math.floor(Number(w.stalledSessions || 0)));
          const hive = w.hive && typeof w.hive === "object" ? w.hive : {};
          activeClaimsSum += Math.max(0, Math.floor(Number(hive.activeClaimCount || 0)));
        }

        if (badgeEl) {
          badgeEl.className = workspaces.length > 0 ? "badge healthy" : "badge muted-badge";
          badgeEl.textContent =
            String(workspaces.length) +
            " workspace" +
            (workspaces.length === 1 ? "" : "s");
        }

        if (kpisEl) {
          const cards = [
            [
              "Active Workspaces",
              String(workspaces.length),
              workspaces.length > 0 ? "good" : "",
              String(totalCount) + " tracked · " + String(hours) + "h window",
            ],
            [
              "Active Sessions",
              String(activeSessionsSum),
              activeSessionsSum > 0 ? "good" : "",
              "across all harnesses",
            ],
            [
              "Stalled Sessions",
              String(stalledSessionsSum),
              stalledSessionsSum > 0 ? "warn" : "good",
              stalledSessionsSum > 0 ? "needs handoff or reset" : "no stalled sessions",
            ],
            [
              "Active Hive Claims",
              String(activeClaimsSum),
              "",
              "live scope leases",
            ],
          ];

          for (let i = 0; i < cards.length; i += 1) {
            const box = wsEl("div", "ws-kpi");
            box.append(
              wsEl("div", "ws-kpi-label", cards[i][0]),
              wsEl("div", cards[i][2] ? "ws-kpi-val " + cards[i][2] : "ws-kpi-val", cards[i][1]),
              wsEl("div", "ws-kpi-sub", cards[i][3]),
            );
            kpisEl.append(box);
          }
        }

        if (!wrapEl) return;
        if (workspaces.length === 0) {
          wrapEl.append(
            wsEl(
              "div",
              "acc-sub",
              "No workspaces observed in the last " + String(hours) + "h window.",
            ),
          );
          return;
        }

        const table = wsEl("table", "ws-table");
        const thead = document.createElement("thead");
        const headRow = document.createElement("tr");
        const cols = [
          ["Workspace", ""],
          ["Harnesses", ""],
          ["Spend & Cache Hit", "num"],
          ["Hive (Claims / BB / Mem)", ""],
          ["Swarms / Arenas", ""],
          ["Actions", ""],
        ];
        for (let i = 0; i < cols.length; i += 1) {
          headRow.append(wsEl("th", cols[i][1], cols[i][0]));
        }
        thead.append(headRow);
        table.append(thead);

        const tbody = document.createElement("tbody");

        for (let i = 0; i < workspaces.length; i += 1) {
          const w = workspaces[i];
          const repo = w.repo;
          const tr = document.createElement("tr");

          // 1. Repo slug + last activity
          const tdRepo = document.createElement("td");
          tdRepo.append(wsEl("div", "ws-repo-main", repo));
          tdRepo.append(wsEl("div", "ws-sub", "last: " + wsFmtTimestamp(w.lastActivityAt)));
          tr.append(tdRepo);

          // 2. Harnesses + active/stalled counts
          const tdHarnesses = document.createElement("td");
          const hRow = wsEl("div", "ws-pill-row");
          const harnesses = Array.isArray(w.harnesses) ? w.harnesses : [];
          for (let h = 0; h < harnesses.length; h += 1) {
            const name = typeof harnesses[h] === "string" ? wsScrubText(harnesses[h]) : "";
            if (!name || wsIsUnsafeKey(name)) continue;
            hRow.append(wsEl("span", "badge family", name));
          }
          const actN = Math.max(0, Math.floor(Number(w.activeSessions || 0)));
          const stallN = Math.max(0, Math.floor(Number(w.stalledSessions || 0)));
          if (actN > 0) hRow.append(wsEl("span", "badge healthy", String(actN) + " active"));
          if (stallN > 0) hRow.append(wsEl("span", "badge critical", String(stallN) + " stalled"));
          if (actN === 0 && stallN === 0 && harnesses.length === 0) {
            hRow.append(wsEl("span", "badge muted-badge", "idle"));
          }
          tdHarnesses.append(hRow);
          tr.append(tdHarnesses);

          // 3. Spend & Cache Hit %
          const usage = w.usage && typeof w.usage === "object" ? w.usage : {};
          const tdSpend = document.createElement("td");
          tdSpend.className = "num";
          tdSpend.append(wsEl("div", "ws-repo-main", wsFmtUsd(usage.estimatedCostUsd)));
          const cacheTxt =
            typeof usage.cacheHitPct === "number" && Number.isFinite(usage.cacheHitPct)
              ? usage.cacheHitPct.toFixed(0) + "% cache"
              : "n/a cache";
          tdSpend.append(
            wsEl("div", "ws-sub", cacheTxt + " · " + wsFmtTokens(usage.totalTokens) + " tok"),
          );
          tr.append(tdSpend);

          // 4. Hive (claims / blackboard / memory)
          const hive = w.hive && typeof w.hive === "object" ? w.hive : {};
          const claimsN = Math.max(0, Math.floor(Number(hive.activeClaimCount || 0)));
          const bbN = Math.max(0, Math.floor(Number(hive.blackboardCount || 0)));
          const memN = Math.max(0, Math.floor(Number(hive.memoryCount || 0)));
          const tdHive = document.createElement("td");
          const hiveRow = wsEl("div", "ws-pill-row");
          hiveRow.append(
            wsEl(
              "span",
              claimsN > 0 ? "badge critical" : "badge muted-badge",
              String(claimsN) + " / " + String(bbN) + " / " + String(memN),
            ),
          );
          tdHive.append(hiveRow);
          tr.append(tdHive);

          // 5. Swarms / Arenas
          const swarmsCount = Array.isArray(w.recentSwarms) ? w.recentSwarms.length : 0;
          const arenasCount = Array.isArray(w.recentArenas) ? w.recentArenas.length : 0;
          tr.append(
            wsEl(
              "td",
              "",
              String(swarmsCount) + " swarms · " + String(arenasCount) + " arenas",
            ),
          );

          // 6. Actions: Inspect + Copy Handoff
          const tdAct = document.createElement("td");
          const actWrap = wsEl("div", "ws-actions");

          const inspectBtn = wsEl("button", "small", "Inspect");
          inspectBtn.type = "button";
          inspectBtn.setAttribute("data-ws-action", "inspect");
          inspectBtn.setAttribute("data-ws-repo", repo);
          inspectBtn.addEventListener("click", () => {
            void selectWorkspace(repo);
          });

          const copyBtn = wsEl("button", "secondary small", "Copy Handoff");
          copyBtn.type = "button";
          copyBtn.setAttribute("data-ws-action", "copy-handoff");
          copyBtn.setAttribute("data-ws-repo", repo);
          copyBtn.addEventListener("click", () => {
            void copyWorkspaceHandoff(repo);
          });

          actWrap.append(inspectBtn, copyBtn);
          tdAct.append(actWrap);
          tr.append(tdAct);

          tbody.append(tr);
        }

        table.append(tbody);
        wrapEl.append(table);
      }

      function renderWorkspaceDetailBody(workspace, hours) {
        const titleEl = document.getElementById("workspace-detail-title");
        const metaEl = document.getElementById("workspace-detail-meta");
        const summaryEl = document.getElementById("workspace-detail-summary");
        const cmdsEl = document.getElementById("workspace-next-commands");

        const safeRepo = wsValidateRepo(workspace && workspace.repo ? workspace.repo : selectedRepo);
        if (titleEl) {
          titleEl.textContent = safeRepo ? "Workspace: " + safeRepo : "Workspace Detail";
        }
        if (metaEl && workspace && typeof workspace === "object") {
          const actN = Math.max(0, Math.floor(Number(workspace.activeSessions || 0)));
          const stallN = Math.max(0, Math.floor(Number(workspace.stalledSessions || 0)));
          metaEl.textContent =
            String(hours) + "h · " + String(actN) + " active · " + String(stallN) + " stalled";
        }

        if (summaryEl && typeof summaryEl.replaceChildren === "function") {
          summaryEl.replaceChildren();
          if (!workspace || typeof workspace !== "object") {
            summaryEl.append(wsEl("div", "acc-sub", "Workspace details unavailable."));
          } else {
            // Sessions box
            const sessBox = wsEl("div", "ws-detail-box");
            sessBox.append(wsEl("div", "ws-detail-box-title", "Sessions"));
            const sessions = Array.isArray(workspace.sessions) ? workspace.sessions : [];
            if (sessions.length === 0) {
              sessBox.append(wsEl("div", "ws-sub", "No active or stalled sessions."));
            } else {
              for (let i = 0; i < sessions.length && i < 6; i += 1) {
                const s = sessions[i];
                if (!s || typeof s !== "object") continue;
                const row = wsEl("div", "ws-pill-row");
                row.append(
                  wsEl(
                    "span",
                    s.state === "stalled" ? "badge critical" : "badge healthy",
                    wsScrubText(String(s.harness || "harness")) + ":" + wsScrubText(String(s.state || "active")),
                  ),
                );
                const infoParts = [];
                if (typeof s.model === "string" && s.model.trim()) infoParts.push(wsScrubText(s.model));
                if (typeof s.ageHuman === "string" && s.ageHuman.trim()) infoParts.push(wsScrubText(s.ageHuman));
                if (typeof s.stopReason === "string" && s.stopReason.trim()) {
                  infoParts.push("stop=" + wsScrubText(s.stopReason));
                }
                if (infoParts.length > 0) {
                  row.append(wsEl("span", "ws-sub", infoParts.join(" · ")));
                }
                sessBox.append(row);
              }
            }
            summaryEl.append(sessBox);

            // Usage box
            const usageBox = wsEl("div", "ws-detail-box");
            usageBox.append(wsEl("div", "ws-detail-box-title", "Usage & Top Models"));
            const u = workspace.usage && typeof workspace.usage === "object" ? workspace.usage : {};
            const cachePctTxt =
              typeof u.cacheHitPct === "number" && Number.isFinite(u.cacheHitPct)
                ? u.cacheHitPct.toFixed(1) + "%"
                : "n/a";
            usageBox.append(
              wsEl(
                "div",
                "ws-sub",
                "Spend: " +
                  wsFmtUsd(u.estimatedCostUsd) +
                  " · Tokens: " +
                  wsFmtTokens(u.totalTokens) +
                  " · Cache Hit: " +
                  cachePctTxt,
              ),
            );
            const topModels = Array.isArray(u.topModels) ? u.topModels : [];
            if (topModels.length > 0) {
              const mRow = wsEl("div", "ws-pill-row");
              for (let m = 0; m < topModels.length && m < 6; m += 1) {
                const name = typeof topModels[m] === "string" ? wsScrubText(topModels[m]) : "";
                if (name && !wsIsUnsafeKey(name)) {
                  mRow.append(wsEl("span", "badge muted-badge", name));
                }
              }
              usageBox.append(mRow);
            }
            summaryEl.append(usageBox);

            // Hive box
            const hiveBox = wsEl("div", "ws-detail-box");
            hiveBox.append(wsEl("div", "ws-detail-box-title", "Hive Coordination & Memory"));
            const h = workspace.hive && typeof workspace.hive === "object" ? workspace.hive : {};
            hiveBox.append(
              wsEl(
                "div",
                "ws-sub",
                "Claims: " +
                  String(Math.max(0, Math.floor(Number(h.activeClaimCount || 0)))) +
                  " · Blackboard: " +
                  String(Math.max(0, Math.floor(Number(h.blackboardCount || 0)))) +
                  " · Memory: " +
                  String(Math.max(0, Math.floor(Number(h.memoryCount || 0)))),
              ),
            );
            const claims = Array.isArray(h.activeClaims) ? h.activeClaims : [];
            for (let c = 0; c < claims.length && c < 4; c += 1) {
              const cl = claims[c];
              if (!cl || typeof cl !== "object") continue;
              const agent = wsScrubText(String(cl.agentId || "agent"));
              const mode = wsScrubText(String(cl.mode || "exclusive_write"));
              const intent = wsScrubText(String(cl.intent || ""));
              hiveBox.append(
                wsEl("div", "ws-sub", agent + " (" + mode + ")" + (intent ? ": " + intent : "")),
              );
            }
            const bb = Array.isArray(h.blackboardHighlights) ? h.blackboardHighlights : [];
            const mem = Array.isArray(h.memoryHighlights) ? h.memoryHighlights : [];
            const highlights = bb.concat(mem);
            for (let k = 0; k < highlights.length && k < 4; k += 1) {
              const hi = highlights[k];
              if (!hi || typeof hi !== "object") continue;
              hiveBox.append(
                wsEl(
                  "div",
                  "ws-sub",
                  "[" + wsScrubText(String(hi.kind || "note")) + "] " + wsScrubText(String(hi.title || "")),
                ),
              );
            }
            summaryEl.append(hiveBox);

            // Swarms & Arenas box
            const runsBox = wsEl("div", "ws-detail-box");
            runsBox.append(wsEl("div", "ws-detail-box-title", "Recent Swarms & Arenas"));
            const swarms = Array.isArray(workspace.recentSwarms) ? workspace.recentSwarms : [];
            const arenas = Array.isArray(workspace.recentArenas) ? workspace.recentArenas : [];
            if (swarms.length === 0 && arenas.length === 0) {
              runsBox.append(wsEl("div", "ws-sub", "No recent swarms or arenas for this workspace."));
            } else {
              for (let s = 0; s < swarms.length && s < 4; s += 1) {
                const sw = swarms[s];
                if (!sw || typeof sw !== "object") continue;
                runsBox.append(
                  wsEl(
                    "div",
                    "ws-sub",
                    "Swarm " +
                      wsScrubText(String(sw.swarmId || "")) +
                      " [" +
                      wsScrubText(String(sw.topology || "")) +
                      ":" +
                      wsScrubText(String(sw.status || "")) +
                      "]",
                  ),
                );
              }
              for (let a = 0; a < arenas.length && a < 4; a += 1) {
                const ar = arenas[a];
                if (!ar || typeof ar !== "object") continue;
                const winner =
                  typeof ar.winnerModelId === "string" && ar.winnerModelId.trim()
                    ? " -> " + wsScrubText(ar.winnerModelId)
                    : "";
                runsBox.append(
                  wsEl(
                    "div",
                    "ws-sub",
                    "Arena " +
                      wsScrubText(String(ar.arenaId || "")) +
                      " [" +
                      wsScrubText(String(ar.taskClass || "")) +
                      "]" +
                      winner,
                  ),
                );
              }
            }
            summaryEl.append(runsBox);
          }
        }

        // Closed-template nextCommands
        if (cmdsEl && typeof cmdsEl.replaceChildren === "function") {
          cmdsEl.replaceChildren();
          const rawCmds =
            workspace && Array.isArray(workspace.nextCommands) ? workspace.nextCommands : [];
          const safeCmds = [];
          for (let i = 0; i < rawCmds.length; i += 1) {
            if (wsIsClosedCommand(rawCmds[i])) {
              safeCmds.push(wsScrubText(rawCmds[i]));
            }
          }
          if (safeCmds.length > 0) {
            cmdsEl.append(
              wsEl("div", "acc-sub", "Recommended Next Commands"),
            );
            const list = wsEl("div", "ws-commands-list");
            for (let i = 0; i < safeCmds.length; i += 1) {
              list.append(wsEl("div", "ws-cmd-line", "$ " + safeCmds[i]));
            }
            cmdsEl.append(list);
          }
        }
      }

      async function loadWorkspaces(hoursOpt) {
        const reqListSeq = (listSeq += 1);
        const reqWsSession = wsSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const hours =
          hoursOpt !== undefined && hoursOpt !== null
            ? wsNormalizeHours(hoursOpt)
            : wsGetSelectedHours();

        const sel = document.getElementById("workspaces-hours-select");
        if (sel && hoursOpt !== undefined && hoursOpt !== null) {
          wsSetSelectIfSupported(sel, String(hours));
        }

        abortListFetch();
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeListAbort = controller;

        const url = wsBuildListUrl(hours);
        const fetchInit = controller ? { signal: controller.signal } : {};

        try {
          const res = await wsFetchJson(url, fetchInit);
          if (reqListSeq !== listSeq || reqWsSession !== wsSessionSeq) return null;
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return null;

          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return null;
          }

          if (!res.ok || !res.data || typeof res.data !== "object") {
            const kpisEl = document.getElementById("workspaces-kpis");
            if (kpisEl && typeof kpisEl.replaceChildren === "function") {
              kpisEl.replaceChildren();
            }
            const badgeEl = document.getElementById("workspaces-count-badge");
            if (badgeEl) {
              badgeEl.className = "badge muted-badge";
              badgeEl.textContent = "unavailable";
            }
            const wrapEl = document.getElementById("workspaces-table-wrap");
            if (wrapEl && typeof wrapEl.replaceChildren === "function") {
              const errMsg = wsScrubText(
                String(res.error || "HTTP " + String(res.status || 0)),
              );
              wrapEl.replaceChildren(
                wsEl(
                  "div",
                  "acc-sub",
                  "Workspaces explorer unavailable: " + (errMsg || "request failed"),
                ),
              );
            }
            return null;
          }

          renderWorkspacesList(res.data, hours);
          return res.data;
        } finally {
          if (activeListAbort === controller) {
            activeListAbort = null;
          }
        }
      }

      async function selectWorkspace(rawRepo, hoursOpt) {
        const safeRepo = wsValidateRepo(rawRepo);
        if (!safeRepo) return false;

        const hours =
          hoursOpt !== undefined && hoursOpt !== null
            ? wsNormalizeHours(hoursOpt)
            : wsGetSelectedHours();

        const myDetailSeq = (detailSeq += 1);
        const myHandoffSeq = (handoffSeq += 1);
        copySeq += 1;
        const reqWsSession = wsSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;

        abortDetailFetch();
        abortHandoffFetch();
        abortCopyFetch();

        selectedRepo = safeRepo;
        selectedHandoffRepo = "";
        selectedHandoffHours = 0;
        selectedHandoffMarkdown = "";
        wsSetCopyStatus("", "");

        const panel = document.getElementById("workspace-detail-panel");
        if (panel) panel.style.display = "grid";
        const titleEl = document.getElementById("workspace-detail-title");
        if (titleEl) titleEl.textContent = "Workspace: " + safeRepo;
        const metaEl = document.getElementById("workspace-detail-meta");
        if (metaEl) metaEl.textContent = String(hours) + "h · loading...";
        const summaryEl = document.getElementById("workspace-detail-summary");
        if (summaryEl && typeof summaryEl.replaceChildren === "function") {
          summaryEl.replaceChildren(wsEl("div", "acc-sub", "Loading workspace details..."));
        }
        const cmdsEl = document.getElementById("workspace-next-commands");
        if (cmdsEl && typeof cmdsEl.replaceChildren === "function") {
          cmdsEl.replaceChildren();
        }
        const previewEl = document.getElementById("workspace-handoff-preview");
        if (previewEl) {
          previewEl.textContent = "Loading handoff dossier...";
        }

        const detailCtrl = typeof AbortController === "function" ? new AbortController() : null;
        const handoffCtrl = typeof AbortController === "function" ? new AbortController() : null;
        activeDetailAbort = detailCtrl;
        activeHandoffAbort = handoffCtrl;

        const detailUrl = wsBuildDetailUrl(safeRepo, hours);
        const handoffUrl = wsBuildHandoffUrl(safeRepo, hours);

        const detailPromise = (async () => {
          try {
            const res = await wsFetchJson(
              detailUrl,
              detailCtrl ? { signal: detailCtrl.signal } : {},
            );
            if (
              myDetailSeq !== detailSeq ||
              reqWsSession !== wsSessionSeq ||
              selectedRepo !== safeRepo
            ) {
              return false;
            }
            if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

            if (res.status === 401) {
              if (typeof handleAuthExpired === "function") {
                handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
              }
              return false;
            }

            if (!res.ok || !res.data || typeof res.data !== "object" || !res.data.workspace) {
              if (metaEl) metaEl.textContent = "unavailable";
              if (summaryEl && typeof summaryEl.replaceChildren === "function") {
                summaryEl.replaceChildren(
                  wsEl(
                    "div",
                    "acc-sub",
                    "Workspace details unavailable: " +
                      wsScrubText(String(res.error || "HTTP " + String(res.status || 0))),
                  ),
                );
              }
              return false;
            }

            renderWorkspaceDetailBody(res.data.workspace, hours);
            return true;
          } finally {
            if (activeDetailAbort === detailCtrl) {
              activeDetailAbort = null;
            }
          }
        })();

        const handoffPromise = (async () => {
          try {
            const res = await wsFetchMarkdown(
              handoffUrl,
              handoffCtrl ? handoffCtrl.signal : undefined,
            );
            if (
              myHandoffSeq !== handoffSeq ||
              reqWsSession !== wsSessionSeq ||
              selectedRepo !== safeRepo
            ) {
              return false;
            }
            if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

            if (res.status === 401) {
              if (typeof handleAuthExpired === "function") {
                handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
              }
              return false;
            }

            if (!res.ok) {
              selectedHandoffRepo = "";
              selectedHandoffHours = 0;
              selectedHandoffMarkdown = "";
              if (previewEl) {
                previewEl.textContent =
                  "Handoff dossier unavailable: " +
                  wsScrubText(String(res.error || "HTTP " + String(res.status || 0)));
              }
              return false;
            }

            selectedHandoffRepo = safeRepo;
            selectedHandoffHours = hours;
            selectedHandoffMarkdown = res.text;
            if (previewEl) {
              previewEl.textContent = res.text || "(empty handoff dossier)";
            }
            return true;
          } finally {
            if (activeHandoffAbort === handoffCtrl) {
              activeHandoffAbort = null;
            }
          }
        })();

        const outcomes = await Promise.all([detailPromise, handoffPromise]);
        return Boolean(outcomes[0] || outcomes[1]);
      }

      async function copyWorkspaceHandoff(rawRepoOpt, hoursOpt) {
        const targetRepo = wsValidateRepo(rawRepoOpt !== undefined && rawRepoOpt !== null ? rawRepoOpt : selectedRepo);
        if (!targetRepo) return false;

        const hours =
          hoursOpt !== undefined && hoursOpt !== null
            ? wsNormalizeHours(hoursOpt)
            : wsGetSelectedHours();

        const myCopySeq = (copySeq += 1);
        const reqWsSession = wsSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;

        abortCopyFetch();
        let markdown = "";

        if (
          targetRepo === selectedRepo &&
          targetRepo === selectedHandoffRepo &&
          selectedHandoffHours === hours &&
          selectedHandoffMarkdown
        ) {
          markdown = selectedHandoffMarkdown;
        } else {
          const controller = typeof AbortController === "function" ? new AbortController() : null;
          activeCopyAbort = controller;
          const url = wsBuildHandoffUrl(targetRepo, hours);

          try {
            const res = await wsFetchMarkdown(url, controller ? controller.signal : undefined);
            if (myCopySeq !== copySeq || reqWsSession !== wsSessionSeq) return false;
            if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

            if (res.status === 401) {
              if (typeof handleAuthExpired === "function") {
                handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
              }
              return false;
            }

            if (!res.ok) {
              wsSetCopyStatus(
                "Failed to load handoff for '" +
                  targetRepo +
                  "': " +
                  wsScrubText(String(res.error || "HTTP " + String(res.status || 0))),
                "err",
              );
              return false;
            }

            markdown = res.text;
            if (targetRepo === selectedRepo) {
              selectedHandoffRepo = targetRepo;
              selectedHandoffHours = hours;
              selectedHandoffMarkdown = markdown;
              const previewEl = document.getElementById("workspace-handoff-preview");
              if (previewEl) {
                previewEl.textContent = markdown || "(empty handoff dossier)";
              }
            }
          } finally {
            if (activeCopyAbort === controller) {
              activeCopyAbort = null;
            }
          }
        }

        if (myCopySeq !== copySeq || reqWsSession !== wsSessionSeq) return false;
        if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

        if (
          typeof navigator !== "undefined" &&
          navigator &&
          navigator.clipboard &&
          typeof navigator.clipboard.writeText === "function"
        ) {
          try {
            await navigator.clipboard.writeText(markdown);
            if (myCopySeq !== copySeq || reqWsSession !== wsSessionSeq) return false;
            if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;
            wsSetCopyStatus("Copied handoff dossier for '" + targetRepo + "' to clipboard.", "ok");
            return true;
          } catch {
            if (myCopySeq !== copySeq || reqWsSession !== wsSessionSeq) return false;
            if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;
            wsSetCopyStatus(
              "Clipboard write blocked — inspect '" +
                targetRepo +
                "' and copy from the handoff preview.",
              "warn",
            );
            return false;
          }
        }

        wsSetCopyStatus(
          "Clipboard API unavailable — inspect '" +
            targetRepo +
            "' and copy from the handoff preview.",
          "warn",
        );
        return false;
      }

      function openSelectedWorkspaceInHive() {
        const safeRepo = wsValidateRepo(selectedRepo);
        if (!safeRepo) return false;
        const hiveInput = document.getElementById("hive-workspace");
        if (hiveInput) {
          hiveInput.value = safeRepo;
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceSwarmHost &&
          typeof globalThis.__headraceSwarmHost.triggerHiveRefresh === "function"
        ) {
          globalThis.__headraceSwarmHost.triggerHiveRefresh();
        } else if (typeof runHiveQuery === "function") {
          void runHiveQuery();
        }
        const hiveCard = document.getElementById("hive-card");
        if (hiveCard && typeof hiveCard.scrollIntoView === "function") {
          hiveCard.scrollIntoView({ behavior: "smooth", block: "start" });
        }
        return true;
      }

      function closeDetailPanel() {
        detailSeq += 1;
        handoffSeq += 1;
        copySeq += 1;
        abortDetailFetch();
        abortHandoffFetch();
        abortCopyFetch();
        selectedRepo = "";
        selectedHandoffRepo = "";
        selectedHandoffHours = 0;
        selectedHandoffMarkdown = "";
        wsSetCopyStatus("", "");

        const panel = document.getElementById("workspace-detail-panel");
        if (panel) panel.style.display = "none";
        const titleEl = document.getElementById("workspace-detail-title");
        if (titleEl) titleEl.textContent = "";
        const metaEl = document.getElementById("workspace-detail-meta");
        if (metaEl) metaEl.textContent = "";
        const summaryEl = document.getElementById("workspace-detail-summary");
        if (summaryEl && typeof summaryEl.replaceChildren === "function") {
          summaryEl.replaceChildren();
        }
        const cmdsEl = document.getElementById("workspace-next-commands");
        if (cmdsEl && typeof cmdsEl.replaceChildren === "function") {
          cmdsEl.replaceChildren();
        }
        const previewEl = document.getElementById("workspace-handoff-preview");
        if (previewEl) previewEl.textContent = "";
      }

      function clearWorkspacesView() {
        listSeq += 1;
        detailSeq += 1;
        handoffSeq += 1;
        copySeq += 1;
        wsSessionSeq += 1;
        abortListFetch();
        abortDetailFetch();
        abortHandoffFetch();
        abortCopyFetch();
        selectedRepo = "";
        selectedHandoffRepo = "";
        selectedHandoffHours = 0;
        selectedHandoffMarkdown = "";
        wsSetCopyStatus("", "");

        const kpisEl = document.getElementById("workspaces-kpis");
        if (kpisEl && typeof kpisEl.replaceChildren === "function") {
          kpisEl.replaceChildren();
        }
        const wrapEl = document.getElementById("workspaces-table-wrap");
        if (wrapEl && typeof wrapEl.replaceChildren === "function") {
          wrapEl.replaceChildren();
        }
        const badgeEl = document.getElementById("workspaces-count-badge");
        if (badgeEl) {
          badgeEl.className = "badge muted-badge";
          badgeEl.textContent = "locked";
        }
        const panel = document.getElementById("workspace-detail-panel");
        if (panel) panel.style.display = "none";
        const titleEl = document.getElementById("workspace-detail-title");
        if (titleEl) titleEl.textContent = "";
        const metaEl = document.getElementById("workspace-detail-meta");
        if (metaEl) metaEl.textContent = "";
        const summaryEl = document.getElementById("workspace-detail-summary");
        if (summaryEl && typeof summaryEl.replaceChildren === "function") {
          summaryEl.replaceChildren();
        }
        const cmdsEl = document.getElementById("workspace-next-commands");
        if (cmdsEl && typeof cmdsEl.replaceChildren === "function") {
          cmdsEl.replaceChildren();
        }
        const previewEl = document.getElementById("workspace-handoff-preview");
        if (previewEl) previewEl.textContent = "";
        const hoursSel = document.getElementById("workspaces-hours-select");
        if (hoursSel) wsSetSelectIfSupported(hoursSel, "24");
      }

      const hoursSelect = document.getElementById("workspaces-hours-select");
      if (hoursSelect && typeof hoursSelect.addEventListener === "function") {
        hoursSelect.addEventListener("change", () => {
          const nextHours = wsGetSelectedHours();
          void loadWorkspaces(nextHours);
          if (selectedRepo) {
            void selectWorkspace(selectedRepo, nextHours);
          }
        });
      }

      const refreshBtn = document.getElementById("workspaces-refresh-btn");
      if (refreshBtn && typeof refreshBtn.addEventListener === "function") {
        refreshBtn.addEventListener("click", () => {
          void loadWorkspaces();
        });
      }

      const copyDetailBtn = document.getElementById("workspace-copy-handoff-btn");
      if (copyDetailBtn && typeof copyDetailBtn.addEventListener === "function") {
        copyDetailBtn.addEventListener("click", () => {
          void copyWorkspaceHandoff(selectedRepo);
        });
      }

      const openHiveBtn = document.getElementById("workspace-open-hive-btn");
      if (openHiveBtn && typeof openHiveBtn.addEventListener === "function") {
        openHiveBtn.addEventListener("click", () => {
          openSelectedWorkspaceInHive();
        });
      }

      const closeDetailBtn = document.getElementById("workspace-detail-close-btn");
      if (closeDetailBtn && typeof closeDetailBtn.addEventListener === "function") {
        closeDetailBtn.addEventListener("click", () => {
          closeDetailPanel();
        });
      }

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceWorkspacesUi = {
          loadWorkspaces,
          selectWorkspace,
          copyWorkspaceHandoff,
          clearWorkspacesView,
        };
      }
    })();`;
}
