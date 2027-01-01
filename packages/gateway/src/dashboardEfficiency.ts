/**
 * Safe HTML, responsive dark-mode CSS, and pure-DOM inline JS fragments for the
 * Cockpit Usage Card Prompt-Cache Stickiness & Token Efficiency panel.
 *
 * Uses strictly safe DOM creation APIs compatible with browsers and minimal node:vm harnesses.
 */

export function renderEfficiencyStylesCss(): string {
  return `
    #usage-efficiency-section {
      margin-top: 14px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
    }
    .efficiency-kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 10px;
      margin-bottom: 12px;
    }
    .efficiency-kpi {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      min-width: 0;
    }
    .efficiency-kpi-label {
      font-size: 11px;
      color: var(--muted);
    }
    .efficiency-kpi-val {
      font-size: 20px;
      font-weight: 700;
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .efficiency-kpi-val.good { color: var(--green); }
    .efficiency-kpi-val.warn { color: var(--amber); }
    .efficiency-kpi-val.bad { color: var(--red); }
    .efficiency-kpi-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .efficiency-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 12px;
    }
    .efficiency-panel {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 10px 12px;
      min-width: 0;
      overflow: hidden;
    }
    .efficiency-panel-title {
      font-size: 11px;
      font-family: var(--mono);
      color: var(--muted);
      text-transform: uppercase;
      margin-bottom: 8px;
    }
    .efficiency-table-scroll {
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
      max-width: 100%;
    }
    .efficiency-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      font-family: var(--mono);
      min-width: 420px;
    }
    .efficiency-table th,
    .efficiency-table td {
      padding: 5px 6px;
      border-bottom: 1px solid rgba(38, 49, 71, 0.7);
      text-align: left;
      white-space: nowrap;
    }
    .efficiency-table th {
      color: var(--muted);
      font-size: 11px;
      font-weight: 600;
    }
    .efficiency-table th.num,
    .efficiency-table td.num {
      text-align: right;
    }
    .efficiency-list {
      display: grid;
      gap: 6px;
    }
    .efficiency-item {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 7px 10px;
      font-size: 12px;
      display: grid;
      gap: 4px;
      overflow-wrap: anywhere;
    }
    .efficiency-item-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .efficiency-item-title {
      font-family: var(--mono);
      font-weight: 600;
      color: var(--text);
      overflow-wrap: anywhere;
    }
    @media (max-width: 720px) {
      .efficiency-kpis {
        grid-template-columns: 1fr;
      }
      .efficiency-grid {
        grid-template-columns: 1fr;
      }
      .efficiency-table {
        min-width: 340px;
      }
    }
  `;
}

export function renderEfficiencySectionHtml(): string {
  return `
      <div id="usage-efficiency-section">
        <div class="acc-sub" style="margin-bottom:8px; text-transform:uppercase;">Prompt-Cache Stickiness &amp; Token Efficiency</div>
        <div id="efficiency-summary-wrap"></div>
      </div>`;
}

export function renderEfficiencyScriptJs(): string {
  return `
      (function () {
        let efficiencyReqSeq = 0;
        let activeEfficiencyAbort = null;

        function effEl(tag, className, text) {
          const node = document.createElement(tag);
          if (className) node.className = className;
          if (text !== undefined) node.textContent = text;
          return node;
        }

        function effFmtTokens(n) {
          if (typeof fmtTokens === "function") return fmtTokens(n);
          const v = Number(n || 0);
          if (!Number.isFinite(v) || v <= 0) return "0";
          if (v >= 1000000) return (v / 1000000).toFixed(2) + "M";
          if (v >= 1000) return (v / 1000).toFixed(1) + "k";
          return String(Math.round(v));
        }

        function effFmtSignedUsd(n) {
          const v = Number(n || 0);
          if (!Number.isFinite(v)) return "$0.00";
          return v < 0 ? "-$" + Math.abs(v).toFixed(2) : "$" + v.toFixed(2);
        }

        function effNormalizeHours(raw) {
          const n = Number(raw);
          if (Number.isInteger(n) && n >= 1 && n <= 720) return n;
          return 24;
        }

        function effBuildUrl(hours, forceRefresh) {
          const pairs = [["hours", String(hours)]];
          if (forceRefresh === true) {
            pairs.push(["refresh", "1"]);
          }
          if (typeof URLSearchParams === "function") {
            const qs = new URLSearchParams();
            for (let i = 0; i < pairs.length; i += 1) {
              qs.set(pairs[i][0], pairs[i][1]);
            }
            return "/api/efficiency?" + qs.toString();
          }
          const encoded = [];
          for (let i = 0; i < pairs.length; i += 1) {
            encoded.push(encodeURIComponent(pairs[i][0]) + "=" + encodeURIComponent(pairs[i][1]));
          }
          return "/api/efficiency?" + encoded.join("&");
        }

        function abortActiveEfficiencyFetch() {
          if (activeEfficiencyAbort) {
            try {
              activeEfficiencyAbort.abort();
            } catch {}
            activeEfficiencyAbort = null;
          }
        }

        function clearEfficiencyView() {
          efficiencyReqSeq += 1;
          abortActiveEfficiencyFetch();
          const wrap = document.getElementById("efficiency-summary-wrap");
          if (wrap && typeof wrap.replaceChildren === "function") {
            wrap.replaceChildren();
          }
        }

        function renderEfficiencyTable(headers, rows) {
          const scroll = effEl("div", "table-scroll efficiency-table-scroll");
          const table = effEl("table", "efficiency-table");
          const thead = document.createElement("thead");
          const hr = document.createElement("tr");
          for (let i = 0; i < headers.length; i += 1) {
            hr.append(effEl("th", headers[i][1], headers[i][0]));
          }
          thead.append(hr);
          table.append(thead);

          const tbody = document.createElement("tbody");
          for (let r = 0; r < rows.length; r += 1) {
            const tr = document.createElement("tr");
            const cells = rows[r];
            for (let c = 0; c < cells.length; c += 1) {
              tr.append(effEl("td", cells[c][1], cells[c][0]));
            }
            tbody.append(tr);
          }
          table.append(tbody);
          scroll.append(table);
          return scroll;
        }

        function renderEfficiency(report, fallbackHours) {
          const wrap = document.getElementById("efficiency-summary-wrap");
          if (!wrap) return;
          if (typeof wrap.replaceChildren === "function") {
            wrap.replaceChildren();
          }

          if (!report || typeof report !== "object") {
            wrap.append(effEl("div", "acc-sub", "No prompt-cache efficiency telemetry available yet."));
            return;
          }

          const hours = effNormalizeHours(report.hours !== undefined ? report.hours : fallbackHours);
          const totals = report.totals && typeof report.totals === "object" ? report.totals : {};
          const sticky =
            report.stickyRouting && typeof report.stickyRouting === "object"
              ? report.stickyRouting
              : {};
          const byTool = Array.isArray(report.byTool) ? report.byTool : [];
          const byModel = Array.isArray(report.byModel) ? report.byModel : [];
          const hotspots = Array.isArray(report.hotspots) ? report.hotspots : [];
          const advisories = Array.isArray(report.advisories) ? report.advisories : [];

          const cacheHitPct =
            typeof totals.cacheHitPct === "number" && Number.isFinite(totals.cacheHitPct)
              ? totals.cacheHitPct
              : null;
          const totalPromptTokens = Number(totals.totalPromptInputTokens || 0);
          const cacheReadTokens = Number(totals.cacheReadTokens || 0);
          const netSavings = Number(totals.netCacheSavingsUsd || 0);
          const grossSavings = Number(totals.grossCacheSavingsUsd || 0);
          const writeOverhead = Number(totals.cacheCreationOverheadUsd || 0);
          const uncachedWaste = Number(totals.estimatedUncachedWasteUsd || 0);
          const stickyHitPct =
            typeof sticky.hitRatePct === "number" && Number.isFinite(sticky.hitRatePct)
              ? sticky.hitRatePct
              : null;
          const stickyHits = Number(sticky.stickyHits || 0);
          const stickySwitches = Number(sticky.stickySwitches || 0);
          const evaluatedReqs = Number(sticky.evaluatedRequests || 0);

          const kpis = effEl("div", "efficiency-kpis");
          const hitClass =
            cacheHitPct === null
              ? ""
              : cacheHitPct >= 75
                ? "good"
                : cacheHitPct >= 50
                  ? "warn"
                  : "bad";
          const netClass = netSavings > 0 ? "good" : netSavings < 0 ? "bad" : "";
          const stickyClass =
            stickyHitPct === null
              ? ""
              : stickyHitPct >= 85
                ? "good"
                : stickyHitPct >= 60
                  ? "warn"
                  : "bad";

          const kpiCards = [
            [
              "Cache Hit %",
              cacheHitPct !== null ? cacheHitPct.toFixed(1) + "%" : "n/a",
              hitClass,
              effFmtTokens(cacheReadTokens) + " / " + effFmtTokens(totalPromptTokens) + " prompt",
            ],
            [
              "Net Cache Savings",
              effFmtSignedUsd(netSavings),
              netClass,
              "gross $" + grossSavings.toFixed(2) + " (" + String(hours) + "h)",
            ],
            [
              "Write Overhead",
              "$" + writeOverhead.toFixed(2),
              writeOverhead > grossSavings && writeOverhead > 0 ? "warn" : "",
              "waste $" + uncachedWaste.toFixed(2) + " vs 75%",
            ],
            [
              "Sticky Hit Rate",
              stickyHitPct !== null ? stickyHitPct.toFixed(1) + "%" : "n/a",
              stickyClass,
              evaluatedReqs > 0
                ? String(stickyHits) + " hits · " + String(stickySwitches) + " switches"
                : "no sticky turns yet",
            ],
          ];

          for (let i = 0; i < kpiCards.length; i += 1) {
            const box = effEl("div", "efficiency-kpi");
            box.append(
              effEl("div", "efficiency-kpi-label", kpiCards[i][0]),
              effEl(
                "div",
                kpiCards[i][2] ? "efficiency-kpi-val " + kpiCards[i][2] : "efficiency-kpi-val",
                kpiCards[i][1],
              ),
              effEl("div", "efficiency-kpi-sub", kpiCards[i][3]),
            );
            kpis.append(box);
          }
          wrap.append(kpis);

          if (totalPromptTokens <= 0 && evaluatedReqs <= 0 && hotspots.length === 0) {
            wrap.append(
              effEl(
                "div",
                "acc-sub",
                "No prompt-cache turns or sticky sessions recorded in the last " + String(hours) + "h yet.",
              ),
            );
            return;
          }

          const grid = effEl("div", "efficiency-grid");

          // Left panel: Per-Tool & Top Models breakdown
          const leftPanel = effEl("div", "efficiency-panel");
          leftPanel.append(effEl("div", "efficiency-panel-title", "Cache Breakdown by Tool & Model"));

          if (byTool.length === 0 && byModel.length === 0) {
            leftPanel.append(effEl("div", "acc-sub", "No prompt-cache turns recorded in this window."));
          } else {
            if (byTool.length > 0) {
              const toolRows = [];
              for (let i = 0; i < byTool.length; i += 1) {
                const row = byTool[i] || {};
                const pct =
                  typeof row.cacheHitPct === "number" && Number.isFinite(row.cacheHitPct)
                    ? row.cacheHitPct.toFixed(1) + "%"
                    : "n/a";
                toolRows.push([
                  [String(row.key || "other"), ""],
                  [String(row.turns || 0), "num"],
                  [pct, "num"],
                  [effFmtSignedUsd(row.netCacheSavingsUsd), "num"],
                  ["$" + Number(row.estimatedUncachedWasteUsd || 0).toFixed(2), "num"],
                ]);
              }
              leftPanel.append(
                renderEfficiencyTable(
                  [
                    ["Tool", ""],
                    ["Turns", "num"],
                    ["Hit %", "num"],
                    ["Net Saved", "num"],
                    ["Waste", "num"],
                  ],
                  toolRows,
                ),
              );
            }

            if (byModel.length > 0) {
              const subTitle = effEl("div", "efficiency-panel-title", "Top Models");
              subTitle.style.marginTop = "10px";
              leftPanel.append(subTitle);
              const modelRows = [];
              for (let i = 0; i < byModel.length && i < 8; i += 1) {
                const row = byModel[i] || {};
                const pct =
                  typeof row.cacheHitPct === "number" && Number.isFinite(row.cacheHitPct)
                    ? row.cacheHitPct.toFixed(1) + "%"
                    : "n/a";
                modelRows.push([
                  [String(row.key || "unknown"), ""],
                  [String(row.turns || 0), "num"],
                  [effFmtTokens(row.totalPromptInputTokens || 0), "num"],
                  [pct, "num"],
                  [effFmtSignedUsd(row.netCacheSavingsUsd), "num"],
                ]);
              }
              leftPanel.append(
                renderEfficiencyTable(
                  [
                    ["Model", ""],
                    ["Turns", "num"],
                    ["Prompt", "num"],
                    ["Hit %", "num"],
                    ["Net Saved", "num"],
                  ],
                  modelRows,
                ),
              );
            }
          }
          grid.append(leftPanel);

          // Right panel: Switch Hotspots & Advisories
          const rightPanel = effEl("div", "efficiency-panel");
          rightPanel.append(effEl("div", "efficiency-panel-title", "Hotspots & Advisories"));

          const list = effEl("div", "efficiency-list");
          if (hotspots.length === 0 && advisories.length === 0) {
            list.append(effEl("div", "acc-sub", "No cache switch hotspots or advisories in this window."));
          } else {
            for (let i = 0; i < hotspots.length && i < 8; i += 1) {
              const h = hotspots[i] || {};
              const item = effEl("div", "efficiency-item");
              const head = effEl("div", "efficiency-item-head");
              const hotspotBadgeText =
                h.kind === "cold_cache_repo" &&
                Number(h.switches || 0) === 0 &&
                typeof h.cacheHitPct === "number" &&
                Number.isFinite(h.cacheHitPct)
                  ? "cold_cache_repo · " + Number(h.cacheHitPct).toFixed(1) + "% hit"
                  : String(h.kind || "hotspot") + " · " + String(h.switches || 0) + " sw";
              head.append(
                effEl("span", "efficiency-item-title", String(h.label || "unknown")),
                effEl(
                  "span",
                  h.kind === "sticky_switch" ? "badge critical" : "badge throttled",
                  hotspotBadgeText,
                ),
              );
              item.append(head);
              if (h.detail) {
                item.append(effEl("div", "acc-sub", String(h.detail)));
              }
              list.append(item);
            }

            for (let i = 0; i < advisories.length && i < 6; i += 1) {
              const a = advisories[i] || {};
              const item = effEl("div", "efficiency-item");
              const head = effEl("div", "efficiency-item-head");
              head.append(
                effEl(
                  "span",
                  a.severity === "warn" ? "badge critical" : "badge healthy",
                  a.severity === "warn" ? "WARN" : "INFO",
                ),
                effEl("span", "acc-sub", String(a.code || "advisory")),
              );
              item.append(head, effEl("div", "", String(a.message || "")));
              list.append(item);
            }
          }
          rightPanel.append(list);
          grid.append(rightPanel);
          wrap.append(grid);
        }

        async function loadEfficiency(windowHours, forceRefresh) {
          const reqSeq = (efficiencyReqSeq += 1);
          const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
          const reqHours = effNormalizeHours(windowHours);

          abortActiveEfficiencyFetch();
          const controller = typeof AbortController === "function" ? new AbortController() : null;
          activeEfficiencyAbort = controller;

          const url = effBuildUrl(reqHours, forceRefresh === true);

          try {
            let res;
            if (typeof fetchJsonSafe === "function") {
              res = await fetchJsonSafe(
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
                const raw = await fetch(url, opts);
                const data = await raw.json().catch(() => null);
                if (!raw.ok) {
                  res = {
                    ok: false,
                    status: raw.status,
                    data,
                    error:
                      data && typeof data === "object" && typeof data.error === "string"
                        ? data.error
                        : "Request failed (HTTP " + raw.status + ")",
                  };
                } else {
                  res = { ok: true, status: raw.status, data, error: null };
                }
              } catch (err) {
                res = {
                  ok: false,
                  status: 0,
                  data: null,
                  error: err && err.message ? err.message : String(err),
                };
              }
            }

            if (reqSeq !== efficiencyReqSeq) return null;
            if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return null;

            if (res.status === 401) {
              if (typeof handleAuthExpired === "function") {
                handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
              }
              return null;
            }

            if (!res.ok) {
              const wrap = document.getElementById("efficiency-summary-wrap");
              if (wrap && typeof wrap.replaceChildren === "function") {
                wrap.replaceChildren(
                  effEl(
                    "div",
                    "acc-sub",
                    "Efficiency telemetry unavailable: " +
                      String(res.error || "HTTP " + String(res.status || 0)),
                  ),
                );
              }
              return null;
            }

            const data = res.data;
            if (!data || typeof data !== "object") {
              return null;
            }
            renderEfficiency(data, reqHours);
            return data;
          } finally {
            if (activeEfficiencyAbort === controller) {
              activeEfficiencyAbort = null;
            }
          }
        }

        if (typeof globalThis !== "undefined") {
          globalThis.__headraceEfficiencyUi = {
            loadEfficiency,
            renderEfficiency,
            clearEfficiencyView,
          };
        }
      })();`;
}
