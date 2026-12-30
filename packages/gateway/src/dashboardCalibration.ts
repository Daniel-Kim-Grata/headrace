/**
 * Safe HTML, CSS, and pure-DOM inline JS fragments for the Cockpit Dashboard
 * Empirical Model Auto-Calibration card (`#calibration-card`).
 * Uses strictly safe DOM creation APIs compatible with browsers and minimal node:vm harnesses.
 */

export function renderCalibrationStylesCss(): string {
  return `
    .cal-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }
    .cal-head-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .cal-kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 10px;
      margin-bottom: 12px;
    }
    .cal-kpi-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      margin-top: 3px;
    }
    .cal-admin-note {
      padding: 7px 10px;
      border-radius: 8px;
      background: rgba(251, 191, 36, 0.1);
      border: 1px solid rgba(251, 191, 36, 0.35);
      color: var(--amber);
      margin-bottom: 12px;
    }
    .cal-table-wrap {
      overflow-x: auto;
    }
    .cal-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      font-family: var(--mono);
    }
    .cal-table th,
    .cal-table td {
      padding: 7px 8px;
      border-bottom: 1px solid rgba(38, 49, 71, 0.7);
      text-align: left;
      white-space: nowrap;
    }
    .cal-table th {
      color: var(--muted);
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .cal-table td.num,
    .cal-table th.num {
      text-align: right;
    }
  `;
}

export function renderCalibrationCardHtml(): string {
  return `<section class="card" id="calibration-card">
      <div class="cal-head">
        <div class="cal-head-group">
          <h2 style="margin:0;">Empirical Model Auto-Calibration</h2>
          <span class="badge family" id="cal-status-badge">0 pairs ready</span>
        </div>
        <div class="cal-head-group">
          <select id="cal-task-class-select" aria-label="Calibration task class filter">
            <option value="" selected>All task classes</option>
            <option value="architecture_planning">architecture_planning</option>
            <option value="backend_implementation">backend_implementation</option>
            <option value="frontend_ui_design">frontend_ui_design</option>
            <option value="bug_triage_debugging">bug_triage_debugging</option>
            <option value="adversarial_code_review">adversarial_code_review</option>
            <option value="browser_e2e_qa">browser_e2e_qa</option>
            <option value="mobile_qa">mobile_qa</option>
            <option value="multimodal_creative_review">multimodal_creative_review</option>
            <option value="copy_and_scriptwriting">copy_and_scriptwriting</option>
            <option value="quant_math_modeling">quant_math_modeling</option>
            <option value="fast_indexing_grep">fast_indexing_grep</option>
          </select>
          <select id="cal-min-samples-select" aria-label="Calibration minimum samples">
            <option value="1">min 1</option>
            <option value="2">min 2</option>
            <option value="3" selected>min 3</option>
            <option value="5">min 5</option>
            <option value="10">min 10</option>
            <option value="20">min 20</option>
          </select>
          <select id="cal-window-days-select" aria-label="Calibration lookback window">
            <option value="7">7d</option>
            <option value="14">14d</option>
            <option value="30" selected>30d</option>
            <option value="90">90d</option>
          </select>
          <button class="secondary small" id="cal-refresh-btn">Refresh</button>
          <button class="small" id="cal-apply-btn">Apply Calibration</button>
          <button class="danger small" id="cal-reset-btn">Reset Overrides</button>
        </div>
      </div>
      <div class="acc-sub cal-admin-note" id="cal-admin-note" style="display:none;"></div>
      <div class="cal-kpis" id="cal-kpi-grid">
        <div class="kpi">
          <div class="label">Scanned Outcomes</div>
          <div class="value" id="cal-kpi-scanned">—</div>
          <div class="cal-kpi-sub" id="cal-kpi-scanned-sub">waiting for telemetry</div>
        </div>
        <div class="kpi">
          <div class="label">Pairs Ready</div>
          <div class="value" id="cal-kpi-ready">—</div>
          <div class="cal-kpi-sub" id="cal-kpi-ready-sub">eligible / total pairs</div>
        </div>
        <div class="kpi">
          <div class="label">Active Overrides</div>
          <div class="value" id="cal-kpi-overrides">—</div>
          <div class="cal-kpi-sub" id="cal-kpi-overrides-sub">persisted in eval-overrides</div>
        </div>
        <div class="kpi">
          <div class="label">Max Delta</div>
          <div class="value" id="cal-kpi-max-delta">—</div>
          <div class="cal-kpi-sub" id="cal-kpi-max-delta-sub">calibrated vs static prior</div>
        </div>
      </div>
      <div class="cal-table-wrap" id="cal-table-wrap"></div>
      <div class="out" id="cal-status-out" style="display:none; margin-top:10px;"></div>
    </section>`;
}

export function renderCalibrationScriptJs(): string {
  return `
      let calLoadSeq = 0;
      let calActionSeq = 0;
      let calSessionSeq = 0;
      let calActionBusy = false;
      let calPendingReload = false;
      let activeCalAbort = null;
      let latestCalReport = null;

      function calEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function calCanMutate() {
        return typeof canMutateAdmin === "function" ? canMutateAdmin() : false;
      }

      function calSetStatus(msg) {
        const out = document.getElementById("cal-status-out");
        if (!out) return;
        if (!msg) {
          out.textContent = "";
          out.style.display = "none";
          return;
        }
        out.textContent = msg;
        out.style.display = "block";
      }

      function calFormatSignedDelta(delta) {
        const n = typeof delta === "number" && Number.isFinite(delta) ? delta : 0;
        const sign = n > 0 ? "+" : "";
        return sign + n.toFixed(4);
      }

      function calDeltaBadgeClass(delta) {
        const n = typeof delta === "number" && Number.isFinite(delta) ? delta : 0;
        if (n >= 0.005) return "badge healthy";
        if (n <= -0.005) return "badge throttled";
        return "badge muted-badge";
      }

      function calReadFilterParams() {
        const tcSel = document.getElementById("cal-task-class-select");
        const minSel = document.getElementById("cal-min-samples-select");
        const daysSel = document.getElementById("cal-window-days-select");
        const taskClass = tcSel && typeof tcSel.value === "string" ? tcSel.value.trim() : "";
        const rawMin = minSel && minSel.value !== undefined ? Number(minSel.value) : 3;
        const rawDays = daysSel && daysSel.value !== undefined ? Number(daysSel.value) : 30;
        const minSamples = Number.isInteger(rawMin) && rawMin >= 1 && rawMin <= 100 ? rawMin : 3;
        const windowDays = Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 365 ? rawDays : 30;
        return { taskClass, minSamples, windowDays };
      }

      function calSyncAdminState() {
        const editable = calCanMutate();
        const note = document.getElementById("cal-admin-note");
        const applyBtn = document.getElementById("cal-apply-btn");
        const resetBtn = document.getElementById("cal-reset-btn");
        const refreshBtn = document.getElementById("cal-refresh-btn");
        const tcSel = document.getElementById("cal-task-class-select");
        const minSel = document.getElementById("cal-min-samples-select");
        const daysSel = document.getElementById("cal-window-days-select");

        if (note) {
          if (!editable) {
            const mode = typeof poolAdminMode === "string" ? poolAdminMode : "cli_only";
            note.textContent =
              mode === "cli_only"
                ? "Read-only (cli_only): start gateway with --admin-token-file or run 'headrace calibrate apply' / 'reset' in CLI."
                : "Read-only: unlock X-Headrace-Admin-Token in Reservoir Pool controls above to apply or reset calibration overrides.";
            note.style.display = "block";
          } else {
            note.textContent = "";
            note.style.display = "none";
          }
        }

        if (applyBtn) {
          applyBtn.disabled = !editable || calActionBusy;
        }
        if (resetBtn) {
          resetBtn.disabled = !editable || calActionBusy;
        }
        if (refreshBtn) {
          refreshBtn.disabled = calActionBusy;
        }
        if (tcSel) {
          tcSel.disabled = calActionBusy;
        }
        if (minSel) {
          minSel.disabled = calActionBusy;
        }
        if (daysSel) {
          daysSel.disabled = calActionBusy;
        }
      }

      function renderCalibrationReport(report) {
        latestCalReport = report && typeof report === "object" ? report : null;
        const badge = document.getElementById("cal-status-badge");
        const kpiScanned = document.getElementById("cal-kpi-scanned");
        const kpiScannedSub = document.getElementById("cal-kpi-scanned-sub");
        const kpiReady = document.getElementById("cal-kpi-ready");
        const kpiReadySub = document.getElementById("cal-kpi-ready-sub");
        const kpiOverrides = document.getElementById("cal-kpi-overrides");
        const kpiOverridesSub = document.getElementById("cal-kpi-overrides-sub");
        const kpiMaxDelta = document.getElementById("cal-kpi-max-delta");
        const kpiMaxDeltaSub = document.getElementById("cal-kpi-max-delta-sub");
        const tableWrap = document.getElementById("cal-table-wrap");

        const summary = (latestCalReport && latestCalReport.summary) || {};
        const entries =
          latestCalReport && Array.isArray(latestCalReport.entries) ? latestCalReport.entries : [];

        const arenaScanned = Number(summary.arenaRunsScanned || 0);
        const swarmScanned = Number(summary.swarmRunsScanned || 0);
        const ledgerScanned = Number(summary.ledgerEntriesScanned || 0);
        const totalScanned = arenaScanned + swarmScanned + ledgerScanned;
        const eligiblePairs = Number(summary.eligiblePairs || 0);
        const totalPairs = Number(summary.totalPairs || entries.length);
        const proposedUpdates = Number(summary.proposedUpdates || 0);
        const appliedCount = Number(summary.appliedOverridesCount || 0);

        if (badge) {
          if (proposedUpdates > 0) {
            badge.className = "badge critical";
            badge.textContent = String(proposedUpdates) + " update(s) ready";
          } else if (eligiblePairs > 0) {
            badge.className = "badge healthy";
            badge.textContent = String(eligiblePairs) + " pair(s) synced";
          } else {
            badge.className = "badge family";
            badge.textContent = "0 pairs ready";
          }
        }

        if (kpiScanned) kpiScanned.textContent = String(totalScanned);
        if (kpiScannedSub) {
          kpiScannedSub.textContent =
            "arena:" +
            String(arenaScanned) +
            " · swarm:" +
            String(swarmScanned) +
            " · ledger:" +
            String(ledgerScanned);
        }

        if (kpiReady) kpiReady.textContent = String(eligiblePairs) + "/" + String(totalPairs);
        if (kpiReadySub) {
          kpiReadySub.textContent =
            String(proposedUpdates) +
            " pending · min " +
            String((latestCalReport && latestCalReport.minSamples) || 3) +
            " samples";
        }

        if (kpiOverrides) kpiOverrides.textContent = String(appliedCount);
        if (kpiOverridesSub) {
          kpiOverridesSub.textContent =
            appliedCount > 0 ? "active in eval-overrides.json" : "using baseline static priors";
        }

        const pos = summary.largestPositiveDelta;
        const neg = summary.largestNegativeDelta;
        let topDelta = null;
        if (pos && neg) {
          topDelta = Math.abs(Number(pos.qualityDelta || 0)) >= Math.abs(Number(neg.qualityDelta || 0)) ? pos : neg;
        } else {
          topDelta = pos || neg || null;
        }

        if (kpiMaxDelta) {
          kpiMaxDelta.textContent = topDelta ? calFormatSignedDelta(topDelta.qualityDelta) : "—";
        }
        if (kpiMaxDeltaSub) {
          kpiMaxDeltaSub.textContent = topDelta
            ? String(topDelta.modelId || "") + " (" + String(topDelta.taskClass || "") + ")"
            : "calibrated vs static prior";
        }

        if (tableWrap && typeof tableWrap.replaceChildren === "function") {
          tableWrap.replaceChildren();
          if (entries.length === 0) {
            tableWrap.append(
              calEl(
                "div",
                "acc-sub",
                "No calibration outcomes recorded in this lookback window yet. Run Arenas, Swarms, or routed tasks to collect empirical evidence.",
              ),
            );
          } else {
            const table = calEl("table", "cal-table");
            const thead = calEl("thead");
            const headRow = calEl("tr");
            const cols = [
              { label: "Model", cls: "" },
              { label: "Task Class", cls: "" },
              { label: "Samples", cls: "num" },
              { label: "Win / Pass", cls: "num" },
              { label: "Fail %", cls: "num" },
              { label: "p50 / p95 ms", cls: "num" },
              { label: "Prior -> Cal", cls: "num" },
              { label: "Delta", cls: "num" },
              { label: "State", cls: "" },
            ];
            for (let c = 0; c < cols.length; c += 1) {
              headRow.append(calEl("th", cols[c].cls, cols[c].label));
            }
            thead.append(headRow);
            table.append(thead);

            const tbody = calEl("tbody");
            for (let i = 0; i < entries.length; i += 1) {
              const row = entries[i];
              if (!row || typeof row !== "object") continue;
              const tr = calEl("tr");

              const winPassText =
                typeof row.arenaWinRate === "number" && Number.isFinite(row.arenaWinRate)
                  ? String(Math.round(row.arenaWinRate * 100)) +
                    "%w / " +
                    String(Math.round(Number(row.empiricalSuccessRate || 0) * 100)) +
                    "%"
                  : String(Math.round(Number(row.empiricalSuccessRate || 0) * 100)) + "%";
              const failText =
                String(Math.round(Number(row.failureRate || 0) * 100)) + "%";
              const latText =
                typeof row.p50LatencyMs === "number" && typeof row.p95LatencyMs === "number"
                  ? String(row.p50LatencyMs) + " / " + String(row.p95LatencyMs) + "ms"
                  : "—";
              const priorNum = typeof row.priorScore === "number" ? row.priorScore : 0;
              const calNum = typeof row.calibratedScore === "number" ? row.calibratedScore : priorNum;
              const scoreText = priorNum.toFixed(3) + " -> " + calNum.toFixed(3);

              const deltaTd = calEl("td", "num");
              deltaTd.append(
                calEl("span", calDeltaBadgeClass(row.qualityDelta), calFormatSignedDelta(row.qualityDelta)),
              );

              const stateTd = calEl("td");
              const stateCls = row.alreadyApplied
                ? "badge healthy"
                : row.eligible
                  ? "badge family"
                  : "badge muted-badge";
              const stateText = row.alreadyApplied ? "applied" : row.eligible ? "ready" : "<min";
              stateTd.append(calEl("span", stateCls, stateText));

              tr.append(
                calEl("td", "", String(row.modelId || "")),
                calEl("td", "", String(row.taskClass || "")),
                calEl("td", "num", String(row.totalSamples || 0)),
                calEl("td", "num", winPassText),
                calEl("td", "num", failText),
                calEl("td", "num", latText),
                calEl("td", "num", scoreText),
                deltaTd,
                stateTd,
              );
              tbody.append(tr);
            }
            table.append(tbody);
            tableWrap.append(table);
          }
        }

        calSyncAdminState();
      }

      async function loadCalibration(opts) {
        if (calActionBusy) {
          calPendingReload = true;
          return false;
        }
        const preserveStatus = Boolean(opts && opts.preserveStatus);
        const reqSeq = (calLoadSeq += 1);
        const reqCalSession = calSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        if (activeCalAbort) {
          try {
            activeCalAbort.abort();
          } catch {}
          activeCalAbort = null;
        }
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeCalAbort = controller;

        const filter = calReadFilterParams();
        const qs = new URLSearchParams();
        qs.set("minSamples", String(filter.minSamples));
        qs.set("windowDays", String(filter.windowDays));
        if (filter.taskClass) qs.set("taskClass", filter.taskClass);

        const res = await fetchJsonSafe(
          "/api/calibration?" + qs.toString(),
          controller ? { signal: controller.signal } : {},
          false,
        );
        if (activeCalAbort === controller) {
          activeCalAbort = null;
        }
        if (calActionBusy) return false;
        if (reqSeq !== calLoadSeq || reqCalSession !== calSessionSeq) return false;
        if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

        if (res.status === 401) {
          if (typeof handleAuthExpired === "function") {
            handleAuthExpired("Gateway authentication required (HTTP 401).");
          }
          return false;
        }
        if (!res.ok) {
          calSetStatus(res.error || "Failed to load empirical calibration report.");
          return false;
        }
        if (!preserveStatus) {
          calSetStatus("");
        }
        renderCalibrationReport(res.data);
        return true;
      }

      async function applyCalibration() {
        if (!calCanMutate()) {
          calSyncAdminState();
          calSetStatus("Admin authorization required to apply calibration overrides.");
          return false;
        }
        if (calActionBusy) return false;

        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const reqCalSession = calSessionSeq;
        const reqActionSeq = (calActionSeq += 1);
        calLoadSeq += 1;
        calPendingReload = false;
        if (activeCalAbort) {
          try {
            activeCalAbort.abort();
          } catch {}
          activeCalAbort = null;
        }
        const filter = calReadFilterParams();
        const body = {
          mode: "merge",
          minSamples: filter.minSamples,
          windowDays: filter.windowDays,
        };
        if (filter.taskClass) body.taskClass = filter.taskClass;

        calActionBusy = true;
        calSyncAdminState();
        try {
          const res = await fetchJsonSafe(
            "/api/calibration/apply",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
            true,
          );
          if (reqCalSession !== calSessionSeq || reqActionSeq !== calActionSeq) return false;
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

          if (res.status === 401) {
            calPendingReload = false;
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }
          if (!res.ok) {
            calSetStatus(res.error || "Failed to apply empirical calibration.");
            return false;
          }
          if (res.data && res.data.report) {
            renderCalibrationReport(res.data.report);
          }
          const appliedCount =
            res.data && typeof res.data.appliedCount === "number" ? res.data.appliedCount : 0;
          const totalCount =
            res.data && typeof res.data.totalObservationsCount === "number"
              ? res.data.totalObservationsCount
              : 0;
          calSetStatus(
            "Applied empirical calibration: " +
              String(appliedCount) +
              " pair(s) updated (" +
              String(totalCount) +
              " active observations).",
          );
          if (
            typeof globalThis !== "undefined" &&
            globalThis.__headraceSwarmHost &&
            typeof globalThis.__headraceSwarmHost.triggerRouteRefresh === "function"
          ) {
            globalThis.__headraceSwarmHost.triggerRouteRefresh();
          }
          return true;
        } finally {
          if (
            reqActionSeq === calActionSeq &&
            reqCalSession === calSessionSeq &&
            (typeof sessionSeq !== "number" || reqSession === sessionSeq)
          ) {
            calActionBusy = false;
            calSyncAdminState();
            if (calPendingReload) {
              calPendingReload = false;
              void loadCalibration({ preserveStatus: true });
            }
          }
        }
      }

      async function resetCalibration() {
        if (!calCanMutate()) {
          calSyncAdminState();
          calSetStatus("Admin authorization required to reset calibration overrides.");
          return false;
        }
        if (calActionBusy) return false;

        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const reqCalSession = calSessionSeq;
        const reqActionSeq = (calActionSeq += 1);
        calLoadSeq += 1;
        calPendingReload = false;
        if (activeCalAbort) {
          try {
            activeCalAbort.abort();
          } catch {}
          activeCalAbort = null;
        }
        const filter = calReadFilterParams();
        const body = {
          minSamples: filter.minSamples,
          windowDays: filter.windowDays,
        };
        if (filter.taskClass) body.taskClass = filter.taskClass;

        calActionBusy = true;
        calSyncAdminState();
        try {
          const res = await fetchJsonSafe(
            "/api/calibration/reset",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
            true,
          );
          if (reqCalSession !== calSessionSeq || reqActionSeq !== calActionSeq) return false;
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

          if (res.status === 401) {
            calPendingReload = false;
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }
          if (!res.ok) {
            calSetStatus(res.error || "Failed to reset calibration overrides.");
            return false;
          }
          if (res.data && res.data.report) {
            renderCalibrationReport(res.data.report);
          }
          const removed =
            res.data && typeof res.data.removedCount === "number" ? res.data.removedCount : 0;
          const remaining =
            res.data && typeof res.data.remainingCount === "number" ? res.data.remainingCount : 0;
          calSetStatus(
            "Reset calibration overrides: removed " +
              String(removed) +
              " (" +
              String(remaining) +
              " remaining).",
          );
          if (
            typeof globalThis !== "undefined" &&
            globalThis.__headraceSwarmHost &&
            typeof globalThis.__headraceSwarmHost.triggerRouteRefresh === "function"
          ) {
            globalThis.__headraceSwarmHost.triggerRouteRefresh();
          }
          return true;
        } finally {
          if (
            reqActionSeq === calActionSeq &&
            reqCalSession === calSessionSeq &&
            (typeof sessionSeq !== "number" || reqSession === sessionSeq)
          ) {
            calActionBusy = false;
            calSyncAdminState();
            if (calPendingReload) {
              calPendingReload = false;
              void loadCalibration({ preserveStatus: true });
            }
          }
        }
      }

      function clearCalibrationView() {
        calLoadSeq += 1;
        calActionSeq += 1;
        calSessionSeq += 1;
        calActionBusy = false;
        calPendingReload = false;
        latestCalReport = null;
        if (activeCalAbort) {
          try {
            activeCalAbort.abort();
          } catch {}
          activeCalAbort = null;
        }

        const badge = document.getElementById("cal-status-badge");
        if (badge) {
          badge.className = "badge family";
          badge.textContent = "locked";
        }
        const kpiIds = [
          "cal-kpi-scanned",
          "cal-kpi-ready",
          "cal-kpi-overrides",
          "cal-kpi-max-delta",
        ];
        for (let i = 0; i < kpiIds.length; i += 1) {
          const el = document.getElementById(kpiIds[i]);
          if (el) el.textContent = "—";
        }
        const subIds = [
          "cal-kpi-scanned-sub",
          "cal-kpi-ready-sub",
          "cal-kpi-overrides-sub",
          "cal-kpi-max-delta-sub",
        ];
        for (let i = 0; i < subIds.length; i += 1) {
          const el = document.getElementById(subIds[i]);
          if (el) el.textContent = "locked";
        }
        const tableWrap = document.getElementById("cal-table-wrap");
        if (tableWrap && typeof tableWrap.replaceChildren === "function") {
          tableWrap.replaceChildren();
        }
        const note = document.getElementById("cal-admin-note");
        if (note) {
          note.textContent = "";
          note.style.display = "none";
        }
        const applyBtn = document.getElementById("cal-apply-btn");
        if (applyBtn) applyBtn.disabled = true;
        const resetBtn = document.getElementById("cal-reset-btn");
        if (resetBtn) resetBtn.disabled = true;
        const refreshBtn = document.getElementById("cal-refresh-btn");
        if (refreshBtn) refreshBtn.disabled = false;
        const tcSel = document.getElementById("cal-task-class-select");
        if (tcSel) tcSel.disabled = false;
        const minSel = document.getElementById("cal-min-samples-select");
        if (minSel) minSel.disabled = false;
        const daysSel = document.getElementById("cal-window-days-select");
        if (daysSel) daysSel.disabled = false;
        calSetStatus("");
      }

      function bindCalibrationUiEvents() {
        const refreshBtn = document.getElementById("cal-refresh-btn");
        if (refreshBtn && typeof refreshBtn.addEventListener === "function") {
          refreshBtn.addEventListener("click", () => {
            void loadCalibration();
          });
        }
        const applyBtn = document.getElementById("cal-apply-btn");
        if (applyBtn && typeof applyBtn.addEventListener === "function") {
          applyBtn.addEventListener("click", () => {
            void applyCalibration();
          });
        }
        const resetBtn = document.getElementById("cal-reset-btn");
        if (resetBtn && typeof resetBtn.addEventListener === "function") {
          resetBtn.addEventListener("click", () => {
            void resetCalibration();
          });
        }
        const tcSel = document.getElementById("cal-task-class-select");
        if (tcSel && typeof tcSel.addEventListener === "function") {
          tcSel.addEventListener("change", () => {
            void loadCalibration();
          });
        }
        const minSel = document.getElementById("cal-min-samples-select");
        if (minSel && typeof minSel.addEventListener === "function") {
          minSel.addEventListener("change", () => {
            void loadCalibration();
          });
        }
        const daysSel = document.getElementById("cal-window-days-select");
        if (daysSel && typeof daysSel.addEventListener === "function") {
          daysSel.addEventListener("change", () => {
            void loadCalibration();
          });
        }
      }

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceCalibrationUi = {
          loadCalibration,
          clearCalibrationView,
          syncAdminState: calSyncAdminState,
          applyCalibration,
          resetCalibration,
          renderCalibrationReport,
        };
      }

      bindCalibrationUiEvents();
  `;
}
