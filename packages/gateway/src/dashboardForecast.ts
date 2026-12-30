/**
 * Safe HTML, responsive dark-mode CSS, and pure-DOM inline JS fragments for the
 * Cockpit Usage Card Multi-Subscription Burn-Rate Forecast & Tier-Sizing panel.
 *
 * Uses strictly safe DOM creation APIs compatible with browsers and minimal node:vm harnesses.
 */

export function renderForecastStylesCss(): string {
  return `
    #usage-forecast-section {
      margin-top: 14px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
    }
    .forecast-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 10px;
    }
    .forecast-controls {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    #forecast-days-select {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 4px 8px;
      font-size: 12px;
      font-family: var(--mono);
    }
    .forecast-kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 10px;
      margin-bottom: 12px;
    }
    .forecast-kpi {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      min-width: 0;
    }
    .forecast-kpi-label {
      font-size: 11px;
      color: var(--muted);
    }
    .forecast-kpi-val {
      font-size: 20px;
      font-weight: 700;
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .forecast-kpi-val.good { color: var(--green); }
    .forecast-kpi-val.warn { color: var(--amber); }
    .forecast-kpi-val.bad { color: var(--red); }
    .forecast-kpi-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .forecast-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 12px;
    }
    .forecast-panel {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 10px 12px;
      min-width: 0;
      overflow: hidden;
    }
    .forecast-panel-title {
      font-size: 11px;
      font-family: var(--mono);
      color: var(--muted);
      text-transform: uppercase;
      margin-bottom: 8px;
    }
    .forecast-table-scroll {
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
      max-width: 100%;
    }
    .forecast-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      font-family: var(--mono);
      min-width: 460px;
    }
    .forecast-table th,
    .forecast-table td {
      padding: 5px 6px;
      border-bottom: 1px solid rgba(38, 49, 71, 0.7);
      text-align: left;
      white-space: nowrap;
    }
    .forecast-table th {
      color: var(--muted);
      font-size: 11px;
      font-weight: 600;
    }
    .forecast-table th.num,
    .forecast-table td.num {
      text-align: right;
    }
    .forecast-list {
      display: grid;
      gap: 6px;
    }
    .forecast-item {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 7px 10px;
      font-size: 12px;
      display: grid;
      gap: 4px;
      overflow-wrap: anywhere;
    }
    .forecast-item-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .forecast-item-title {
      font-family: var(--mono);
      font-weight: 600;
      color: var(--text);
      overflow-wrap: anywhere;
    }
    .forecast-cmd {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--accent);
      overflow-wrap: anywhere;
    }
    @media (max-width: 720px) {
      .forecast-kpis {
        grid-template-columns: 1fr;
      }
      .forecast-grid {
        grid-template-columns: 1fr;
      }
      .forecast-table {
        min-width: 340px;
      }
    }
  `;
}

export function renderForecastSectionHtml(): string {
  return `
      <div id="usage-forecast-section">
        <div class="forecast-head">
          <div class="acc-sub" style="text-transform:uppercase;">Multi-Subscription Burn-Rate Forecast &amp; Tier-Sizing</div>
          <div class="forecast-controls">
            <label for="forecast-days-select" class="acc-sub">Horizon</label>
            <select id="forecast-days-select" aria-label="Forecast Horizon">
              <option value="7">7d</option>
              <option value="30" selected>30d</option>
              <option value="90">90d</option>
            </select>
          </div>
        </div>
        <div id="forecast-summary-wrap"></div>
      </div>`;
}

export function renderForecastScriptJs(): string {
  return `
      (function () {
        let forecastReqSeq = 0;
        let activeForecastAbort = null;

        function fcEl(tag, className, text) {
          const node = document.createElement(tag);
          if (className) node.className = className;
          if (text !== undefined) node.textContent = text;
          return node;
        }

        function fcNormalizeDays(raw) {
          const n = Number(raw);
          if (Number.isInteger(n) && n >= 7 && n <= 90) return n;
          return 30;
        }

        function fcGetSelectedDays() {
          const sel = document.getElementById("forecast-days-select");
          if (sel && sel.value !== undefined && sel.value !== "") {
            return fcNormalizeDays(sel.value);
          }
          return 30;
        }

        function fcFmtUsd(n) {
          const v = Number(n || 0);
          if (!Number.isFinite(v)) return "$0.00";
          return v < 0 ? "-$" + Math.abs(v).toFixed(2) : "$" + v.toFixed(2);
        }

        function fcFmtSignedUsd(n) {
          const v = Number(n || 0);
          if (!Number.isFinite(v)) return "$0.00";
          if (v > 0) return "+$" + v.toFixed(2);
          if (v < 0) return "-$" + Math.abs(v).toFixed(2);
          return "$0.00";
        }

        function fcBuildUrl(days) {
          if (typeof URLSearchParams === "function") {
            const qs = new URLSearchParams();
            qs.set("days", String(days));
            return "/api/forecast?" + qs.toString();
          }
          return "/api/forecast?days=" + encodeURIComponent(String(days));
        }

        function abortActiveForecastFetch() {
          if (activeForecastAbort) {
            try {
              activeForecastAbort.abort();
            } catch {}
            activeForecastAbort = null;
          }
        }

        function clearForecastView() {
          forecastReqSeq += 1;
          abortActiveForecastFetch();
          const wrap = document.getElementById("forecast-summary-wrap");
          if (wrap && typeof wrap.replaceChildren === "function") {
            wrap.replaceChildren();
          }
        }

        function fcStatusBadgeClass(status) {
          if (status === "right_sized" || status === "local_free") return "badge healthy";
          if (status === "over_saturated") return "badge critical";
          if (status === "under_utilized" || status === "idle") return "badge throttled";
          return "badge family";
        }

        function fcSeverityBadgeClass(sev) {
          if (sev === "critical") return "badge critical";
          if (sev === "warn") return "badge throttled";
          return "badge healthy";
        }

        function renderForecast(report, fallbackDays) {
          const wrap = document.getElementById("forecast-summary-wrap");
          if (!wrap) return;
          if (typeof wrap.replaceChildren === "function") {
            wrap.replaceChildren();
          }

          if (!report || typeof report !== "object") {
            wrap.append(fcEl("div", "acc-sub", "No burn-rate forecast telemetry available yet."));
            return;
          }

          const days = fcNormalizeDays(report.days !== undefined ? report.days : fallbackDays);
          const totals = report.totals && typeof report.totals === "object" ? report.totals : {};
          const units = Array.isArray(report.billingUnits) ? report.billingUnits : [];
          const recs = Array.isArray(report.recommendations) ? report.recommendations : [];

          const projMonthly = Number(totals.projectedMonthlyApiValueUsd || 0);
          const projHorizon = Number(totals.projectedHorizonApiValueUsd || 0);
          const monthlyCost = Number(totals.monthlySubscriptionCostUsd || 0);
          const paidCount = Number(totals.paidSubscriptionCount || 0);
          const netMonthly = Number(totals.netMonthlyValueUsd || 0);
          const roi30 =
            typeof totals.blendedRoiMultiple30d === "number" && Number.isFinite(totals.blendedRoiMultiple30d)
              ? totals.blendedRoiMultiple30d
              : null;
          const roi7 =
            typeof totals.blendedRoiMultiple7d === "number" && Number.isFinite(totals.blendedRoiMultiple7d)
              ? totals.blendedRoiMultiple7d
              : null;
          const wasteUsd = Number(totals.projectedRolloverWasteUsd || 0);
          const avgRem =
            typeof totals.avgRemainingPercent === "number" && Number.isFinite(totals.avgRemainingPercent)
              ? totals.avgRemainingPercent
              : null;

          const roiClass =
            roi30 === null ? "" : roi30 >= 1.25 ? "good" : roi30 >= 0.75 ? "warn" : "bad";
          const wasteClass = wasteUsd >= 30 ? "bad" : wasteUsd >= 10 ? "warn" : wasteUsd === 0 ? "good" : "";
          const projClass = projMonthly > monthlyCost && projMonthly > 0 ? "good" : "";

          const kpis = fcEl("div", "forecast-kpis");
          const kpiCards = [
            [
              "30d Proj. API Value",
              fcFmtUsd(projMonthly),
              projClass,
              String(days) + "d horizon: " + fcFmtUsd(projHorizon),
            ],
            [
              "Monthly Sub Cost",
              fcFmtUsd(monthlyCost),
              "",
              String(paidCount) + " paid · net " + fcFmtSignedUsd(netMonthly) + "/mo",
            ],
            [
              "Blended ROI",
              roi30 !== null ? roi30.toFixed(2) + "x" : "n/a",
              roiClass,
              "7d ROI: " + (roi7 !== null ? roi7.toFixed(2) + "x" : "n/a"),
            ],
            [
              "Proj. Rollover Waste",
              fcFmtUsd(wasteUsd),
              wasteClass,
              "avg rem: " + (avgRem !== null ? avgRem.toFixed(1) + "%" : "n/a"),
            ],
          ];

          for (let i = 0; i < kpiCards.length; i += 1) {
            const box = fcEl("div", "forecast-kpi");
            box.append(
              fcEl("div", "forecast-kpi-label", kpiCards[i][0]),
              fcEl(
                "div",
                kpiCards[i][2] ? "forecast-kpi-val " + kpiCards[i][2] : "forecast-kpi-val",
                kpiCards[i][1],
              ),
              fcEl("div", "forecast-kpi-sub", kpiCards[i][3]),
            );
            kpis.append(box);
          }
          wrap.append(kpis);

          if (units.length === 0 && recs.length === 0) {
            wrap.append(
              fcEl(
                "div",
                "acc-sub",
                "No subscription billing units tracked in the " + String(days) + "d forecast horizon yet.",
              ),
            );
            return;
          }

          const grid = fcEl("div", "forecast-grid");

          // Left panel: Subscription Billing Unit Forecast table
          const tablePanel = fcEl("div", "forecast-panel");
          tablePanel.append(fcEl("div", "forecast-panel-title", "Subscription Burn & Tier Sizing"));

          if (units.length === 0) {
            tablePanel.append(fcEl("div", "acc-sub", "No billing units reported yet."));
          } else {
            const scroll = fcEl("div", "table-scroll forecast-table-scroll");
            const table = fcEl("table", "forecast-table");
            const thead = document.createElement("thead");
            const hr = document.createElement("tr");
            const headers = [
              ["Billing Unit", ""],
              ["Cost/mo", "num"],
              ["30d Proj", "num"],
              ["ROI", "num"],
              ["Trend", ""],
              ["Rem %", "num"],
              ["Waste", "num"],
              ["Tier", ""],
            ];
            for (let i = 0; i < headers.length; i += 1) {
              hr.append(fcEl("th", headers[i][1], headers[i][0]));
            }
            thead.append(hr);
            table.append(thead);

            const tbody = document.createElement("tbody");
            for (let i = 0; i < units.length; i += 1) {
              const u = units[i] || {};
              const tr = document.createElement("tr");
              const costLabel =
                u.costSource === "api_payg"
                  ? "PAYG"
                  : u.costSource === "local_free"
                    ? "$0 free"
                    : fcFmtUsd(u.monthlyCostUsd);
              const roiVal =
                typeof u.roiMultiple30d === "number" && Number.isFinite(u.roiMultiple30d)
                  ? u.roiMultiple30d
                  : typeof u.roiMultiple7d === "number" && Number.isFinite(u.roiMultiple7d)
                    ? u.roiMultiple7d
                    : null;
              const remLabel =
                typeof u.remainingPercent === "number" && Number.isFinite(u.remainingPercent)
                  ? u.remainingPercent.toFixed(0) + "%"
                  : "n/a";
              const statusTd = document.createElement("td");
              const tierStr = String(u.tierStatus || "insufficient_data");
              statusTd.append(fcEl("span", fcStatusBadgeClass(tierStr), tierStr));

              tr.append(
                fcEl("td", "", String(u.label || u.billingUnitKey || "unit")),
                fcEl("td", "num", costLabel),
                fcEl("td", "num", fcFmtUsd(u.projectedMonthlyApiValueUsd)),
                fcEl("td", "num", roiVal !== null ? roiVal.toFixed(2) + "x" : "n/a"),
                fcEl("td", "", String(u.burnTrend || "idle")),
                fcEl("td", "num", remLabel),
                fcEl("td", "num", fcFmtUsd(u.projectedRolloverWasteUsd)),
                statusTd,
              );
              tbody.append(tr);
            }
            table.append(tbody);
            scroll.append(table);
            tablePanel.append(scroll);
          }
          grid.append(tablePanel);

          // Right panel: Tier-Sizing Advisories
          const advPanel = fcEl("div", "forecast-panel");
          advPanel.append(fcEl("div", "forecast-panel-title", "Tier-Sizing Advisories"));
          const list = fcEl("div", "forecast-list");

          if (recs.length === 0) {
            list.append(fcEl("div", "acc-sub", "No tier-sizing advisories right now."));
          } else {
            for (let i = 0; i < recs.length && i < 8; i += 1) {
              const r = recs[i] || {};
              const item = fcEl("div", "forecast-item");
              const head = fcEl("div", "forecast-item-head");
              const sev = String(r.severity || "info");
              head.append(
                fcEl("span", fcSeverityBadgeClass(sev), sev.toUpperCase()),
                fcEl("span", "forecast-item-title", String(r.title || r.code || "advisory")),
              );
              item.append(head, fcEl("div", "", String(r.message || "")));
              if (r.commandHint) {
                item.append(fcEl("div", "forecast-cmd", "$ " + String(r.commandHint)));
              }
              list.append(item);
            }
          }
          advPanel.append(list);
          grid.append(advPanel);
          wrap.append(grid);
        }

        async function loadForecast(daysOpt) {
          const reqSeq = (forecastReqSeq += 1);
          const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
          const reqDays =
            daysOpt !== undefined && daysOpt !== null
              ? fcNormalizeDays(daysOpt)
              : fcGetSelectedDays();

          const sel = document.getElementById("forecast-days-select");
          if (sel && (reqDays === 7 || reqDays === 30 || reqDays === 90)) {
            sel.value = String(reqDays);
          }

          abortActiveForecastFetch();
          const controller = typeof AbortController === "function" ? new AbortController() : null;
          activeForecastAbort = controller;

          const url = fcBuildUrl(reqDays);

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

            if (reqSeq !== forecastReqSeq) return null;
            if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return null;

            if (res.status === 401) {
              if (typeof handleAuthExpired === "function") {
                handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
              }
              return null;
            }

            if (!res.ok) {
              const wrap = document.getElementById("forecast-summary-wrap");
              if (wrap && typeof wrap.replaceChildren === "function") {
                wrap.replaceChildren(
                  fcEl(
                    "div",
                    "acc-sub",
                    "Forecast telemetry unavailable: " +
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
            renderForecast(data, reqDays);
            return data;
          } finally {
            if (activeForecastAbort === controller) {
              activeForecastAbort = null;
            }
          }
        }

        const daysSelect = document.getElementById("forecast-days-select");
        if (daysSelect && typeof daysSelect.addEventListener === "function") {
          daysSelect.addEventListener("change", () => {
            void loadForecast(fcGetSelectedDays());
          });
        }

        if (typeof globalThis !== "undefined") {
          globalThis.__headraceForecastUi = {
            loadForecast,
            renderForecast,
            clearForecastView,
          };
        }
      })();`;
}
