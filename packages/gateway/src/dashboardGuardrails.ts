/**
 * Safe HTML, CSS, and pure-DOM inline JS fragments for the Cockpit Dashboard
 * Autonomous Quota & Spend Guardrails card (`#guardrails-card`).
 * Uses strictly safe DOM creation APIs compatible with browsers and minimal node:vm harnesses.
 */

export function renderGuardrailsStylesCss(): string {
  return `
    .gr-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }
    .gr-head-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .gr-admin-note {
      padding: 7px 10px;
      border-radius: 8px;
      background: rgba(251, 191, 36, 0.1);
      border: 1px solid rgba(251, 191, 36, 0.35);
      color: var(--amber);
      margin-bottom: 12px;
    }
    .gr-kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 10px;
      margin-bottom: 12px;
    }
    .gr-kpi-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      margin-top: 4px;
    }
    .gr-badge-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 10px;
    }
    .gr-editor {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      display: grid;
      gap: 10px;
    }
    .gr-editor-row {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
    }
    .gr-field {
      display: inline-flex;
      flex-direction: column;
      gap: 4px;
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
    }
    .gr-field-wide {
      flex: 1 1 240px;
      min-width: 200px;
    }
  `;
}

export function renderGuardrailsCardHtml(): string {
  return `<section class="card" id="guardrails-card">
      <div class="gr-head">
        <div class="gr-head-group">
          <h2 style="margin:0;">Autonomous Quota &amp; Spend Guardrails</h2>
          <span class="badge muted-badge" id="guardrails-status-badge">disabled</span>
        </div>
        <div class="gr-head-group">
          <select id="guardrails-traffic-class-select" aria-label="Guardrails traffic class">
            <option value="interactive" selected>interactive</option>
            <option value="background">background</option>
            <option value="swarm">swarm</option>
            <option value="arena">arena</option>
          </select>
          <button class="secondary small" id="guardrails-refresh-btn">Refresh</button>
          <button class="secondary small" id="guardrails-eval-btn">Evaluate</button>
        </div>
      </div>
      <div class="acc-sub gr-admin-note" id="guardrails-admin-note" style="display:none;"></div>
      <div class="gr-kpis" id="guardrails-kpi-grid">
        <div class="kpi">
          <div class="label">Daily UTC Spend</div>
          <div class="value" id="guardrails-daily-spend">$0.00</div>
          <div class="bar-track"><div class="bar-fill healthy" id="guardrails-daily-bar-fill" style="width:0%;"></div></div>
          <div class="gr-kpi-sub" id="guardrails-daily-sub">no daily cap configured</div>
        </div>
        <div class="kpi">
          <div class="label">Monthly UTC Spend</div>
          <div class="value" id="guardrails-monthly-spend">$0.00</div>
          <div class="bar-track"><div class="bar-fill healthy" id="guardrails-monthly-bar-fill" style="width:0%;"></div></div>
          <div class="gr-kpi-sub" id="guardrails-monthly-sub">no monthly cap configured</div>
        </div>
        <div class="kpi">
          <div class="label">Enforcement Action</div>
          <div class="value" id="guardrails-action-val">allow</div>
          <div class="gr-kpi-sub" id="guardrails-action-sub">0 active breaches</div>
        </div>
        <div class="kpi">
          <div class="label">Protected Pools</div>
          <div class="value" id="guardrails-protected-val">0</div>
          <div class="gr-kpi-sub" id="guardrails-protected-sub">interactive exempt from floors</div>
        </div>
      </div>
      <div class="gr-badge-row" id="guardrails-breaches-list"></div>
      <div class="gr-badge-row" id="guardrails-protected-list"></div>
      <div class="gr-editor" id="guardrails-editor">
        <div class="gr-editor-row">
          <label class="check"><input type="checkbox" id="guardrails-enabled-check" /> Enable Guardrails</label>
          <label class="gr-field">Breach Policy
            <select id="guardrails-policy-select" aria-label="On budget exceeded policy">
              <option value="warn" selected>warn</option>
              <option value="downgrade_local">downgrade_local</option>
              <option value="block_non_free">block_non_free</option>
            </select>
          </label>
          <label class="gr-field">Default Reserve Floor %
            <input type="number" id="guardrails-default-floor-input" min="0" max="95" step="1" placeholder="e.g. 20" aria-label="Default reserve floor percent" />
          </label>
          <label class="gr-field">Soft Daily USD
            <input type="number" id="guardrails-soft-daily-input" min="0" max="100000" step="0.5" placeholder="unset" aria-label="Soft daily USD cap" />
          </label>
          <label class="gr-field">Hard Daily USD
            <input type="number" id="guardrails-hard-daily-input" min="0" max="100000" step="0.5" placeholder="unset" aria-label="Hard daily USD cap" />
          </label>
          <label class="gr-field">Soft Monthly USD
            <input type="number" id="guardrails-soft-monthly-input" min="0" max="1000000" step="1" placeholder="unset" aria-label="Soft monthly USD cap" />
          </label>
          <label class="gr-field">Hard Monthly USD
            <input type="number" id="guardrails-hard-monthly-input" min="0" max="1000000" step="1" placeholder="unset" aria-label="Hard monthly USD cap" />
          </label>
        </div>
        <div class="gr-editor-row">
          <label class="gr-field gr-field-wide">Provider Reserve Floors (provider=pct, comma-separated)
            <input type="text" id="guardrails-provider-floors-input" placeholder="e.g. anthropic=25, openai=20" aria-label="Provider reserve floors" />
          </label>
          <label class="gr-field gr-field-wide">Pool Reserve Floors (accountId or provider:pool=pct)
            <input type="text" id="guardrails-pool-floors-input" placeholder="e.g. antigravity:3p=30, claude-1=20" aria-label="Pool reserve floors" />
          </label>
          <button class="small" id="guardrails-save-btn">Save Guardrails</button>
          <button class="danger small" id="guardrails-reset-btn">Reset Defaults</button>
        </div>
      </div>
      <div class="out" id="guardrails-status-out" style="display:none; margin-top:10px;"></div>
    </section>`;
}

export function renderGuardrailsScriptJs(): string {
  return `
      let guardrailsLoadSeq = 0;
      let guardrailsActionSeq = 0;
      let guardrailsSessionSeq = 0;
      let guardrailsActionBusy = false;
      let guardrailsPendingReload = false;
      let activeGuardrailsAbort = null;
      let latestGuardrailsData = null;

      function grEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function grCanMutate() {
        return typeof canMutateAdmin === "function" ? canMutateAdmin() : false;
      }

      function grSetStatus(msg) {
        const out = document.getElementById("guardrails-status-out");
        if (!out) return;
        if (!msg) {
          out.textContent = "";
          out.style.display = "none";
          return;
        }
        out.textContent = msg;
        out.style.display = "block";
      }

      function grFormatUsd(val) {
        const n = typeof val === "number" && Number.isFinite(val) ? val : 0;
        return "$" + n.toFixed(2);
      }

      function grReadTrafficClass() {
        const sel = document.getElementById("guardrails-traffic-class-select");
        const val = sel && typeof sel.value === "string" ? sel.value.trim() : "interactive";
        if (val === "background" || val === "swarm" || val === "arena") return val;
        return "interactive";
      }

      function grFormatFloorMap(mapObj) {
        if (!mapObj || typeof mapObj !== "object") return "";
        const keys = Object.keys(mapObj).sort();
        const parts = [];
        for (let i = 0; i < keys.length; i += 1) {
          const k = keys[i];
          const v = mapObj[k];
          if (typeof v === "number" && Number.isFinite(v)) {
            parts.push(k + "=" + String(v));
          }
        }
        return parts.join(", ");
      }

      function grParseFloorMapInput(rawText, label) {
        const trimmed = typeof rawText === "string" ? rawText.trim() : "";
        if (!trimmed) return { ok: true, value: undefined };
        const entries = trimmed.split(",");
        const result = {};
        for (let i = 0; i < entries.length; i += 1) {
          const item = entries[i].trim();
          if (!item) continue;
          const eqIdx = item.lastIndexOf("=");
          const sepIdx = eqIdx >= 0 ? eqIdx : item.lastIndexOf(":");
          if (sepIdx <= 0 || sepIdx >= item.length - 1) {
            return {
              ok: false,
              error: "Invalid " + label + " entry '" + item + "'. Expected key=pct.",
            };
          }
          const k = item.slice(0, sepIdx).trim();
          const kLower = k.toLowerCase();
          if (kLower === "__proto__" || kLower === "constructor" || kLower === "prototype") {
            return {
              ok: false,
              error: "Invalid " + label + " key '" + k + "'.",
            };
          }
          const numStr = item.slice(sepIdx + 1).trim();
          const num = Number(numStr);
          if (!k || !Number.isFinite(num) || num < 0 || num > 95) {
            return {
              ok: false,
              error: "Invalid " + label + " entry '" + item + "': floor must be 0..95.",
            };
          }
          Object.defineProperty(result, k, {
            value: num,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return { ok: true, value: Object.keys(result).length > 0 ? result : undefined };
      }

      function grParseOptionalNumberInput(elId, label, min, max) {
        const el = document.getElementById(elId);
        const raw = el && el.value !== undefined ? String(el.value).trim() : "";
        if (!raw) return { ok: true, value: undefined };
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
          return {
            ok: false,
            error: "Invalid " + label + " '" + raw + "': expected " + String(min) + ".." + String(max) + ".",
          };
        }
        return { ok: true, value: parsed };
      }

      function grReadEditorConfig() {
        const enabledEl = document.getElementById("guardrails-enabled-check");
        const policyEl = document.getElementById("guardrails-policy-select");
        const provEl = document.getElementById("guardrails-provider-floors-input");
        const poolEl = document.getElementById("guardrails-pool-floors-input");

        const enabled = Boolean(enabledEl && enabledEl.checked);
        const rawPolicy = policyEl && typeof policyEl.value === "string" ? policyEl.value.trim() : "warn";
        const onBudgetExceeded =
          rawPolicy === "downgrade_local" || rawPolicy === "block_non_free" ? rawPolicy : "warn";

        const defFloor = grParseOptionalNumberInput(
          "guardrails-default-floor-input",
          "default reserve floor",
          0,
          95,
        );
        if (!defFloor.ok) return defFloor;

        const softDaily = grParseOptionalNumberInput(
          "guardrails-soft-daily-input",
          "soft daily USD cap",
          0,
          100000,
        );
        if (!softDaily.ok) return softDaily;

        const hardDaily = grParseOptionalNumberInput(
          "guardrails-hard-daily-input",
          "hard daily USD cap",
          0,
          100000,
        );
        if (!hardDaily.ok) return hardDaily;

        const softMonthly = grParseOptionalNumberInput(
          "guardrails-soft-monthly-input",
          "soft monthly USD cap",
          0,
          1000000,
        );
        if (!softMonthly.ok) return softMonthly;

        const hardMonthly = grParseOptionalNumberInput(
          "guardrails-hard-monthly-input",
          "hard monthly USD cap",
          0,
          1000000,
        );
        if (!hardMonthly.ok) return hardMonthly;

        const provFloors = grParseFloorMapInput(
          provEl && typeof provEl.value === "string" ? provEl.value : "",
          "provider floor",
        );
        if (!provFloors.ok) return provFloors;

        const poolFloors = grParseFloorMapInput(
          poolEl && typeof poolEl.value === "string" ? poolEl.value : "",
          "pool floor",
        );
        if (!poolFloors.ok) return poolFloors;

        const payload = {
          enabled,
          onBudgetExceeded,
        };
        if (defFloor.value !== undefined) payload.defaultReserveFloorPct = defFloor.value;
        if (provFloors.value !== undefined) payload.providerReserveFloors = provFloors.value;
        if (poolFloors.value !== undefined) payload.poolReserveFloors = poolFloors.value;
        if (softDaily.value !== undefined) payload.softDailyUsd = softDaily.value;
        if (hardDaily.value !== undefined) payload.hardDailyUsd = hardDaily.value;
        if (softMonthly.value !== undefined) payload.softMonthlyUsd = softMonthly.value;
        if (hardMonthly.value !== undefined) payload.hardMonthlyUsd = hardMonthly.value;
        return { ok: true, payload };
      }

      function grSyncAdminState() {
        const editable = grCanMutate();
        const note = document.getElementById("guardrails-admin-note");
        const saveBtn = document.getElementById("guardrails-save-btn");
        const resetBtn = document.getElementById("guardrails-reset-btn");
        const refreshBtn = document.getElementById("guardrails-refresh-btn");
        const evalBtn = document.getElementById("guardrails-eval-btn");
        const tcSel = document.getElementById("guardrails-traffic-class-select");

        if (note) {
          if (!editable) {
            const mode = typeof poolAdminMode === "string" ? poolAdminMode : "cli_only";
            note.textContent =
              mode === "cli_only"
                ? "Read-only (cli_only): start gateway with --admin-token-file or run 'headrace guardrails set' / 'reset' in CLI."
                : "Read-only: unlock X-Headrace-Admin-Token in Reservoir Pool controls above to save or reset guardrails.";
            note.style.display = "block";
          } else {
            note.textContent = "";
            note.style.display = "none";
          }
        }

        if (saveBtn) saveBtn.disabled = !editable || guardrailsActionBusy;
        if (resetBtn) resetBtn.disabled = !editable || guardrailsActionBusy;
        if (refreshBtn) refreshBtn.disabled = guardrailsActionBusy;
        if (evalBtn) evalBtn.disabled = guardrailsActionBusy;
        if (tcSel) tcSel.disabled = guardrailsActionBusy;

        const editorIds = [
          "guardrails-enabled-check",
          "guardrails-policy-select",
          "guardrails-default-floor-input",
          "guardrails-soft-daily-input",
          "guardrails-hard-daily-input",
          "guardrails-soft-monthly-input",
          "guardrails-hard-monthly-input",
          "guardrails-provider-floors-input",
          "guardrails-pool-floors-input",
        ];
        for (let i = 0; i < editorIds.length; i += 1) {
          const ctrl = document.getElementById(editorIds[i]);
          if (ctrl) ctrl.disabled = guardrailsActionBusy;
        }
      }

      function grUpdateSpendBar(barId, spendUsd, softUsd, hardUsd) {
        const bar = document.getElementById(barId);
        if (!bar || !bar.style) return;
        const hasHard = typeof hardUsd === "number" && Number.isFinite(hardUsd) && hardUsd >= 0;
        const hasSoft = typeof softUsd === "number" && Number.isFinite(softUsd) && softUsd >= 0;
        const hasLimit = hasHard || hasSoft;
        const limit = hasHard ? hardUsd : hasSoft ? softUsd : 0;
        let pct = 0;
        if (hasLimit) {
          if (limit > 0) {
            pct = Math.min(100, Math.round((spendUsd / limit) * 100));
          } else if (spendUsd > 0) {
            pct = 100;
          }
        }
        bar.style.width = String(pct) + "%";
        if (hasHard && spendUsd >= hardUsd) {
          bar.className = "bar-fill exhausted";
        } else if (hasSoft && spendUsd >= softUsd) {
          bar.className = "bar-fill critical";
        } else {
          bar.className = "bar-fill healthy";
        }
      }

      function renderGuardrailsState(data, opts) {
        const syncInputs = !opts || opts.syncInputs !== false;
        latestGuardrailsData = data && typeof data === "object" ? data : null;
        const cfg = (latestGuardrailsData && latestGuardrailsData.config) || {
          enabled: false,
          onBudgetExceeded: "warn",
        };
        const spend = (latestGuardrailsData && latestGuardrailsData.currentSpend) || {
          dailyUsd: 0,
          monthlyUsd: 0,
        };
        const evalRes = (latestGuardrailsData && latestGuardrailsData.evaluation) || {
          enabled: Boolean(cfg.enabled),
          trafficClass: grReadTrafficClass(),
          policy: cfg.onBudgetExceeded || "warn",
          breaches: [],
          protectedPools: [],
          hardBudgetExceeded: false,
          action: "allow",
          recommendedActions: [],
        };

        const breaches = Array.isArray(evalRes.breaches) ? evalRes.breaches : [];
        const protectedPools = Array.isArray(evalRes.protectedPools) ? evalRes.protectedPools : [];

        const badge = document.getElementById("guardrails-status-badge");
        if (badge) {
          if (!cfg.enabled) {
            badge.className = "badge muted-badge";
            badge.textContent = "disabled";
          } else if (evalRes.hardBudgetExceeded) {
            badge.className = "badge throttled";
            badge.textContent = "hard breach · " + String(evalRes.policy || "warn");
          } else if (breaches.length > 0) {
            badge.className = "badge critical";
            badge.textContent = "soft breach (" + String(breaches.length) + ")";
          } else if (protectedPools.length > 0) {
            badge.className = "badge family";
            badge.textContent = "active · " + String(protectedPools.length) + " reserved";
          } else {
            badge.className = "badge healthy";
            badge.textContent = "active · ok";
          }
        }

        const dailyVal = document.getElementById("guardrails-daily-spend");
        const dailySub = document.getElementById("guardrails-daily-sub");
        if (dailyVal) dailyVal.textContent = grFormatUsd(spend.dailyUsd);
        if (dailySub) {
          const parts = [];
          if (typeof cfg.softDailyUsd === "number") parts.push("soft " + grFormatUsd(cfg.softDailyUsd));
          if (typeof cfg.hardDailyUsd === "number") parts.push("hard " + grFormatUsd(cfg.hardDailyUsd));
          dailySub.textContent = parts.length > 0 ? parts.join(" · ") : "no daily cap configured";
        }
        grUpdateSpendBar(
          "guardrails-daily-bar-fill",
          Number(spend.dailyUsd || 0),
          cfg.softDailyUsd,
          cfg.hardDailyUsd,
        );

        const monthlyVal = document.getElementById("guardrails-monthly-spend");
        const monthlySub = document.getElementById("guardrails-monthly-sub");
        if (monthlyVal) monthlyVal.textContent = grFormatUsd(spend.monthlyUsd);
        if (monthlySub) {
          const parts = [];
          if (typeof cfg.softMonthlyUsd === "number") {
            parts.push("soft " + grFormatUsd(cfg.softMonthlyUsd));
          }
          if (typeof cfg.hardMonthlyUsd === "number") {
            parts.push("hard " + grFormatUsd(cfg.hardMonthlyUsd));
          }
          monthlySub.textContent =
            parts.length > 0 ? parts.join(" · ") : "no monthly cap configured";
        }
        grUpdateSpendBar(
          "guardrails-monthly-bar-fill",
          Number(spend.monthlyUsd || 0),
          cfg.softMonthlyUsd,
          cfg.hardMonthlyUsd,
        );

        const actionVal = document.getElementById("guardrails-action-val");
        const actionSub = document.getElementById("guardrails-action-sub");
        if (actionVal) actionVal.textContent = String(evalRes.action || "allow");
        if (actionSub) {
          actionSub.textContent =
            String(breaches.length) +
            " breach(es) · policy=" +
            String(cfg.onBudgetExceeded || "warn");
        }

        const protVal = document.getElementById("guardrails-protected-val");
        const protSub = document.getElementById("guardrails-protected-sub");
        if (protVal) protVal.textContent = String(protectedPools.length);
        if (protSub) {
          protSub.textContent =
            evalRes.trafficClass === "interactive"
              ? "interactive exempt from reserve floors"
              : "traffic=" + String(evalRes.trafficClass || "interactive");
        }

        const breachesEl = document.getElementById("guardrails-breaches-list");
        if (breachesEl && typeof breachesEl.replaceChildren === "function") {
          breachesEl.replaceChildren();
          for (let i = 0; i < breaches.length; i += 1) {
            const b = breaches[i];
            if (!b || typeof b !== "object") continue;
            const cls = b.severity === "hard" ? "badge throttled" : "badge critical";
            breachesEl.append(grEl("span", cls, String(b.message || b.kind || "breach")));
          }
        }

        const protEl = document.getElementById("guardrails-protected-list");
        if (protEl && typeof protEl.replaceChildren === "function") {
          protEl.replaceChildren();
          for (let i = 0; i < protectedPools.length; i += 1) {
            const p = protectedPools[i];
            if (!p || typeof p !== "object") continue;
            const poolSuffix = p.poolId ? ":" + String(p.poolId) : "";
            const label =
              "reserved " +
              String(p.accountId || "") +
              poolSuffix +
              " (" +
              String(p.remainingPercent) +
              "% <= " +
              String(p.reserveFloorPct) +
              "% " +
              String(p.source || "default") +
              ")";
            protEl.append(grEl("span", "badge family", label));
          }
        }

        if (syncInputs) {
          const enabledEl = document.getElementById("guardrails-enabled-check");
          if (enabledEl) enabledEl.checked = Boolean(cfg.enabled);
          const policyEl = document.getElementById("guardrails-policy-select");
          if (policyEl) policyEl.value = String(cfg.onBudgetExceeded || "warn");
          const defEl = document.getElementById("guardrails-default-floor-input");
          if (defEl) {
            defEl.value =
              typeof cfg.defaultReserveFloorPct === "number"
                ? String(cfg.defaultReserveFloorPct)
                : "";
          }
          const sdEl = document.getElementById("guardrails-soft-daily-input");
          if (sdEl) sdEl.value = typeof cfg.softDailyUsd === "number" ? String(cfg.softDailyUsd) : "";
          const hdEl = document.getElementById("guardrails-hard-daily-input");
          if (hdEl) hdEl.value = typeof cfg.hardDailyUsd === "number" ? String(cfg.hardDailyUsd) : "";
          const smEl = document.getElementById("guardrails-soft-monthly-input");
          if (smEl) {
            smEl.value = typeof cfg.softMonthlyUsd === "number" ? String(cfg.softMonthlyUsd) : "";
          }
          const hmEl = document.getElementById("guardrails-hard-monthly-input");
          if (hmEl) {
            hmEl.value = typeof cfg.hardMonthlyUsd === "number" ? String(cfg.hardMonthlyUsd) : "";
          }
          const provEl = document.getElementById("guardrails-provider-floors-input");
          if (provEl) provEl.value = grFormatFloorMap(cfg.providerReserveFloors);
          const poolEl = document.getElementById("guardrails-pool-floors-input");
          if (poolEl) poolEl.value = grFormatFloorMap(cfg.poolReserveFloors);
        }

        grSyncAdminState();
      }

      async function loadGuardrails(opts) {
        if (guardrailsActionBusy) {
          guardrailsPendingReload = true;
          return false;
        }
        const preserveStatus = Boolean(opts && opts.preserveStatus);
        const syncInputs = !(opts && opts.syncInputs === false);
        const reqSeq = (guardrailsLoadSeq += 1);
        const reqGrSession = guardrailsSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        if (activeGuardrailsAbort) {
          try {
            activeGuardrailsAbort.abort();
          } catch {}
          activeGuardrailsAbort = null;
        }
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeGuardrailsAbort = controller;

        const tc = grReadTrafficClass();
        const res = await fetchJsonSafe(
          "/api/guardrails?trafficClass=" + encodeURIComponent(tc),
          controller ? { signal: controller.signal } : {},
          false,
        );
        if (activeGuardrailsAbort === controller) {
          activeGuardrailsAbort = null;
        }
        if (guardrailsActionBusy) return false;
        if (reqSeq !== guardrailsLoadSeq || reqGrSession !== guardrailsSessionSeq) return false;
        if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

        if (res.status === 401) {
          if (typeof handleAuthExpired === "function") {
            handleAuthExpired("Gateway authentication required (HTTP 401).");
          }
          return false;
        }
        if (!res.ok) {
          grSetStatus(res.error || "Failed to load guardrails configuration.");
          return false;
        }
        if (!preserveStatus) {
          grSetStatus("");
        }
        renderGuardrailsState(res.data, { syncInputs });
        return true;
      }

      async function evaluateGuardrailsUi() {
        if (guardrailsActionBusy) return false;
        const parsed = grReadEditorConfig();
        if (!parsed.ok) {
          grSetStatus(parsed.error);
          return false;
        }
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const reqGrSession = guardrailsSessionSeq;
        const reqActionSeq = (guardrailsActionSeq += 1);
        guardrailsLoadSeq += 1;
        guardrailsPendingReload = false;
        if (activeGuardrailsAbort) {
          try {
            activeGuardrailsAbort.abort();
          } catch {}
          activeGuardrailsAbort = null;
        }

        const tc = grReadTrafficClass();
        guardrailsActionBusy = true;
        grSyncAdminState();
        let evalRendered = false;
        try {
          const res = await fetchJsonSafe(
            "/api/guardrails/evaluate",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                trafficClass: tc,
                configOverride: parsed.payload,
              }),
            },
            false,
          );
          if (reqGrSession !== guardrailsSessionSeq || reqActionSeq !== guardrailsActionSeq) {
            return false;
          }
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

          if (res.status === 401) {
            guardrailsPendingReload = false;
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }
          if (!res.ok) {
            grSetStatus(res.error || "Failed to evaluate guardrails.");
            return false;
          }
          renderGuardrailsState(res.data, { syncInputs: false });
          evalRendered = true;
          const ev = res.data && res.data.evaluation ? res.data.evaluation : null;
          const recs = ev && Array.isArray(ev.recommendedActions) ? ev.recommendedActions : [];
          grSetStatus(
            "Simulated (" +
              tc +
              "): action=" +
              String((ev && ev.action) || "allow") +
              (recs.length > 0 ? " — " + recs.join(" ") : " — no breaches or floors triggered."),
          );
          return true;
        } finally {
          if (
            reqActionSeq === guardrailsActionSeq &&
            reqGrSession === guardrailsSessionSeq &&
            (typeof sessionSeq !== "number" || reqSession === sessionSeq)
          ) {
            guardrailsActionBusy = false;
            grSyncAdminState();
            if (guardrailsPendingReload) {
              guardrailsPendingReload = false;
              if (!evalRendered) {
                void loadGuardrails({ preserveStatus: false, syncInputs: false });
              }
            }
          }
        }
      }

      async function saveGuardrails() {
        if (!grCanMutate()) {
          grSyncAdminState();
          grSetStatus("Admin authorization required to update guardrails.");
          return false;
        }
        if (guardrailsActionBusy) return false;

        const parsed = grReadEditorConfig();
        if (!parsed.ok) {
          grSetStatus(parsed.error);
          return false;
        }

        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const reqGrSession = guardrailsSessionSeq;
        const reqActionSeq = (guardrailsActionSeq += 1);
        guardrailsLoadSeq += 1;
        guardrailsPendingReload = false;
        if (activeGuardrailsAbort) {
          try {
            activeGuardrailsAbort.abort();
          } catch {}
          activeGuardrailsAbort = null;
        }

        const tc = grReadTrafficClass();
        const body = Object.assign({ mode: "replace" }, parsed.payload);
        guardrailsActionBusy = true;
        grSyncAdminState();
        try {
          const res = await fetchJsonSafe(
            "/api/guardrails?trafficClass=" + encodeURIComponent(tc),
            {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
            true,
          );
          if (reqGrSession !== guardrailsSessionSeq || reqActionSeq !== guardrailsActionSeq) {
            return false;
          }
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

          if (res.status === 401) {
            guardrailsPendingReload = false;
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }
          if (!res.ok) {
            grSetStatus(res.error || "Failed to save guardrails configuration.");
            return false;
          }
          renderGuardrailsState(res.data, { syncInputs: true });
          grSetStatus(
            "Saved guardrails (" +
              (res.data && res.data.config && res.data.config.enabled ? "enabled" : "disabled") +
              ", policy=" +
              String((res.data && res.data.config && res.data.config.onBudgetExceeded) || "warn") +
              ").",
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
            reqActionSeq === guardrailsActionSeq &&
            reqGrSession === guardrailsSessionSeq &&
            (typeof sessionSeq !== "number" || reqSession === sessionSeq)
          ) {
            guardrailsActionBusy = false;
            grSyncAdminState();
            if (guardrailsPendingReload) {
              guardrailsPendingReload = false;
              void loadGuardrails({ preserveStatus: true });
            }
          }
        }
      }

      async function resetGuardrails() {
        if (!grCanMutate()) {
          grSyncAdminState();
          grSetStatus("Admin authorization required to reset guardrails.");
          return false;
        }
        if (guardrailsActionBusy) return false;

        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const reqGrSession = guardrailsSessionSeq;
        const reqActionSeq = (guardrailsActionSeq += 1);
        guardrailsLoadSeq += 1;
        guardrailsPendingReload = false;
        if (activeGuardrailsAbort) {
          try {
            activeGuardrailsAbort.abort();
          } catch {}
          activeGuardrailsAbort = null;
        }

        const tc = grReadTrafficClass();
        guardrailsActionBusy = true;
        grSyncAdminState();
        try {
          const res = await fetchJsonSafe(
            "/api/guardrails?trafficClass=" + encodeURIComponent(tc),
            {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ mode: "reset" }),
            },
            true,
          );
          if (reqGrSession !== guardrailsSessionSeq || reqActionSeq !== guardrailsActionSeq) {
            return false;
          }
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

          if (res.status === 401) {
            guardrailsPendingReload = false;
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }
          if (!res.ok) {
            grSetStatus(res.error || "Failed to reset guardrails configuration.");
            return false;
          }
          renderGuardrailsState(res.data, { syncInputs: true });
          grSetStatus("Reset guardrails to defaults (disabled, policy=warn).");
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
            reqActionSeq === guardrailsActionSeq &&
            reqGrSession === guardrailsSessionSeq &&
            (typeof sessionSeq !== "number" || reqSession === sessionSeq)
          ) {
            guardrailsActionBusy = false;
            grSyncAdminState();
            if (guardrailsPendingReload) {
              guardrailsPendingReload = false;
              void loadGuardrails({ preserveStatus: true });
            }
          }
        }
      }

      function clearGuardrailsView() {
        guardrailsLoadSeq += 1;
        guardrailsActionSeq += 1;
        guardrailsSessionSeq += 1;
        guardrailsActionBusy = false;
        guardrailsPendingReload = false;
        latestGuardrailsData = null;
        if (activeGuardrailsAbort) {
          try {
            activeGuardrailsAbort.abort();
          } catch {}
          activeGuardrailsAbort = null;
        }

        const badge = document.getElementById("guardrails-status-badge");
        if (badge) {
          badge.className = "badge muted-badge";
          badge.textContent = "locked";
        }

        const dailyVal = document.getElementById("guardrails-daily-spend");
        if (dailyVal) dailyVal.textContent = "—";
        const monthlyVal = document.getElementById("guardrails-monthly-spend");
        if (monthlyVal) monthlyVal.textContent = "—";
        const actionVal = document.getElementById("guardrails-action-val");
        if (actionVal) actionVal.textContent = "—";
        const protVal = document.getElementById("guardrails-protected-val");
        if (protVal) protVal.textContent = "—";

        const subIds = [
          "guardrails-daily-sub",
          "guardrails-monthly-sub",
          "guardrails-action-sub",
          "guardrails-protected-sub",
        ];
        for (let i = 0; i < subIds.length; i += 1) {
          const el = document.getElementById(subIds[i]);
          if (el) el.textContent = "locked";
        }

        for (const barId of ["guardrails-daily-bar-fill", "guardrails-monthly-bar-fill"]) {
          const bar = document.getElementById(barId);
          if (bar) {
            bar.className = "bar-fill healthy";
            if (bar.style) bar.style.width = "0%";
          }
        }

        for (const listId of ["guardrails-breaches-list", "guardrails-protected-list"]) {
          const list = document.getElementById(listId);
          if (list && typeof list.replaceChildren === "function") {
            list.replaceChildren();
          }
        }

        const enabledEl = document.getElementById("guardrails-enabled-check");
        if (enabledEl) {
          enabledEl.checked = false;
          enabledEl.disabled = false;
        }
        const policyEl = document.getElementById("guardrails-policy-select");
        if (policyEl) {
          policyEl.value = "warn";
          policyEl.disabled = false;
        }
        for (const inputId of [
          "guardrails-default-floor-input",
          "guardrails-soft-daily-input",
          "guardrails-hard-daily-input",
          "guardrails-soft-monthly-input",
          "guardrails-hard-monthly-input",
          "guardrails-provider-floors-input",
          "guardrails-pool-floors-input",
        ]) {
          const el = document.getElementById(inputId);
          if (el) {
            el.value = "";
            el.disabled = false;
          }
        }

        const note = document.getElementById("guardrails-admin-note");
        if (note) {
          note.textContent = "";
          note.style.display = "none";
        }

        const saveBtn = document.getElementById("guardrails-save-btn");
        if (saveBtn) saveBtn.disabled = true;
        const resetBtn = document.getElementById("guardrails-reset-btn");
        if (resetBtn) resetBtn.disabled = true;
        const refreshBtn = document.getElementById("guardrails-refresh-btn");
        if (refreshBtn) refreshBtn.disabled = false;
        const evalBtn = document.getElementById("guardrails-eval-btn");
        if (evalBtn) evalBtn.disabled = false;
        const tcSel = document.getElementById("guardrails-traffic-class-select");
        if (tcSel) tcSel.disabled = false;

        grSetStatus("");
      }

      function bindGuardrailsUiEvents() {
        const refreshBtn = document.getElementById("guardrails-refresh-btn");
        if (refreshBtn && typeof refreshBtn.addEventListener === "function") {
          refreshBtn.addEventListener("click", () => {
            void loadGuardrails();
          });
        }
        const evalBtn = document.getElementById("guardrails-eval-btn");
        if (evalBtn && typeof evalBtn.addEventListener === "function") {
          evalBtn.addEventListener("click", () => {
            void evaluateGuardrailsUi();
          });
        }
        const saveBtn = document.getElementById("guardrails-save-btn");
        if (saveBtn && typeof saveBtn.addEventListener === "function") {
          saveBtn.addEventListener("click", () => {
            void saveGuardrails();
          });
        }
        const resetBtn = document.getElementById("guardrails-reset-btn");
        if (resetBtn && typeof resetBtn.addEventListener === "function") {
          resetBtn.addEventListener("click", () => {
            void resetGuardrails();
          });
        }
        const tcSel = document.getElementById("guardrails-traffic-class-select");
        if (tcSel && typeof tcSel.addEventListener === "function") {
          tcSel.addEventListener("change", () => {
            void loadGuardrails();
          });
        }
      }

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceGuardrailsUi = {
          loadGuardrails,
          syncAdminState: grSyncAdminState,
          clearGuardrailsView,
          saveGuardrails,
          resetGuardrails,
          evaluateGuardrailsUi,
          renderGuardrailsState,
        };
      }

      bindGuardrailsUiEvents();
  `;
}
