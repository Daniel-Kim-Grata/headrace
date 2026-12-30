/**
 * Safe HTML, responsive dark-mode CSS, and pure-DOM inline JS fragments for the
 * Cockpit Model Catalog & Live Pool Availability Explorer (`#catalog-explorer-section`).
 *
 * Uses strictly safe DOM creation APIs compatible with browsers and minimal node:vm harnesses.
 */

export function renderCatalogStylesCss(): string {
  return `
    .cat-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }
    .cat-head-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .cat-controls {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .cat-controls select {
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
    .cat-kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 10px;
      margin-bottom: 12px;
    }
    #catalog-kpis:empty {
      display: none;
    }
    .cat-kpi {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      min-width: 0;
    }
    .cat-kpi-label {
      font-size: 11px;
      color: var(--muted);
    }
    .cat-kpi-val {
      font-size: 19px;
      font-weight: 700;
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .cat-kpi-val.good { color: var(--green); }
    .cat-kpi-val.warn { color: var(--amber); }
    .cat-kpi-val.bad { color: var(--red); }
    .cat-kpi-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .cat-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      font-family: var(--mono);
      min-width: 720px;
    }
    .cat-table th,
    .cat-table td {
      text-align: left;
      padding: 8px 8px;
      border-bottom: 1px solid rgba(38, 49, 71, 0.7);
      vertical-align: top;
    }
    .cat-table th {
      color: var(--muted);
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .cat-table th.num,
    .cat-table td.num {
      text-align: right;
    }
    .cat-model-main {
      font-weight: 700;
      color: var(--text);
      overflow-wrap: anywhere;
    }
    .cat-sub {
      font-size: 11px;
      color: var(--muted);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .cat-pill-row {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      align-items: center;
    }
    .cat-avail-list {
      display: grid;
      gap: 4px;
    }
    .cat-avail-row {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      align-items: center;
      font-size: 11px;
    }
    @media (max-width: 720px) {
      .cat-controls {
        width: 100%;
        flex-direction: column;
        align-items: stretch;
      }
      #catalog-task-class-select,
      #catalog-provider-select,
      #catalog-refresh-btn {
        width: 100%;
        flex: 0 0 auto;
      }
      .cat-kpis {
        grid-template-columns: 1fr;
      }
      .cat-table {
        min-width: 560px;
      }
    }
  `;
}

export function renderCatalogSectionHtml(): string {
  return `<section class="card" id="catalog-explorer-section">
      <div class="cat-head">
        <div class="cat-head-group">
          <h2 style="margin:0;">Model Catalog &amp; Live Pool Availability Explorer</h2>
          <span class="badge muted-badge" id="catalog-count-badge">0 models</span>
        </div>
        <div class="cat-controls" id="catalog-controls">
          <select id="catalog-task-class-select" aria-label="Catalog Task Class">
            <option value="">All Task Classes</option>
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
          <select id="catalog-provider-select" aria-label="Catalog Provider">
            <option value="">All Providers</option>
            <option value="openai">openai</option>
            <option value="anthropic">anthropic</option>
            <option value="google">google</option>
            <option value="antigravity">antigravity</option>
            <option value="openrouter">openrouter</option>
            <option value="local">local</option>
            <option value="custom">custom</option>
          </select>
          <label class="check"><input type="checkbox" id="catalog-available-only" /> Available in pool only</label>
          <button class="secondary small" id="catalog-refresh-btn" type="button">Refresh</button>
        </div>
      </div>
      <div class="cat-kpis" id="catalog-kpis"></div>
      <div class="table-scroll" id="catalog-table-wrap"></div>
    </section>`;
}

export function renderCatalogScriptJs(): string {
  return `(function () {
      let catalogReqSeq = 0;
      let catalogSessionSeq = 0;
      let activeCatalogAbort = null;
      let latestCatalogMatrix = null;

      const VALID_TASK_CLASSES = new Set([
        "architecture_planning",
        "backend_implementation",
        "frontend_ui_design",
        "bug_triage_debugging",
        "adversarial_code_review",
        "browser_e2e_qa",
        "mobile_qa",
        "multimodal_creative_review",
        "copy_and_scriptwriting",
        "quant_math_modeling",
        "fast_indexing_grep",
      ]);

      const VALID_PROVIDERS = new Set([
        "openai",
        "anthropic",
        "google",
        "antigravity",
        "openrouter",
        "local",
        "custom",
      ]);

      function catEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function catIsUnsafeKey(raw) {
        return raw === "__proto__" || raw === "constructor" || raw === "prototype";
      }

      function catScrubText(raw) {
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
          .replace(/\\bBearer[ \\t]+\\S{4,}/gi, "Bearer [REDACTED]")
          .replace(/(?:AIza|AKIA|ASIA|eyJ)[A-Za-z0-9._-]{3,}/g, "[REDACTED]")
          .replace(/(?:hrgw_|github_pat_|glpat-|xox[baprs]-|ya29\\.|xai-|gsk_)[A-Za-z0-9._-]{3,}/gi, "[REDACTED]")
          .replace(/(?:^|[^A-Za-z0-9])((?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)[A-Za-z0-9._-]{3,})/gi, function (m, tok) {
            return m.slice(0, m.length - tok.length) + "[REDACTED]";
          })
          .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/g, "[redacted-email]")
          .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "[redacted-uuid]")
          .replace(/[0-9a-f]{32,}/gi, "[REDACTED]");
        return out.replace(/\\s+/g, " ").trim();
      }

      function catSetSelectIfSupported(selectEl, nextValue) {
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

      function catReadFilters(opts) {
        const tcSel = document.getElementById("catalog-task-class-select");
        const provSel = document.getElementById("catalog-provider-select");
        const availEl = document.getElementById("catalog-available-only");

        let rawTaskClass =
          opts && typeof opts.taskClass === "string"
            ? opts.taskClass.trim()
            : tcSel && typeof tcSel.value === "string"
              ? tcSel.value.trim()
              : "";
        if (!VALID_TASK_CLASSES.has(rawTaskClass) || catIsUnsafeKey(rawTaskClass)) {
          rawTaskClass = "";
        }

        let rawProvider =
          opts && typeof opts.provider === "string"
            ? opts.provider.trim()
            : provSel && typeof provSel.value === "string"
              ? provSel.value.trim()
              : "";
        if (!VALID_PROVIDERS.has(rawProvider) || catIsUnsafeKey(rawProvider)) {
          rawProvider = "";
        }

        const availableOnly =
          opts && typeof opts.availableOnly === "boolean"
            ? opts.availableOnly
            : Boolean(availEl && availEl.checked);

        if (opts && typeof opts.taskClass === "string" && tcSel) {
          catSetSelectIfSupported(tcSel, rawTaskClass);
        }
        if (opts && typeof opts.provider === "string" && provSel) {
          catSetSelectIfSupported(provSel, rawProvider);
        }
        if (opts && typeof opts.availableOnly === "boolean" && availEl) {
          availEl.checked = availableOnly;
        }

        return {
          taskClass: rawTaskClass,
          provider: rawProvider,
          availableOnly,
        };
      }

      function catBuildUrl(filters) {
        if (typeof URLSearchParams === "function") {
          const qs = new URLSearchParams();
          if (filters.taskClass) qs.set("taskClass", filters.taskClass);
          if (filters.provider) qs.set("provider", filters.provider);
          if (filters.availableOnly) qs.set("availableOnly", "true");
          const encoded = qs.toString();
          return encoded ? "/api/models/catalog?" + encoded : "/api/models/catalog";
        }
        const parts = [];
        if (filters.taskClass) {
          parts.push("taskClass=" + encodeURIComponent(filters.taskClass));
        }
        if (filters.provider) {
          parts.push("provider=" + encodeURIComponent(filters.provider));
        }
        if (filters.availableOnly) {
          parts.push("availableOnly=true");
        }
        return parts.length > 0 ? "/api/models/catalog?" + parts.join("&") : "/api/models/catalog";
      }

      function catFmtContextWindow(n) {
        const v = Number(n || 0);
        if (!Number.isFinite(v) || v <= 0) return "n/a";
        if (v >= 1000000) {
          const m = v / 1000000;
          return (Math.abs(m - Math.round(m)) < 0.05 ? String(Math.round(m)) : m.toFixed(1)) + "M ctx";
        }
        if (v >= 1000) {
          return String(Math.round(v / 1000)) + "k ctx";
        }
        return String(Math.round(v)) + " ctx";
      }

      function catFmtResetEta(hours) {
        if (typeof hours !== "number" || !Number.isFinite(hours) || hours < 0) return "";
        if (hours >= 48) return "resets " + (hours / 24).toFixed(1) + "d";
        if (hours >= 1) return "resets " + hours.toFixed(1) + "h";
        const mins = Math.max(1, Math.round(hours * 60));
        return "resets " + String(mins) + "m";
      }

      function catPaceBadgeSpec(paceStatus, available) {
        if (paceStatus === "surplus_expiring") {
          return { cls: "badge runway-surplus", label: "SURPLUS" };
        }
        if (paceStatus === "burning_fast") {
          return { cls: "badge critical", label: "BURN FAST" };
        }
        if (paceStatus === "exhausted") {
          return { cls: "badge throttled", label: "EXHAUSTED" };
        }
        if (paceStatus === "on_pace") {
          return { cls: available ? "badge healthy" : "badge muted-badge", label: "ON PACE" };
        }
        if (!available) {
          return { cls: "badge throttled", label: "UNAVAIL" };
        }
        return { cls: "badge muted-badge", label: "UNKNOWN" };
      }

      function abortActiveCatalogFetch() {
        if (activeCatalogAbort) {
          try {
            activeCatalogAbort.abort();
          } catch {}
          activeCatalogAbort = null;
        }
      }

      async function catFetchJson(url, init) {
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

      function triggerCatalogSimulate(activeTaskClass) {
        const routeClassEl = document.getElementById("route-class");
        if (
          activeTaskClass &&
          VALID_TASK_CLASSES.has(activeTaskClass) &&
          !catIsUnsafeKey(activeTaskClass) &&
          routeClassEl
        ) {
          catSetSelectIfSupported(routeClassEl, activeTaskClass);
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceSwarmHost &&
          typeof globalThis.__headraceSwarmHost.triggerRouteRefresh === "function"
        ) {
          globalThis.__headraceSwarmHost.triggerRouteRefresh();
        } else if (typeof runRoute === "function") {
          void runRoute();
        }
        const routeOut = document.getElementById("route-output");
        if (routeOut && typeof routeOut.scrollIntoView === "function") {
          routeOut.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }

      function renderCatalog(matrix) {
        const kpisEl = document.getElementById("catalog-kpis");
        const wrapEl = document.getElementById("catalog-table-wrap");
        const badgeEl = document.getElementById("catalog-count-badge");

        if (kpisEl && typeof kpisEl.replaceChildren === "function") {
          kpisEl.replaceChildren();
        }
        if (wrapEl && typeof wrapEl.replaceChildren === "function") {
          wrapEl.replaceChildren();
        }

        if (!matrix || typeof matrix !== "object") {
          latestCatalogMatrix = null;
          if (badgeEl) {
            badgeEl.className = "badge muted-badge";
            badgeEl.textContent = "0 models";
          }
          if (wrapEl) {
            wrapEl.append(catEl("div", "acc-sub", "No model catalog data available yet."));
          }
          return;
        }

        latestCatalogMatrix = matrix;
        const rawEntries = Array.isArray(matrix.entries) ? matrix.entries : [];
        const entries = [];
        for (let i = 0; i < rawEntries.length; i += 1) {
          const item = rawEntries[i];
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const mid = typeof item.modelId === "string" ? item.modelId.trim() : "";
          if (!mid || catIsUnsafeKey(mid)) continue;
          entries.push(item);
        }

        const filterObj = matrix.filter && typeof matrix.filter === "object" ? matrix.filter : {};
        const activeTaskClass =
          typeof filterObj.taskClass === "string" && VALID_TASK_CLASSES.has(filterObj.taskClass)
            ? filterObj.taskClass
            : "";

        const totalMatched = entries.length;
        let availableCount = 0;
        const surplusPools = new Set();
        const providerSet = new Set();

        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          if (entry.available === true) availableCount += 1;
          const provs = Array.isArray(entry.providers) ? entry.providers : [];
          for (let p = 0; p < provs.length; p += 1) {
            if (typeof provs[p] === "string" && VALID_PROVIDERS.has(provs[p])) {
              providerSet.add(provs[p]);
            }
          }
          const accs = Array.isArray(entry.accounts) ? entry.accounts : [];
          for (let a = 0; a < accs.length; a += 1) {
            const acc = accs[a];
            if (!acc || typeof acc !== "object") continue;
            const accId = typeof acc.accountId === "string" ? acc.accountId.trim() : "";
            if (!accId || catIsUnsafeKey(accId)) continue;
            if (acc.paceStatus === "surplus_expiring") {
              const poolKey =
                typeof acc.poolId === "string" && acc.poolId.trim() && !catIsUnsafeKey(acc.poolId.trim())
                  ? acc.poolId.trim()
                  : "";
              surplusPools.add(accId + "::" + poolKey);
            }
          }
        }

        const summaryAvailable = availableCount;
        const topEntry = entries.length > 0 ? entries[0] : null;
        const topModelLabel = topEntry ? catScrubText(String(topEntry.modelId || "")) || "none" : "none";
        const topRankVal =
          topEntry && typeof topEntry.rankScore === "number" && Number.isFinite(topEntry.rankScore)
            ? topEntry.rankScore.toFixed(3)
            : "n/a";
        const surplusCount = surplusPools.size;

        if (badgeEl) {
          badgeEl.className = summaryAvailable > 0 ? "badge healthy" : "badge muted-badge";
          badgeEl.textContent =
            String(summaryAvailable) + "/" + String(totalMatched) + " pool-ready";
        }

        if (kpisEl) {
          const cards = [
            [
              "Models Matched",
              String(totalMatched),
              "",
              String(providerSet.size) + " provider" + (providerSet.size === 1 ? "" : "s"),
            ],
            [
              "Pool-Available",
              String(summaryAvailable),
              summaryAvailable > 0 ? "good" : "warn",
              totalMatched > 0
                ? String(Math.round((summaryAvailable / totalMatched) * 100)) + "% of matched"
                : "no models matched",
            ],
            [
              "Top Ranked Model",
              topModelLabel,
              topEntry && topEntry.available ? "good" : "",
              topEntry
                ? "score " + topRankVal + (activeTaskClass ? " · " + activeTaskClass : " · 11-class avg")
                : "no ranked candidate",
            ],
            [
              "Expiring Surplus Pools",
              String(surplusCount),
              surplusCount > 0 ? "warn" : "good",
              surplusCount > 0 ? "drain expiring quota first" : "no expiring surplus",
            ],
          ];

          for (let i = 0; i < cards.length; i += 1) {
            const box = catEl("div", "cat-kpi");
            box.append(
              catEl("div", "cat-kpi-label", cards[i][0]),
              catEl("div", cards[i][2] ? "cat-kpi-val " + cards[i][2] : "cat-kpi-val", cards[i][1]),
              catEl("div", "cat-kpi-sub", cards[i][3]),
            );
            kpisEl.append(box);
          }
        }

        if (!wrapEl) return;
        if (entries.length === 0) {
          wrapEl.append(
            catEl(
              "div",
              "acc-sub",
              "No models match the active catalog filters. Clear filters or connect an account to the pool.",
            ),
          );
          return;
        }

        const table = catEl("table", "cat-table");
        const thead = document.createElement("thead");
        const headRow = document.createElement("tr");
        const cols = [
          ["Model & Family", ""],
          ["Providers", ""],
          ["Context & Capabilities", ""],
          ["Rank Score", "num"],
          ["Live Pool Availability", ""],
          ["Action", ""],
        ];
        for (let i = 0; i < cols.length; i += 1) {
          headRow.append(catEl("th", cols[i][1], cols[i][0]));
        }
        thead.append(headRow);
        table.append(thead);

        const tbody = document.createElement("tbody");

        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          const tr = document.createElement("tr");
          const modelId = catScrubText(String(entry.modelId || "")) || "unknown-model";
          const family = catScrubText(String(entry.family || "open_weights"));

          // 1. Model ID + Family badge
          const tdModel = document.createElement("td");
          const modelRow = catEl("div", "cat-pill-row");
          modelRow.append(catEl("span", "cat-model-main", modelId));
          modelRow.append(catEl("span", "badge family", family));
          tdModel.append(modelRow);
          const payg =
            typeof entry.paygBlendedCostPer1M === "number" && Number.isFinite(entry.paygBlendedCostPer1M)
              ? entry.paygBlendedCostPer1M
              : 0;
          if (payg > 0) {
            tdModel.append(catEl("div", "cat-sub", "$" + payg.toFixed(2) + "/1M PAYG eq."));
          } else {
            tdModel.append(catEl("div", "cat-sub", "local / $0 PAYG"));
          }
          tr.append(tdModel);

          // 2. Providers
          const tdProv = document.createElement("td");
          const provRow = catEl("div", "cat-pill-row");
          const providers = Array.isArray(entry.providers) ? entry.providers : [];
          for (let p = 0; p < providers.length; p += 1) {
            const provName = typeof providers[p] === "string" ? providers[p].trim() : "";
            if (!provName || catIsUnsafeKey(provName)) continue;
            provRow.append(catEl("span", "badge muted-badge", catScrubText(provName)));
          }
          if (provRow.children && provRow.children.length === 0) {
            provRow.append(catEl("span", "badge muted-badge", "custom"));
          }
          tdProv.append(provRow);
          tr.append(tdProv);

          // 3. Context Window & Capabilities pills
          const tdCap = document.createElement("td");
          const capRow = catEl("div", "cat-pill-row");
          capRow.append(catEl("span", "badge memory", catFmtContextWindow(entry.contextWindow)));
          const caps = Array.isArray(entry.capabilities) ? entry.capabilities : [];
          for (let c = 0; c < caps.length; c += 1) {
            const capName = typeof caps[c] === "string" ? caps[c].trim() : "";
            if (!capName || catIsUnsafeKey(capName)) continue;
            capRow.append(catEl("span", "badge muted-badge", catScrubText(capName)));
          }
          tdCap.append(capRow);
          tr.append(tdCap);

          // 4. Rank Score
          const tdScore = document.createElement("td");
          tdScore.className = "num";
          const rankNum =
            typeof entry.rankScore === "number" && Number.isFinite(entry.rankScore)
              ? entry.rankScore
              : 0;
          tdScore.append(catEl("div", "cat-model-main", rankNum.toFixed(3)));
          const scoreParts = [];
          if (
            activeTaskClass &&
            entry.scores &&
            typeof entry.scores === "object" &&
            !catIsUnsafeKey(activeTaskClass) &&
            Object.prototype.hasOwnProperty.call(entry.scores, activeTaskClass)
          ) {
            const tcScore = Number(entry.scores[activeTaskClass]);
            if (Number.isFinite(tcScore)) {
              scoreParts.push(activeTaskClass + ": " + tcScore.toFixed(2));
            }
          } else {
            scoreParts.push("11-class avg");
          }
          if (
            typeof entry.empiricalTrials === "number" &&
            Number.isFinite(entry.empiricalTrials) &&
            entry.empiricalTrials > 0
          ) {
            scoreParts.push(String(entry.empiricalTrials) + " trials");
          }
          tdScore.append(catEl("div", "cat-sub", scoreParts.join(" · ")));
          tr.append(tdScore);

          // 5. Live Pool Availability
          const tdAvail = document.createElement("td");
          const accs = Array.isArray(entry.accounts) ? entry.accounts : [];
          if (accs.length === 0) {
            tdAvail.append(catEl("span", "badge muted-badge", "Not in pool"));
          } else {
            const availList = catEl("div", "cat-avail-list");
            for (let a = 0; a < accs.length; a += 1) {
              const acc = accs[a];
              if (!acc || typeof acc !== "object") continue;
              const accId = typeof acc.accountId === "string" ? acc.accountId.trim() : "";
              if (!accId || catIsUnsafeKey(accId)) continue;
              const row = catEl("div", "cat-avail-row");
              const label = catScrubText(String(acc.accountLabel || accId)) || catScrubText(accId);
              const poolTag =
                typeof acc.poolId === "string" && acc.poolId.trim() && !catIsUnsafeKey(acc.poolId.trim())
                  ? " [" + catScrubText(acc.poolId.trim()) + "]"
                  : "";
              const remTxt =
                typeof acc.remainingPercent === "number" && Number.isFinite(acc.remainingPercent)
                  ? String(Math.round(acc.remainingPercent)) + "% left"
                  : acc.billingKind === "local_free"
                    ? "local"
                    : "n/a";
              const pace = catPaceBadgeSpec(acc.paceStatus, acc.available === true);
              const resetTxt = catFmtResetEta(acc.hoursUntilReset);
              row.append(
                catEl("span", "", label + poolTag + " · " + remTxt),
                catEl("span", pace.cls, pace.label),
              );
              if (resetTxt) {
                row.append(catEl("span", "cat-sub", resetTxt));
              }
              if (acc.available !== true && typeof acc.reason === "string" && acc.reason.trim()) {
                row.append(catEl("span", "cat-sub", "(" + catScrubText(acc.reason) + ")"));
              }
              availList.append(row);
            }
            tdAvail.append(availList);
          }
          tr.append(tdAvail);

          // 6. Read-only Simulate action
          const tdAct = document.createElement("td");
          const simBtn = catEl("button", "secondary small", "Simulate");
          simBtn.type = "button";
          simBtn.setAttribute("data-catalog-action", "simulate");
          simBtn.setAttribute("data-model-id", modelId);
          const taskClassForSim = activeTaskClass;
          simBtn.addEventListener("click", () => {
            const currentSelect = document.getElementById("catalog-task-class-select");
            const selectedTc = currentSelect
              ? typeof currentSelect.value === "string" && VALID_TASK_CLASSES.has(currentSelect.value)
                ? currentSelect.value
                : ""
              : taskClassForSim;
            triggerCatalogSimulate(selectedTc);
          });
          tdAct.append(simBtn);
          tr.append(tdAct);

          tbody.append(tr);
        }

        table.append(tbody);
        wrapEl.append(table);
      }

      async function loadCatalog(opts) {
        const reqSeq = (catalogReqSeq += 1);
        const reqCatSession = catalogSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const filters = catReadFilters(opts);

        abortActiveCatalogFetch();
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeCatalogAbort = controller;

        const url = catBuildUrl(filters);
        const fetchInit = controller ? { signal: controller.signal } : {};

        try {
          const res = await catFetchJson(url, fetchInit);
          if (reqSeq !== catalogReqSeq || reqCatSession !== catalogSessionSeq) return null;
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return null;

          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return null;
          }

          if (!res.ok || !res.data || typeof res.data !== "object") {
            latestCatalogMatrix = null;
            const kpisEl = document.getElementById("catalog-kpis");
            if (kpisEl && typeof kpisEl.replaceChildren === "function") {
              kpisEl.replaceChildren();
            }
            const badgeEl = document.getElementById("catalog-count-badge");
            if (badgeEl) {
              badgeEl.className = "badge muted-badge";
              badgeEl.textContent = "unavailable";
            }
            const wrapEl = document.getElementById("catalog-table-wrap");
            if (wrapEl && typeof wrapEl.replaceChildren === "function") {
              const errMsg = catScrubText(
                String(res.error || "HTTP " + String(res.status || 0)),
              );
              wrapEl.replaceChildren(
                catEl("div", "acc-sub", "Model catalog unavailable: " + (errMsg || "request failed")),
              );
            }
            return null;
          }

          renderCatalog(res.data);
          return res.data;
        } finally {
          if (activeCatalogAbort === controller) {
            activeCatalogAbort = null;
          }
        }
      }

      function clearCatalogView() {
        catalogReqSeq += 1;
        catalogSessionSeq += 1;
        abortActiveCatalogFetch();
        latestCatalogMatrix = null;

        const kpisEl = document.getElementById("catalog-kpis");
        if (kpisEl && typeof kpisEl.replaceChildren === "function") {
          kpisEl.replaceChildren();
        }
        const wrapEl = document.getElementById("catalog-table-wrap");
        if (wrapEl && typeof wrapEl.replaceChildren === "function") {
          wrapEl.replaceChildren();
        }
        const badgeEl = document.getElementById("catalog-count-badge");
        if (badgeEl) {
          badgeEl.className = "badge muted-badge";
          badgeEl.textContent = "locked";
        }
        const tcSel = document.getElementById("catalog-task-class-select");
        if (tcSel) tcSel.value = "";
        const provSel = document.getElementById("catalog-provider-select");
        if (provSel) provSel.value = "";
        const availEl = document.getElementById("catalog-available-only");
        if (availEl) availEl.checked = false;
      }

      const tcSelect = document.getElementById("catalog-task-class-select");
      if (tcSelect && typeof tcSelect.addEventListener === "function") {
        tcSelect.addEventListener("change", () => {
          void loadCatalog();
        });
      }
      const provSelect = document.getElementById("catalog-provider-select");
      if (provSelect && typeof provSelect.addEventListener === "function") {
        provSelect.addEventListener("change", () => {
          void loadCatalog();
        });
      }
      const availCheck = document.getElementById("catalog-available-only");
      if (availCheck && typeof availCheck.addEventListener === "function") {
        availCheck.addEventListener("change", () => {
          void loadCatalog();
        });
      }
      const refreshBtn = document.getElementById("catalog-refresh-btn");
      if (refreshBtn && typeof refreshBtn.addEventListener === "function") {
        refreshBtn.addEventListener("click", () => {
          void loadCatalog();
        });
      }

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceCatalogUi = {
          loadCatalog,
          renderCatalog,
          clearCatalogView,
        };
      }
    })();`;
}
