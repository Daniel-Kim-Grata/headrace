/**
 * Safe HTML, CSS, and pure-DOM inline JS fragments for the Cockpit Dashboard
 * inline Subscription Cost & Plan Configurator inside `#history-card`.
 * Uses strictly safe DOM APIs and works in both real browsers and minimal node:vm harnesses.
 */

export function renderCostsStylesCss(): string {
  return `
    .costs-editor-box {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 14px;
      margin-bottom: 14px;
    }
    .costs-editor-summary {
      cursor: pointer;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      font-size: 13px;
      font-weight: 600;
      color: var(--accent);
      user-select: none;
    }
    .costs-editor-body {
      margin-top: 12px;
      display: grid;
      gap: 10px;
    }
    .costs-admin-note {
      padding: 7px 10px;
      border-radius: 8px;
      background: rgba(251, 191, 36, 0.1);
      border: 1px solid rgba(251, 191, 36, 0.35);
      color: var(--amber);
    }
    .costs-rows-list {
      display: grid;
      gap: 8px;
    }
    .costs-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .costs-row-meta {
      display: grid;
      gap: 2px;
      min-width: 180px;
      flex: 1;
    }
    .costs-row-title {
      font-size: 13px;
      font-weight: 600;
      color: var(--text);
    }
    .costs-row-controls {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .costs-usd-input {
      width: 96px;
      font-family: var(--mono);
      text-align: right;
    }
    .costs-actions-bar {
      margin-bottom: 0;
    }
  `;
}

export function renderCostsEditorHtml(): string {
  return `<details class="costs-editor-box" id="costs-editor-box">
      <summary class="costs-editor-summary" id="costs-editor-summary">
        <span>Edit Subscription Costs &amp; Plan Budget</span>
        <span class="badge family" id="costs-total-badge">Budget: —</span>
      </summary>
      <div class="costs-editor-body" id="costs-editor-body">
        <div class="acc-sub costs-admin-note" id="costs-admin-note" style="display:none;"></div>
        <div class="costs-rows-list" id="costs-rows-list"></div>
        <div class="acc-sub" id="costs-overrides-summary"></div>
        <div class="controls costs-actions-bar">
          <button class="small" id="costs-save-btn">Save Costs</button>
          <button class="secondary small" id="costs-reload-btn">Reload</button>
          <button class="danger small" id="costs-reset-all-btn">Reset All Overrides</button>
        </div>
        <div class="out" id="costs-status-out" style="display:none;"></div>
      </div>
    </details>`;
}

export function renderCostsScriptJs(): string {
  return `
      let costsLoadSeq = 0;
      let costsSaveBusy = false;
      let latestCostsSnapshot = null;
      let costsRowRefs = [];

      function costsEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function costsFmtUsd(val) {
        const n = typeof val === "number" && Number.isFinite(val) ? val : 0;
        return "$" + n.toFixed(2);
      }

      function costsCanMutate() {
        return typeof canMutateAdmin === "function" ? canMutateAdmin() : false;
      }

      function costsSetStatus(msg) {
        const out = document.getElementById("costs-status-out");
        if (!out) return;
        if (!msg) {
          out.textContent = "";
          out.style.display = "none";
          return;
        }
        out.textContent = msg;
        out.style.display = "block";
      }

      function costsSourceBadgeMeta(entry) {
        const src = entry && entry.costSource ? String(entry.costSource) : "inferred";
        const scope = entry && entry.matchedScope ? String(entry.matchedScope) : "none";
        if (src === "configured") {
          return {
            text: scope !== "none" ? "cfg:" + scope : "cfg",
            cls: "badge healthy",
          };
        }
        if (src === "shared_plan_group") {
          return { text: "shared", cls: "badge memory" };
        }
        if (src === "local_free") {
          return { text: "free", cls: "badge muted-badge" };
        }
        if (src === "api_payg") {
          return { text: "PAYG", cls: "badge family" };
        }
        return { text: "est", cls: "badge family" };
      }

      function costsFormatOverridesSummary(overrides) {
        if (!overrides || typeof overrides !== "object") {
          return "Active overrides: none (using inferred defaults)";
        }
        const parts = [];
        const addMap = (prefix, mapObj) => {
          if (!mapObj || typeof mapObj !== "object") return;
          const keys = Object.keys(mapObj);
          for (let i = 0; i < keys.length; i += 1) {
            const k = keys[i];
            const v = mapObj[k];
            if (typeof v === "number" && Number.isFinite(v)) {
              parts.push(prefix + ":" + k + "=" + costsFmtUsd(v));
            }
          }
        };
        addMap("account", overrides.byAccountId);
        addMap("planGroup", overrides.byPlanGroup);
        addMap("provider", overrides.byProvider);
        if (parts.length === 0) {
          return "Active overrides: none (using inferred defaults)";
        }
        return "Active overrides: " + parts.join(" · ");
      }

      function syncAdminState() {
        const editable = costsCanMutate();
        const note = document.getElementById("costs-admin-note");
        const saveBtn = document.getElementById("costs-save-btn");
        const resetBtn = document.getElementById("costs-reset-all-btn");
        const reloadBtn = document.getElementById("costs-reload-btn");

        if (note) {
          if (!editable) {
            const mode = typeof poolAdminMode === "string" ? poolAdminMode : "cli_only";
            note.textContent =
              mode === "cli_only"
                ? "Read-only (cli_only): start gateway with --admin-token-file or edit via 'headrace costs set <target> <usd>'."
                : "Read-only: unlock X-Headrace-Admin-Token in Reservoir Pool controls above to edit subscription costs.";
            note.style.display = "block";
          } else {
            note.textContent = "";
            note.style.display = "none";
          }
        }

        if (saveBtn) {
          saveBtn.disabled = !editable || costsSaveBusy;
        }
        if (resetBtn) {
          resetBtn.disabled = !editable || costsSaveBusy;
        }
        if (reloadBtn) {
          reloadBtn.disabled = costsSaveBusy;
        }

        for (let i = 0; i < costsRowRefs.length; i += 1) {
          const ref = costsRowRefs[i];
          if (!ref) continue;
          if (ref.inputEl) {
            ref.inputEl.disabled = !editable || costsSaveBusy;
          }
          if (ref.clearBtnEl) {
            const hasOverride = ref.matchedScope !== "none" && Boolean(ref.overrideKey);
            ref.clearBtnEl.disabled = !editable || costsSaveBusy || !hasOverride;
          }
        }
      }

      function renderCostsSnapshot(snapshot) {
        latestCostsSnapshot = snapshot && typeof snapshot === "object" ? snapshot : null;
        const badge = document.getElementById("costs-total-badge");
        const rowsWrap = document.getElementById("costs-rows-list");
        const summaryEl = document.getElementById("costs-overrides-summary");

        const totalMonthly =
          latestCostsSnapshot &&
          typeof latestCostsSnapshot.totalMonthlyUsd === "number" &&
          Number.isFinite(latestCostsSnapshot.totalMonthlyUsd)
            ? latestCostsSnapshot.totalMonthlyUsd
            : 0;

        if (badge) {
          badge.className = "badge healthy";
          badge.textContent = "Budget: " + costsFmtUsd(totalMonthly) + "/mo";
        }

        const effective =
          latestCostsSnapshot && Array.isArray(latestCostsSnapshot.effective)
            ? latestCostsSnapshot.effective
            : [];

        costsRowRefs = [];
        if (rowsWrap && typeof rowsWrap.replaceChildren === "function") {
          rowsWrap.replaceChildren();
          if (effective.length === 0) {
            rowsWrap.append(
              costsEl(
                "div",
                "acc-sub",
                "No pool accounts configured yet. Sync local subscriptions or use 'headrace costs set' to add overrides.",
              ),
            );
          } else {
            for (let i = 0; i < effective.length; i += 1) {
              const entry = effective[i];
              if (!entry || typeof entry !== "object") continue;

              const row = costsEl("div", "costs-row");
              const meta = costsEl("div", "costs-row-meta");
              const titleText =
                String(entry.label || entry.accountId || "") +
                (entry.accountId && entry.label && entry.label !== entry.accountId
                  ? " (" + String(entry.accountId) + ")"
                  : "");
              meta.append(costsEl("div", "costs-row-title", titleText));

              const subParts = [String(entry.provider || "")];
              if (entry.planName) subParts.push(String(entry.planName));
              if (entry.planGroup) subParts.push("group:" + String(entry.planGroup));
              meta.append(costsEl("div", "acc-sub", subParts.join(" · ")));

              const controls = costsEl("div", "costs-row-controls");
              const badgeMeta = costsSourceBadgeMeta(entry);
              controls.append(costsEl("span", badgeMeta.cls, badgeMeta.text));

              const usdLabel = costsEl("span", "acc-sub", "$");
              const inputEl = costsEl("input", "costs-usd-input");
              inputEl.setAttribute("type", "number");
              inputEl.setAttribute("min", "0");
              inputEl.setAttribute("max", "10000");
              inputEl.setAttribute("step", "0.01");
              inputEl.setAttribute(
                "aria-label",
                "Monthly USD cost for " + String(entry.accountId || "account"),
              );
              const origUsd =
                typeof entry.monthlyUsd === "number" && Number.isFinite(entry.monthlyUsd)
                  ? entry.monthlyUsd
                  : 0;
              inputEl.value = String(origUsd);

              const clearBtnEl = costsEl("button", "secondary small", "Clear");
              const matchedScope = entry.matchedScope ? String(entry.matchedScope) : "none";
              const overrideKey = entry.overrideKey ? String(entry.overrideKey) : "";
              if (matchedScope !== "none" && overrideKey) {
                clearBtnEl.addEventListener("click", () => {
                  void clearSingleCostOverride(matchedScope, overrideKey);
                });
              }

              controls.append(usdLabel, inputEl, costsEl("span", "acc-sub", "/mo"), clearBtnEl);
              row.append(meta, controls);
              rowsWrap.append(row);

              costsRowRefs.push({
                accountId: String(entry.accountId || ""),
                matchedScope,
                overrideKey,
                originalMonthlyUsd: origUsd,
                inputEl,
                clearBtnEl,
              });
            }
          }
        }

        if (summaryEl) {
          summaryEl.textContent = costsFormatOverridesSummary(
            latestCostsSnapshot ? latestCostsSnapshot.overrides : null,
          );
        }

        syncAdminState();
      }

      async function loadCosts() {
        if (costsSaveBusy) return false;
        const reqSeq = (costsLoadSeq += 1);
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const res = await fetchJsonSafe("/api/costs");
        if (reqSeq !== costsLoadSeq) return false;
        if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

        if (res.status === 401) {
          if (typeof handleAuthExpired === "function") {
            handleAuthExpired("Gateway authentication required (HTTP 401).");
          }
          return false;
        }
        if (!res.ok) {
          costsSetStatus(res.error || "Failed to load subscription costs.");
          return false;
        }
        costsSetStatus("");
        renderCostsSnapshot(res.data);
        return true;
      }

      async function submitCostsMutation(payload, successPrefix) {
        if (!costsCanMutate()) {
          syncAdminState();
          costsSetStatus("Admin authorization required to update subscription costs.");
          return false;
        }
        if (costsSaveBusy) return false;

        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const reqSeq = (costsLoadSeq += 1);
        costsSaveBusy = true;
        syncAdminState();
        try {
          const res = await fetchJsonSafe(
            "/api/costs",
            {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            },
            true,
          );
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;
          if (reqSeq !== costsLoadSeq) return false;

          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }
          if (!res.ok) {
            costsSetStatus(res.error || "Failed to update subscription costs.");
            return false;
          }
          renderCostsSnapshot(res.data);
          const total =
            res.data && typeof res.data.totalMonthlyUsd === "number"
              ? costsFmtUsd(res.data.totalMonthlyUsd)
              : "$0.00";
          costsSetStatus(successPrefix + " (budget " + total + "/mo).");
          if (typeof loadHistoryAnalytics === "function") {
            void loadHistoryAnalytics();
          }
          if (
            typeof globalThis !== "undefined" &&
            globalThis.__headraceForecastUi &&
            typeof globalThis.__headraceForecastUi.loadForecast === "function"
          ) {
            void globalThis.__headraceForecastUi.loadForecast();
          }
          return true;
        } finally {
          if (typeof sessionSeq !== "number" || reqSession === sessionSeq) {
            costsSaveBusy = false;
            syncAdminState();
          }
        }
      }

      async function saveAllCosts() {
        if (!costsCanMutate()) {
          syncAdminState();
          costsSetStatus("Admin authorization required to update subscription costs.");
          return false;
        }
        const byAccountId = {};
        let changedCount = 0;

        for (let i = 0; i < costsRowRefs.length; i += 1) {
          const ref = costsRowRefs[i];
          if (!ref || !ref.accountId || !ref.inputEl) continue;
          const rawStr = String(ref.inputEl.value === undefined ? "" : ref.inputEl.value).trim();
          if (rawStr === "") {
            costsSetStatus("Enter a valid USD cost (0..10000) for " + ref.accountId + ".");
            return false;
          }
          const num = Number(rawStr);
          if (!Number.isFinite(num) || num < 0 || num > 10000) {
            costsSetStatus("Cost for " + ref.accountId + " must be between $0 and $10,000.");
            return false;
          }
          const rounded = Math.round(num * 100) / 100;
          if (Math.abs(rounded - ref.originalMonthlyUsd) >= 0.005) {
            byAccountId[ref.accountId] = rounded;
            changedCount += 1;
          }
        }

        if (changedCount === 0) {
          costsSetStatus("No cost changes to save.");
          return true;
        }

        return submitCostsMutation(
          { mode: "merge", byAccountId },
          "Saved " + String(changedCount) + " cost override(s)",
        );
      }

      async function clearSingleCostOverride(scope, key) {
        if (!scope || !key) return false;
        const payload = { mode: "merge" };
        if (scope === "account") {
          payload.byAccountId = { [key]: null };
        } else if (scope === "planGroup") {
          payload.byPlanGroup = { [key]: null };
        } else if (scope === "provider") {
          payload.byProvider = { [key]: null };
        } else {
          return false;
        }
        return submitCostsMutation(payload, "Cleared " + scope + " override '" + key + "'");
      }

      async function resetAllCosts() {
        return submitCostsMutation({ mode: "reset" }, "Reset all subscription cost overrides");
      }

      function clearCostsView() {
        costsLoadSeq += 1;
        costsSaveBusy = false;
        latestCostsSnapshot = null;
        costsRowRefs = [];

        const badge = document.getElementById("costs-total-badge");
        if (badge) {
          badge.className = "badge family";
          badge.textContent = "Budget: locked";
        }
        const rowsWrap = document.getElementById("costs-rows-list");
        if (rowsWrap && typeof rowsWrap.replaceChildren === "function") {
          rowsWrap.replaceChildren();
        }
        const summaryEl = document.getElementById("costs-overrides-summary");
        if (summaryEl) summaryEl.textContent = "";
        const note = document.getElementById("costs-admin-note");
        if (note) {
          note.textContent = "";
          note.style.display = "none";
        }
        const saveBtn = document.getElementById("costs-save-btn");
        if (saveBtn) saveBtn.disabled = true;
        const resetBtn = document.getElementById("costs-reset-all-btn");
        if (resetBtn) resetBtn.disabled = true;
        costsSetStatus("");
      }

      function bindCostsUiEvents() {
        const saveBtn = document.getElementById("costs-save-btn");
        if (saveBtn && typeof saveBtn.addEventListener === "function") {
          saveBtn.addEventListener("click", () => {
            void saveAllCosts();
          });
        }
        const reloadBtn = document.getElementById("costs-reload-btn");
        if (reloadBtn && typeof reloadBtn.addEventListener === "function") {
          reloadBtn.addEventListener("click", () => {
            void loadCosts();
          });
        }
        const resetBtn = document.getElementById("costs-reset-all-btn");
        if (resetBtn && typeof resetBtn.addEventListener === "function") {
          resetBtn.addEventListener("click", () => {
            void resetAllCosts();
          });
        }
      }

      globalThis.__headraceCostsUi = {
        loadCosts,
        clearCostsView,
        syncAdminState,
        renderCostsSnapshot,
        saveAllCosts,
        resetAllCosts,
      };

      bindCostsUiEvents();
  `;
}
