/**
 * Safe HTML, responsive dark-mode CSS, and pure-DOM inline JS fragments for the
 * Cockpit Dashboard Scheduler & Operations Mission Control card (`#scheduler-mission-section`).
 * Uses strictly safe DOM creation APIs compatible with browsers and minimal node:vm harnesses.
 */

export function renderSchedulerStylesCss(): string {
  return `
    .sched-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }
    .sched-head-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .sched-admin-note {
      padding: 7px 10px;
      border-radius: 8px;
      background: rgba(251, 191, 36, 0.1);
      border: 1px solid rgba(251, 191, 36, 0.35);
      color: var(--amber);
      margin-bottom: 12px;
    }
    .sched-readiness-strip {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      padding: 10px 12px;
      margin-bottom: 12px;
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      font-family: var(--mono);
      font-size: 12px;
    }
    .sched-readiness-strip:empty {
      display: none;
    }
    .sched-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      font-family: var(--mono);
      min-width: 640px;
    }
    .sched-table th,
    .sched-table td {
      text-align: left;
      padding: 8px 8px;
      border-bottom: 1px solid rgba(38, 49, 71, 0.7);
      vertical-align: top;
    }
    .sched-table th {
      color: var(--muted);
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .sched-id-main {
      font-weight: 700;
      color: var(--text);
      overflow-wrap: anywhere;
    }
    .sched-sub {
      font-size: 11px;
      color: var(--muted);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .sched-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    @media (max-width: 720px) {
      .sched-readiness-strip {
        flex-direction: column;
        align-items: flex-start;
      }
      .sched-table {
        min-width: 520px;
      }
    }
  `;
}

export function renderSchedulerSectionHtml(): string {
  return `<section class="card" id="scheduler-mission-section">
      <div class="sched-head">
        <div class="sched-head-group">
          <h2 style="margin:0;">Scheduler &amp; Operations Mission Control</h2>
          <span class="badge muted-badge" id="scheduler-count-badge">0 schedules</span>
        </div>
        <div class="sched-head-group">
          <button class="secondary small" id="scheduler-refresh-btn" type="button">Refresh</button>
        </div>
      </div>
      <div class="acc-sub sched-admin-note" id="scheduler-admin-note" style="display:none;"></div>
      <div class="sched-readiness-strip" id="ops-readiness-strip"></div>
      <div class="table-scroll" id="scheduler-list-wrap"></div>
      <div class="out" id="scheduler-action-out" style="display:none; margin-top:10px;"></div>
    </section>`;
}

export function renderSchedulerScriptJs(): string {
  return `(function () {
      let schedulerLoadSeq = 0;
      let schedulerActionSeq = 0;
      let schedulerSessionSeq = 0;
      let activeSchedulerLoadAbort = null;
      const activeSchedulerActionAborts = new Set();
      const busyIds = new Set();
      let latestSchedules = [];
      let latestAuthData = null;
      let latestAutopilotData = null;
      let scheduleActionButtons = [];

      function schedEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function schedIsUnsafeKey(id) {
        return id === "__proto__" || id === "constructor" || id === "prototype";
      }

      function schedCanMutate() {
        return typeof canMutateAdmin === "function" ? Boolean(canMutateAdmin()) : false;
      }

      function schedScrubText(raw) {
        if (typeof raw !== "string" || !raw) return "";
        let out = "";
        let i = 0;
        const len = raw.length;
        while (i < len) {
          const c = raw.charCodeAt(i);
          if (c === 0x1b) {
            const nxt = i + 1 < len ? raw.charCodeAt(i + 1) : -1;
            if (nxt === 0x5b) {
              // 7-bit CSI: ESC [ params intermediates final
              i += 2;
              while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
              while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
              if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
              continue;
            }
            if (nxt === 0x5d) {
              // 7-bit OSC: ESC ] ... (BEL | 8-bit ST 0x9c | ESC + ST)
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
              // 7-bit DCS (P), SOS (X), PM (^), APC (_) ... ST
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
            // 8-bit C1 CSI: 0x9b params intermediates final
            i += 1;
            while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
            while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
            if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
            continue;
          }
          if (c === 0x9d) {
            // 8-bit C1 OSC: 0x9d ... (BEL | 8-bit ST 0x9c | ESC + ST)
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
            // 8-bit C1 DCS / SOS / PM / APC ... ST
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
          if (c === 0x09 || c === 0x0a || c === 0x0d) {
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
          .replace(/\\bBearer\\s+\\S{4,}/gi, "Bearer [REDACTED]")
          .replace(/(?:hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\\.|xai-|eyJ)[A-Za-z0-9._-]{4,}/g, "[REDACTED]")
          .replace(/(?:^|[^A-Za-z])((?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|gsk_|hf_|acct_|org_|cus_|usr_|user_)[A-Za-z0-9._-]{3,})/gi, function (m, tok) {
            return m.slice(0, m.length - tok.length) + "[REDACTED]";
          })
          .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/g, "[redacted-email]")
          .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "[redacted-uuid]")
          .replace(/(?:^|[^A-Za-z0-9])([0-9a-f]{32,})(?=$|[^A-Za-z0-9])/gi, function (m, tok) {
            return m.slice(0, m.length - tok.length) + "[REDACTED]";
          });
        return out.replace(/\\s+/g, " ").trim();
      }

      function schedSetActionOut(msg) {
        const out = document.getElementById("scheduler-action-out");
        if (!out) return;
        const clean = schedScrubText(msg);
        if (!clean) {
          out.textContent = "";
          out.style.display = "none";
          return;
        }
        out.textContent = clean;
        out.style.display = "block";
      }

      function abortActiveSchedulerLoad() {
        if (activeSchedulerLoadAbort) {
          try {
            activeSchedulerLoadAbort.abort();
          } catch {}
          activeSchedulerLoadAbort = null;
        }
      }

      function abortAllSchedulerActions() {
        activeSchedulerActionAborts.forEach((ctrl) => {
          try {
            ctrl.abort();
          } catch {}
        });
        activeSchedulerActionAborts.clear();
      }

      async function schedFetchJson(url, init, includeAdmin) {
        if (typeof fetchJsonSafe === "function") {
          return fetchJsonSafe(url, init || {}, Boolean(includeAdmin));
        }
        try {
          const opts = Object.assign({}, init || {});
          if (typeof authHeaders === "function") {
            opts.headers = authHeaders(opts.headers || {}, Boolean(includeAdmin));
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

      function formatCadenceText(sched) {
        if (!sched || typeof sched !== "object") return "manual";
        if (
          typeof sched.intervalMinutes === "number" &&
          Number.isInteger(sched.intervalMinutes) &&
          sched.intervalMinutes >= 1
        ) {
          return "every " + String(sched.intervalMinutes) + "m";
        }
        if (
          typeof sched.utcHour === "number" &&
          Number.isInteger(sched.utcHour) &&
          sched.utcHour >= 0 &&
          sched.utcHour <= 23
        ) {
          const m =
            typeof sched.utcMinute === "number" &&
            Number.isInteger(sched.utcMinute) &&
            sched.utcMinute >= 0 &&
            sched.utcMinute <= 59
              ? sched.utcMinute
              : 0;
          const hh = sched.utcHour < 10 ? "0" + String(sched.utcHour) : String(sched.utcHour);
          const mm = m < 10 ? "0" + String(m) : String(m);
          return "daily " + hh + ":" + mm + " UTC";
        }
        return "manual";
      }

      function formatTimestampCompact(raw) {
        if (typeof raw !== "string" || !raw.trim()) return "—";
        const trimmed = raw.trim();
        if (trimmed.length >= 19 && trimmed.charAt(10) === "T") {
          return trimmed.slice(0, 10) + " " + trimmed.slice(11, 16) + "Z";
        }
        return schedScrubText(trimmed) || "—";
      }

      function renderOpsReadinessStrip() {
        const strip = document.getElementById("ops-readiness-strip");
        if (!strip || typeof strip.replaceChildren !== "function") return;
        strip.replaceChildren();

        // 1. Auth Health badge (strict zero-PII closed template)
        const authSum =
          latestAuthData &&
          typeof latestAuthData === "object" &&
          latestAuthData.summary &&
          typeof latestAuthData.summary === "object"
            ? latestAuthData.summary
            : null;
        if (
          authSum &&
          (typeof authSum.total === "number" ||
            typeof authSum.healthy === "number" ||
            typeof authSum.auth_expired === "number" ||
            typeof authSum.expiring_soon === "number" ||
            typeof authSum.degraded === "number")
        ) {
          const expired = Math.max(0, Math.floor(Number(authSum.auth_expired || 0)));
          const degraded = Math.max(0, Math.floor(Number(authSum.degraded || 0)));
          const offline = Math.max(0, Math.floor(Number(authSum.offline || 0)));
          const noModels = Math.max(0, Math.floor(Number(authSum.no_models || 0)));
          const expiring = Math.max(0, Math.floor(Number(authSum.expiring_soon || 0)));

          let authClass = "badge healthy";
          let authText = "AUTH OK";
          if (expired > 0 || degraded > 0 || offline > 0 || noModels > 0) {
            const parts = [];
            if (expired > 0) parts.push(String(expired) + " expired");
            if (degraded > 0) parts.push(String(degraded) + " degraded");
            if (offline > 0) parts.push(String(offline) + " offline");
            if (noModels > 0) parts.push(String(noModels) + " no-models");
            if (expiring > 0) parts.push(String(expiring) + " expiring");
            authClass = "badge throttled";
            authText = "AUTH ALERT: " + parts.join(" · ");
          } else if (expiring > 0) {
            authClass = "badge critical";
            authText = "AUTH EXPIRING (" + String(expiring) + ")";
          }
          strip.append(schedEl("span", authClass, authText));
        } else {
          strip.append(schedEl("span", "badge muted-badge", "AUTH: unavailable"));
        }

        // 2. Autopilot window badge + Auto-Calibrate ON/OFF (strict zero-PII closed template)
        const hasAutopilot =
          latestAutopilotData &&
          typeof latestAutopilotData === "object" &&
          ((latestAutopilotData.config && typeof latestAutopilotData.config === "object") ||
            Array.isArray(latestAutopilotData.recommendations));
        if (hasAutopilot) {
          const recs = Array.isArray(latestAutopilotData.recommendations)
            ? latestAutopilotData.recommendations
            : [];
          let hasHeavy = false;
          let minWait = null;
          for (let i = 0; i < recs.length; i += 1) {
            const r = recs[i];
            if (!r || typeof r !== "object") continue;
            if (r.action === "heavy_swarm_open") {
              hasHeavy = true;
            } else if (
              r.action === "wait_for_reset" &&
              typeof r.waitMinutes === "number" &&
              Number.isFinite(r.waitMinutes) &&
              r.waitMinutes >= 1
            ) {
              const mins = Math.min(10080, Math.max(1, Math.ceil(r.waitMinutes)));
              if (minWait === null || mins < minWait) {
                minWait = mins;
              }
            }
          }

          let winClass = "badge family";
          let winText = "Normal routing window";
          if (hasHeavy) {
            winClass = "badge healthy";
            winText = "Heavy swarm window open now";
          } else if (minWait !== null) {
            winClass = "badge critical";
            winText = "Wait " + String(minWait) + "m for quota reset";
          }
          strip.append(schedEl("span", winClass, winText));

          const autoCalOn = Boolean(
            latestAutopilotData.config && latestAutopilotData.config.autoCalibrateEnabled === true,
          );
          strip.append(
            schedEl(
              "span",
              autoCalOn ? "badge healthy" : "badge muted-badge",
              autoCalOn ? "Auto-Calibrate: ON" : "Auto-Calibrate: OFF",
            ),
          );
        } else {
          strip.append(schedEl("span", "badge muted-badge", "Autopilot: unavailable"));
        }
      }

      function syncAdminState() {
        const editable = schedCanMutate();
        const note = document.getElementById("scheduler-admin-note");
        if (note) {
          if (!editable) {
            const mode = typeof poolAdminMode === "string" ? poolAdminMode : "cli_only";
            note.textContent =
              mode === "cli_only"
                ? "Read-only (cli_only): start gateway with --admin-token-file or run 'headrace schedule ...' in CLI."
                : "Read-only: unlock X-Headrace-Admin-Token in Reservoir Pool controls above to enable, disable, or run schedules.";
            note.style.display = "block";
          } else {
            note.textContent = "";
            note.style.display = "none";
          }
        }

        for (let i = 0; i < scheduleActionButtons.length; i += 1) {
          const entry = scheduleActionButtons[i];
          const locked = !editable || busyIds.has(entry.id);
          if (entry.toggleBtn) entry.toggleBtn.disabled = locked;
          if (entry.runBtn) entry.runBtn.disabled = locked;
        }
      }

      function renderSchedulesList(errorText) {
        const wrap = document.getElementById("scheduler-list-wrap");
        const badge = document.getElementById("scheduler-count-badge");
        scheduleActionButtons = [];

        if (!wrap || typeof wrap.replaceChildren !== "function") return;
        wrap.replaceChildren();

        if (errorText) {
          if (badge) {
            badge.className = "badge muted-badge";
            badge.textContent = "unavailable";
          }
          wrap.append(schedEl("div", "acc-sub", schedScrubText(errorText)));
          syncAdminState();
          return;
        }

        const total = latestSchedules.length;
        let enabledCount = 0;
        for (let i = 0; i < total; i += 1) {
          if (latestSchedules[i] && latestSchedules[i].enabled) enabledCount += 1;
        }
        if (badge) {
          badge.className = enabledCount > 0 ? "badge healthy" : "badge muted-badge";
          badge.textContent =
            total === 0
              ? "0 schedules"
              : String(enabledCount) + "/" + String(total) + " enabled";
        }

        if (total === 0) {
          wrap.append(
            schedEl(
              "div",
              "acc-sub",
              "No scheduled tasks configured yet. Add one with 'headrace schedule add' or POST /api/schedules.",
            ),
          );
          syncAdminState();
          return;
        }

        const table = schedEl("table", "sched-table");
        const thead = document.createElement("thead");
        const headRow = document.createElement("tr");
        const cols = ["Schedule", "Kind", "State", "Cadence", "Next Run", "Last Run", "Actions"];
        for (let i = 0; i < cols.length; i += 1) {
          headRow.append(schedEl("th", "", cols[i]));
        }
        thead.append(headRow);
        table.append(thead);

        const tbody = document.createElement("tbody");
        const editable = schedCanMutate();

        for (let i = 0; i < latestSchedules.length; i += 1) {
          const sched = latestSchedules[i];
          if (!sched || typeof sched !== "object") continue;
          const id = typeof sched.id === "string" ? sched.id.trim() : "";
          if (!id || schedIsUnsafeKey(id)) continue;

          const tr = document.createElement("tr");

          // Schedule ID + optional recipe/description
          const tdId = document.createElement("td");
          tdId.append(schedEl("div", "sched-id-main", id));
          const subParts = [];
          if (typeof sched.recipeId === "string" && sched.recipeId.trim()) {
            subParts.push("recipe: " + schedScrubText(sched.recipeId));
          }
          if (typeof sched.description === "string" && sched.description.trim()) {
            subParts.push(schedScrubText(sched.description));
          }
          if (subParts.length > 0) {
            tdId.append(schedEl("div", "sched-sub", subParts.join(" · ")));
          }
          tr.append(tdId);

          // Kind badge
          const tdKind = document.createElement("td");
          tdKind.append(schedEl("span", "badge family", String(sched.kind || "unknown")));
          tr.append(tdKind);

          // Enabled / Disabled badge
          const tdState = document.createElement("td");
          const isEnabled = sched.enabled === true;
          tdState.append(
            schedEl(
              "span",
              isEnabled ? "badge healthy" : "badge muted-badge",
              isEnabled ? "ENABLED" : "DISABLED",
            ),
          );
          tr.append(tdState);

          // Cadence
          tr.append(schedEl("td", "", formatCadenceText(sched)));

          // Next Run
          tr.append(schedEl("td", "", isEnabled ? formatTimestampCompact(sched.nextRunAt) : "—"));

          // Last Status + skip reason
          const tdLast = document.createElement("td");
          const statusStr = typeof sched.lastStatus === "string" && sched.lastStatus ? sched.lastStatus : "";
          let statusClass = "badge muted-badge";
          if (statusStr === "ok") statusClass = "badge healthy";
          else if (statusStr === "skipped_headroom" || statusStr === "skipped_guardrail") {
            statusClass = "badge critical";
          } else if (statusStr === "error") {
            statusClass = "badge throttled";
          }
          tdLast.append(schedEl("span", statusClass, statusStr || "never"));
          if (typeof sched.lastSkipReason === "string" && sched.lastSkipReason.trim()) {
            tdLast.append(schedEl("div", "sched-sub", schedScrubText(sched.lastSkipReason)));
          } else if (typeof sched.lastRunAt === "string" && sched.lastRunAt.trim()) {
            tdLast.append(schedEl("div", "sched-sub", formatTimestampCompact(sched.lastRunAt)));
          }
          tr.append(tdLast);

          // Actions: Enable/Disable + Run Now
          const tdActions = document.createElement("td");
          const actWrap = schedEl("div", "sched-actions");
          const isBusy = busyIds.has(id);

          const toggleBtn = schedEl(
            "button",
            "secondary small",
            isEnabled ? "Disable" : "Enable",
          );
          toggleBtn.type = "button";
          toggleBtn.setAttribute("data-sched-action", "toggle");
          toggleBtn.setAttribute("data-sched-id", id);
          toggleBtn.disabled = !editable || isBusy;
          toggleBtn.addEventListener("click", () => {
            void toggleScheduleEnabled(sched);
          });

          const runBtn = schedEl("button", "small", "Run Now");
          runBtn.type = "button";
          runBtn.setAttribute("data-sched-action", "run");
          runBtn.setAttribute("data-sched-id", id);
          runBtn.disabled = !editable || isBusy;
          runBtn.addEventListener("click", () => {
            void runScheduleNowUi(sched);
          });

          scheduleActionButtons.push({ id, toggleBtn, runBtn });
          actWrap.append(toggleBtn, runBtn);
          tdActions.append(actWrap);
          tr.append(tdActions);

          tbody.append(tr);
        }

        table.append(tbody);
        wrap.append(table);
        syncAdminState();
      }

      async function loadSchedulerMission(opts) {
        const preserveActionOut = Boolean(opts && opts.preserveActionOut);
        const reqSeq = (schedulerLoadSeq += 1);
        const reqSchedSession = schedulerSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;

        abortActiveSchedulerLoad();
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeSchedulerLoadAbort = controller;
        const fetchInit = controller ? { signal: controller.signal } : {};

        try {
          const results = await Promise.all([
            schedFetchJson("/api/auth/health", fetchInit, false),
            schedFetchJson("/api/autopilot", fetchInit, false),
            schedFetchJson("/api/schedules", fetchInit, false),
          ]);

          if (reqSeq !== schedulerLoadSeq || reqSchedSession !== schedulerSessionSeq) return false;
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

          const authRes = results[0];
          const autoRes = results[1];
          const schedRes = results[2];

          if (authRes.status === 401 || autoRes.status === 401 || schedRes.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }

          latestAuthData =
            authRes.ok && authRes.data && typeof authRes.data === "object" ? authRes.data : null;
          latestAutopilotData =
            autoRes.ok && autoRes.data && typeof autoRes.data === "object" ? autoRes.data : null;
          renderOpsReadinessStrip();

          if (!preserveActionOut) {
            schedSetActionOut("");
          }

          if (
            schedRes.ok &&
            schedRes.data &&
            typeof schedRes.data === "object" &&
            Array.isArray(schedRes.data.schedules)
          ) {
            const cleaned = [];
            for (let i = 0; i < schedRes.data.schedules.length; i += 1) {
              const item = schedRes.data.schedules[i];
              if (!item || typeof item !== "object" || Array.isArray(item)) continue;
              if (typeof item.id !== "string" || !item.id.trim() || schedIsUnsafeKey(item.id.trim())) {
                continue;
              }
              cleaned.push(item);
            }
            latestSchedules = cleaned;
            renderSchedulesList("");
            return true;
          }

          latestSchedules = [];
          renderSchedulesList(
            schedRes.ok
              ? "No scheduled tasks reported by gateway."
              : "Scheduler unavailable (" +
                  String(schedRes.error || "HTTP " + String(schedRes.status || 0)) +
                  ").",
          );
          return false;
        } finally {
          if (activeSchedulerLoadAbort === controller) {
            activeSchedulerLoadAbort = null;
          }
        }
      }

      async function toggleScheduleEnabled(sched) {
        if (!sched || typeof sched !== "object" || typeof sched.id !== "string") return false;
        const id = sched.id.trim();
        if (!id || schedIsUnsafeKey(id)) return false;

        if (!schedCanMutate()) {
          syncAdminState();
          schedSetActionOut("Admin authorization required to toggle schedule '" + id + "'.");
          return false;
        }
        if (busyIds.has(id)) return false;

        const nextEnabled = !(sched.enabled === true);
        const reqActionSeq = (schedulerActionSeq += 1);
        const reqSchedSession = schedulerSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;

        const controller = typeof AbortController === "function" ? new AbortController() : null;
        if (controller) activeSchedulerActionAborts.add(controller);

        busyIds.add(id);
        syncAdminState();
        try {
          const res = await schedFetchJson(
            "/api/schedules/" + encodeURIComponent(id),
            {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ enabled: nextEnabled }),
              ...(controller ? { signal: controller.signal } : {}),
            },
            true,
          );

          if (reqSchedSession !== schedulerSessionSeq) return false;
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }
          if (res.status === 403) {
            if (reqActionSeq === schedulerActionSeq) {
              schedSetActionOut(res.error || "Admin authorization required (HTTP 403).");
            }
            return false;
          }
          if (res.status === 409) {
            if (reqActionSeq === schedulerActionSeq) {
              schedSetActionOut(res.error || "Schedule '" + id + "' is busy (HTTP 409).");
            }
            return false;
          }
          if (!res.ok) {
            if (reqActionSeq === schedulerActionSeq) {
              schedSetActionOut(
                res.error || "Failed to update schedule '" + id + "' (HTTP " + String(res.status || 0) + ").",
              );
            }
            return false;
          }

          if (reqActionSeq === schedulerActionSeq) {
            schedSetActionOut(
              "Schedule '" + id + "' " + (nextEnabled ? "enabled" : "disabled") + ".",
            );
          }
          await loadSchedulerMission({ preserveActionOut: true });
          return true;
        } finally {
          if (controller) activeSchedulerActionAborts.delete(controller);
          if (
            reqSchedSession === schedulerSessionSeq &&
            (typeof sessionSeq !== "number" || reqSession === sessionSeq)
          ) {
            busyIds.delete(id);
            syncAdminState();
          }
        }
      }

      async function runScheduleNowUi(sched) {
        if (!sched || typeof sched !== "object" || typeof sched.id !== "string") return false;
        const id = sched.id.trim();
        if (!id || schedIsUnsafeKey(id)) return false;

        if (!schedCanMutate()) {
          syncAdminState();
          schedSetActionOut("Admin authorization required to run schedule '" + id + "'.");
          return false;
        }
        if (busyIds.has(id)) return false;

        const reqActionSeq = (schedulerActionSeq += 1);
        const reqSchedSession = schedulerSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;

        const controller = typeof AbortController === "function" ? new AbortController() : null;
        if (controller) activeSchedulerActionAborts.add(controller);

        busyIds.add(id);
        syncAdminState();
        try {
          const res = await schedFetchJson(
            "/api/schedules/" + encodeURIComponent(id) + "/run",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ dryRun: false }),
              ...(controller ? { signal: controller.signal } : {}),
            },
            true,
          );

          if (reqSchedSession !== schedulerSessionSeq) return false;
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }
          if (res.status === 403) {
            if (reqActionSeq === schedulerActionSeq) {
              schedSetActionOut(res.error || "Admin authorization required (HTTP 403).");
            }
            return false;
          }
          if (res.status === 409) {
            if (reqActionSeq === schedulerActionSeq) {
              schedSetActionOut(
                res.error || "Schedule '" + id + "' is already running (HTTP 409).",
              );
            }
            return false;
          }
          if (!res.ok) {
            if (reqActionSeq === schedulerActionSeq) {
              schedSetActionOut(
                res.error || "Failed to run schedule '" + id + "' (HTTP " + String(res.status || 0) + ").",
              );
            }
            return false;
          }

          const runObj =
            res.data && typeof res.data === "object" && res.data.run && typeof res.data.run === "object"
              ? res.data.run
              : null;
          const runStatus = runObj && typeof runObj.status === "string" ? runObj.status : "ok";
          const runSummary = runObj && typeof runObj.summary === "string" ? runObj.summary : "";
          if (reqActionSeq === schedulerActionSeq) {
            schedSetActionOut(
              "Ran schedule '" +
                id +
                "': status=" +
                runStatus +
                (runSummary ? " — " + runSummary : "."),
            );
          }
          await loadSchedulerMission({ preserveActionOut: true });
          return true;
        } finally {
          if (controller) activeSchedulerActionAborts.delete(controller);
          if (
            reqSchedSession === schedulerSessionSeq &&
            (typeof sessionSeq !== "number" || reqSession === sessionSeq)
          ) {
            busyIds.delete(id);
            syncAdminState();
          }
        }
      }

      function clearSchedulerView() {
        schedulerLoadSeq += 1;
        schedulerActionSeq += 1;
        schedulerSessionSeq += 1;
        abortActiveSchedulerLoad();
        abortAllSchedulerActions();
        busyIds.clear();
        latestSchedules = [];
        latestAuthData = null;
        latestAutopilotData = null;
        scheduleActionButtons = [];

        const strip = document.getElementById("ops-readiness-strip");
        if (strip && typeof strip.replaceChildren === "function") {
          strip.replaceChildren();
        }
        const wrap = document.getElementById("scheduler-list-wrap");
        if (wrap && typeof wrap.replaceChildren === "function") {
          wrap.replaceChildren();
        }
        const badge = document.getElementById("scheduler-count-badge");
        if (badge) {
          badge.className = "badge muted-badge";
          badge.textContent = "locked";
        }
        const note = document.getElementById("scheduler-admin-note");
        if (note) {
          note.textContent = "";
          note.style.display = "none";
        }
        schedSetActionOut("");
      }

      const refreshBtn = document.getElementById("scheduler-refresh-btn");
      if (refreshBtn && typeof refreshBtn.addEventListener === "function") {
        refreshBtn.addEventListener("click", () => {
          void loadSchedulerMission();
        });
      }

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceSchedulerUi = {
          loadSchedulerMission,
          clearSchedulerView,
          syncAdminState,
        };
      }
    })();`;
}
