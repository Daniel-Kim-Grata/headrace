import { renderCostsEditorHtml } from "./dashboardCosts.js";

/**
 * Safe HTML, CSS, and pure-DOM inline JS fragments for the Cockpit Dashboard
 * Telemetry History & Subscription ROI Analytics card.
 * Builds pure SVG sparklines and charts via defensive createElementNS/createElement
 * so it works in real browsers and minimal node:vm DOM environments.
 */

export function renderHistoryStylesCss(): string {
  return `
    .history-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }
    .history-head-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .history-kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(185px, 1fr));
      gap: 10px;
      margin-bottom: 14px;
    }
    .history-kpi-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      margin-top: 3px;
    }
    .history-spark-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
      gap: 10px;
      margin-bottom: 14px;
    }
    .history-spark-card {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      display: grid;
      gap: 6px;
    }
    .history-spark-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    .history-spark-title {
      font-weight: 600;
      font-size: 12px;
      color: var(--text);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .history-spark-svg {
      width: 100%;
      height: 56px;
      display: block;
    }
    .history-charts-row {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 12px;
      margin-bottom: 14px;
    }
    .history-chart-box {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      display: grid;
      gap: 6px;
    }
    .history-chart-svg {
      width: 100%;
      height: 110px;
      display: block;
    }
    .history-table-wrap {
      overflow-x: auto;
    }
    .history-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      font-family: var(--mono);
    }
    .history-table th,
    .history-table td {
      padding: 7px 8px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      white-space: nowrap;
    }
    .history-table th {
      color: var(--muted);
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .history-table td.num,
    .history-table th.num {
      text-align: right;
    }
  `;
}

export function renderHistoryCardHtml(): string {
  return `<section class="card" id="history-card">
      <div class="history-head">
        <div class="history-head-group">
          <h2 style="margin:0;">Telemetry History &amp; Subscription ROI</h2>
          <span class="badge family" id="history-sample-badge">0 samples</span>
        </div>
        <div class="history-head-group">
          <select id="history-days-select" aria-label="Telemetry history range">
            <option value="1">1d</option>
            <option value="3">3d</option>
            <option value="7" selected>7d</option>
            <option value="14">14d</option>
            <option value="30">30d</option>
          </select>
          <button class="secondary small" id="history-refresh-btn">Refresh History</button>
        </div>
      </div>
      <div class="history-kpis" id="history-kpi-grid">
        <div class="kpi">
          <div class="label">Subscription ROI</div>
          <div class="value" id="history-kpi-roi">—</div>
          <div class="history-kpi-sub" id="history-kpi-roi-sub">waiting for telemetry</div>
        </div>
        <div class="kpi">
          <div class="label">Net Value Saved</div>
          <div class="value" id="history-kpi-saved">—</div>
          <div class="history-kpi-sub" id="history-kpi-saved-sub">est. API value vs plan</div>
        </div>
        <div class="kpi">
          <div class="label">Avg Utilization</div>
          <div class="value" id="history-kpi-util">—</div>
          <div class="history-kpi-sub" id="history-kpi-util-sub">weekly quota drawn</div>
        </div>
        <div class="kpi">
          <div class="label">Reset Waste Est.</div>
          <div class="value" id="history-kpi-waste">—</div>
          <div class="history-kpi-sub" id="history-kpi-waste-sub">realized + projected</div>
        </div>
      </div>
      ${renderCostsEditorHtml()}
      <div class="history-spark-grid" id="history-sparklines"></div>
      <div class="history-charts-row">
        <div class="history-chart-box">
          <div class="history-spark-top">
            <span class="history-spark-title">24h Rolling Burn Timeline (USD)</span>
            <span class="acc-sub" id="history-burn-meta">—</span>
          </div>
          <div id="history-burn-chart"></div>
        </div>
        <div class="history-chart-box">
          <div class="history-spark-top">
            <span class="history-spark-title">Hourly Burn Profile (UTC)</span>
            <span class="acc-sub" id="history-peak-meta">—</span>
          </div>
          <div id="history-hourly-chart"></div>
        </div>
      </div>
      <div class="history-table-wrap" id="history-roi-table"></div>
      <div class="out" id="history-status-out" style="display:none; margin-top:10px;"></div>
    </section>`;
}

export function renderHistoryScriptJs(): string {
  return `
      let historyLoadSeq = 0;
      let activeHistoryAbort = null;
      let latestHistoryReport = null;

      function historyEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function svgEl(tag, attrs) {
        const node =
          typeof document.createElementNS === "function"
            ? document.createElementNS("http://www.w3.org/2000/svg", tag)
            : document.createElement(tag);
        if (attrs && typeof attrs === "object") {
          const keys = Object.keys(attrs);
          for (let i = 0; i < keys.length; i += 1) {
            const k = keys[i];
            const v = attrs[k];
            if (v === undefined || v === null) continue;
            const str = String(v);
            if (typeof node.setAttribute === "function") {
              node.setAttribute(k, str);
            } else if (k === "class") {
              node.className = str;
            } else {
              node[k] = str;
            }
          }
        }
        return node;
      }

      function historyHeaders(base) {
        if (typeof authHeaders === "function") {
          return authHeaders(base || {}, false);
        }
        return Object.assign({}, base || {});
      }

      function historyFmtUsd(val) {
        const n = typeof val === "number" && Number.isFinite(val) ? val : 0;
        return n < 0 ? "-$" + Math.abs(n).toFixed(2) : "$" + n.toFixed(2);
      }

      function historyFmtSignedUsd(val) {
        const n = typeof val === "number" && Number.isFinite(val) ? val : 0;
        if (n > 0) return "+$" + n.toFixed(2);
        if (n < 0) return "-$" + Math.abs(n).toFixed(2);
        return "$0.00";
      }

      function historySetStatus(msg) {
        const out = document.getElementById("history-status-out");
        if (!out) return;
        if (!msg) {
          out.textContent = "";
          out.style.display = "none";
          return;
        }
        out.textContent = msg;
        out.style.display = "block";
      }

      function historyPoolStrokeColor(latestPct) {
        if (latestPct === null || latestPct === undefined) return "#8b9bb4";
        if (latestPct <= 10) return "#f87171";
        if (latestPct <= 25) return "#fbbf24";
        return "#34d399";
      }

      function historyBadgeClassForPct(latestPct) {
        if (latestPct === null || latestPct === undefined) return "family";
        if (latestPct <= 10) return "throttled";
        if (latestPct <= 25) return "critical";
        return "healthy";
      }

      function buildQuotaSparklineSvg(poolSeries) {
        const W = 240;
        const H = 56;
        const padX = 4;
        const padY = 5;
        const innerW = W - padX * 2;
        const innerH = H - padY * 2;
        const pts = Array.isArray(poolSeries.points) ? poolSeries.points : [];
        const color = historyPoolStrokeColor(poolSeries.latestRemainingPercent);

        const svg = svgEl("svg", {
          class: "history-spark-svg",
          viewBox: "0 0 " + String(W) + " " + String(H),
          preserveAspectRatio: "none",
          role: "img",
          "aria-label": String(poolSeries.label || poolSeries.key || "Quota") + " sparkline",
        });

        // Subtle 50% and 20% horizontal reference lines
        const y50 = padY + innerH * 0.5;
        const y20 = padY + innerH * 0.8;
        svg.append(
          svgEl("line", {
            x1: padX,
            y1: y50.toFixed(1),
            x2: W - padX,
            y2: y50.toFixed(1),
            stroke: "#263147",
            "stroke-width": "1",
            "stroke-dasharray": "3 3",
          }),
          svgEl("line", {
            x1: padX,
            y1: y20.toFixed(1),
            x2: W - padX,
            y2: y20.toFixed(1),
            stroke: "rgba(251, 191, 36, 0.3)",
            "stroke-width": "1",
            "stroke-dasharray": "2 3",
          }),
        );

        const coords = [];
        for (let i = 0; i < pts.length; i += 1) {
          const item = pts[i];
          if (!item || item.remainingPercent === null || item.remainingPercent === undefined) {
            continue;
          }
          const pct = Math.max(0, Math.min(100, Number(item.remainingPercent)));
          if (!Number.isFinite(pct)) continue;
          const x =
            pts.length > 1 ? padX + (i / (pts.length - 1)) * innerW : padX + innerW * 0.5;
          const y = padY + ((100 - pct) / 100) * innerH;
          coords.push({ x, y });
        }

        if (coords.length >= 2) {
          const polyPts = coords.map((c) => c.x.toFixed(1) + "," + c.y.toFixed(1)).join(" ");
          const first = coords[0];
          const last = coords[coords.length - 1];
          const baseY = (padY + innerH).toFixed(1);
          const areaD =
            "M " +
            first.x.toFixed(1) +
            " " +
            baseY +
            " L " +
            coords.map((c) => c.x.toFixed(1) + " " + c.y.toFixed(1)).join(" L ") +
            " L " +
            last.x.toFixed(1) +
            " " +
            baseY +
            " Z";
          svg.append(
            svgEl("path", {
              d: areaD,
              fill: color,
              "fill-opacity": "0.14",
            }),
            svgEl("polyline", {
              points: polyPts,
              fill: "none",
              stroke: color,
              "stroke-width": "2",
              "stroke-linejoin": "round",
              "stroke-linecap": "round",
            }),
            svgEl("circle", {
              cx: last.x.toFixed(1),
              cy: last.y.toFixed(1),
              r: "3",
              fill: color,
            }),
          );
        } else if (coords.length === 1) {
          const only = coords[0];
          svg.append(
            svgEl("line", {
              x1: padX,
              y1: only.y.toFixed(1),
              x2: W - padX,
              y2: only.y.toFixed(1),
              stroke: color,
              "stroke-width": "2",
              "stroke-opacity": "0.65",
            }),
            svgEl("circle", {
              cx: only.x.toFixed(1),
              cy: only.y.toFixed(1),
              r: "3.5",
              fill: color,
            }),
          );
        }

        return svg;
      }

      function buildBurnTimelineSvg(timeline) {
        const W = 520;
        const H = 110;
        const padX = 8;
        const padY = 10;
        const innerW = W - padX * 2;
        const innerH = H - padY * 2;
        const items = Array.isArray(timeline) ? timeline : [];

        const svg = svgEl("svg", {
          class: "history-chart-svg",
          viewBox: "0 0 " + String(W) + " " + String(H),
          preserveAspectRatio: "none",
          role: "img",
          "aria-label": "24 hour rolling burn timeline",
        });

        let maxBurn = 0;
        for (let i = 0; i < items.length; i += 1) {
          const val = Number(items[i] && items[i].totalBurnUsd24h);
          if (Number.isFinite(val) && val > maxBurn) maxBurn = val;
        }
        const ceiling = maxBurn > 0 ? maxBurn * 1.1 : 1;

        svg.append(
          svgEl("line", {
            x1: padX,
            y1: (padY + innerH).toFixed(1),
            x2: W - padX,
            y2: (padY + innerH).toFixed(1),
            stroke: "#263147",
            "stroke-width": "1",
          }),
        );

        const coords = [];
        for (let i = 0; i < items.length; i += 1) {
          const val = Number(items[i] && items[i].totalBurnUsd24h);
          const safeVal = Number.isFinite(val) && val >= 0 ? val : 0;
          const x =
            items.length > 1 ? padX + (i / (items.length - 1)) * innerW : padX + innerW * 0.5;
          const y = padY + innerH - (safeVal / ceiling) * innerH;
          coords.push({ x, y });
        }

        if (coords.length >= 2) {
          const baseY = (padY + innerH).toFixed(1);
          const first = coords[0];
          const last = coords[coords.length - 1];
          const areaD =
            "M " +
            first.x.toFixed(1) +
            " " +
            baseY +
            " L " +
            coords.map((c) => c.x.toFixed(1) + " " + c.y.toFixed(1)).join(" L ") +
            " L " +
            last.x.toFixed(1) +
            " " +
            baseY +
            " Z";
          svg.append(
            svgEl("path", {
              d: areaD,
              fill: "#38bdf8",
              "fill-opacity": "0.18",
            }),
            svgEl("polyline", {
              points: coords.map((c) => c.x.toFixed(1) + "," + c.y.toFixed(1)).join(" "),
              fill: "none",
              stroke: "#38bdf8",
              "stroke-width": "2",
              "stroke-linejoin": "round",
              "stroke-linecap": "round",
            }),
            svgEl("circle", {
              cx: last.x.toFixed(1),
              cy: last.y.toFixed(1),
              r: "3",
              fill: "#38bdf8",
            }),
          );
        } else if (coords.length === 1) {
          const only = coords[0];
          svg.append(
            svgEl("circle", {
              cx: only.x.toFixed(1),
              cy: only.y.toFixed(1),
              r: "4",
              fill: "#38bdf8",
            }),
          );
        }

        return { svg, maxBurn };
      }

      function buildHourlyBurnSvg(hourlyProfile) {
        const W = 520;
        const H = 110;
        const padX = 8;
        const padTop = 8;
        const padBottom = 18;
        const innerW = W - padX * 2;
        const innerH = H - padTop - padBottom;
        const entries = Array.isArray(hourlyProfile) ? hourlyProfile : [];

        const svg = svgEl("svg", {
          class: "history-chart-svg",
          viewBox: "0 0 " + String(W) + " " + String(H),
          preserveAspectRatio: "none",
          role: "img",
          "aria-label": "24 hour UTC burn profile",
        });

        let maxVal = 0;
        for (let i = 0; i < entries.length; i += 1) {
          const v = Number(entries[i] && entries[i].avgBurnUsdPerHour);
          if (Number.isFinite(v) && v > maxVal) maxVal = v;
        }
        const ceiling = maxVal > 0 ? maxVal * 1.1 : 1;
        const count = Math.max(24, entries.length);
        const slotW = innerW / count;
        const barW = Math.max(4, slotW - 4);

        for (let i = 0; i < entries.length; i += 1) {
          const e = entries[i];
          if (!e) continue;
          const v = Number(e.avgBurnUsdPerHour);
          const safeV = Number.isFinite(v) && v >= 0 ? v : 0;
          const barH = Math.max(safeV > 0 ? 3 : 1, (safeV / ceiling) * innerH);
          const x = padX + i * slotW + (slotW - barW) * 0.5;
          const y = padTop + innerH - barH;
          svg.append(
            svgEl("rect", {
              x: x.toFixed(1),
              y: y.toFixed(1),
              width: barW.toFixed(1),
              height: barH.toFixed(1),
              rx: "2",
              fill: e.isPeak ? "#fbbf24" : safeV > 0 ? "#38bdf8" : "#263147",
            }),
          );
        }

        const tickHours = [0, 6, 12, 18, 23];
        for (let t = 0; t < tickHours.length; t += 1) {
          const h = tickHours[t];
          const x = padX + h * slotW + slotW * 0.5;
          const labelNode = svgEl("text", {
            x: x.toFixed(1),
            y: String(H - 4),
            fill: "#8b9bb4",
            "font-size": "9",
            "text-anchor": h === 0 ? "start" : h === 23 ? "end" : "middle",
          });
          labelNode.textContent = String(h).padStart(2, "0") + "Z";
          svg.append(labelNode);
        }

        return svg;
      }

      function renderHistoryReport(report) {
        latestHistoryReport = report || null;
        const sampleBadge = document.getElementById("history-sample-badge");
        const kpiRoi = document.getElementById("history-kpi-roi");
        const kpiRoiSub = document.getElementById("history-kpi-roi-sub");
        const kpiSaved = document.getElementById("history-kpi-saved");
        const kpiSavedSub = document.getElementById("history-kpi-saved-sub");
        const kpiUtil = document.getElementById("history-kpi-util");
        const kpiUtilSub = document.getElementById("history-kpi-util-sub");
        const kpiWaste = document.getElementById("history-kpi-waste");
        const kpiWasteSub = document.getElementById("history-kpi-waste-sub");
        const sparkWrap = document.getElementById("history-sparklines");
        const burnChartWrap = document.getElementById("history-burn-chart");
        const burnMeta = document.getElementById("history-burn-meta");
        const hourlyChartWrap = document.getElementById("history-hourly-chart");
        const peakMeta = document.getElementById("history-peak-meta");
        const tableWrap = document.getElementById("history-roi-table");

        const sampleCount = report && typeof report.sampleCount === "number" ? report.sampleCount : 0;
        const roi = (report && report.roi) || {};
        const resetWaste = (report && report.resetWaste) || {};
        const byAccount = report && Array.isArray(report.byAccount) ? report.byAccount : [];
        const series = (report && report.series) || {};
        const quotaByPool = Array.isArray(series.quotaByPool) ? series.quotaByPool : [];
        const burnTimeline = Array.isArray(series.burnTimeline) ? series.burnTimeline : [];
        const hourlyProfile =
          report && Array.isArray(report.hourlyBurnProfile) ? report.hourlyBurnProfile : [];
        const peakBurnHours =
          report && Array.isArray(report.peakBurnHours) ? report.peakBurnHours : [];

        if (sampleBadge) {
          sampleBadge.className = "badge " + (sampleCount > 0 ? "healthy" : "family");
          sampleBadge.textContent =
            String(sampleCount) +
            (sampleCount === 1 ? " sample" : " samples") +
            (report && typeof report.observedHours === "number" && sampleCount > 0
              ? " · " + String(report.observedHours) + "h"
              : "");
        }

        if (kpiRoi) {
          kpiRoi.textContent =
            typeof roi.roiMultiple === "number" && Number.isFinite(roi.roiMultiple)
              ? roi.roiMultiple.toFixed(2) + "x"
              : "—";
        }
        if (kpiRoiSub) {
          kpiRoiSub.textContent =
            sampleCount > 0
              ? historyFmtUsd(roi.estimatedApiValueUsd) +
                " value / " +
                historyFmtUsd(roi.proratedSubscriptionCostUsd) +
                " prorated"
              : "waiting for telemetry";
        }

        if (kpiSaved) {
          kpiSaved.textContent =
            sampleCount > 0 ? historyFmtSignedUsd(roi.netValueSavedUsd) : "—";
        }
        if (kpiSavedSub) {
          kpiSavedSub.textContent =
            sampleCount > 0
              ? "proj " +
                historyFmtUsd(roi.projectedMonthlyApiValueUsd) +
                "/mo vs " +
                historyFmtUsd(roi.monthlySubscriptionCostUsd) +
                "/mo"
              : "est. API value vs plan";
        }

        if (kpiUtil) {
          kpiUtil.textContent =
            typeof roi.avgWeeklyUtilizationPercent === "number" &&
            Number.isFinite(roi.avgWeeklyUtilizationPercent)
              ? roi.avgWeeklyUtilizationPercent.toFixed(1) + "%"
              : "—";
        }
        if (kpiUtilSub) {
          kpiUtilSub.textContent =
            sampleCount > 0
              ? String(byAccount.length) +
                " pool(s) · " +
                String(report.days || 7) +
                "d lookback"
              : "weekly quota drawn";
        }

        if (kpiWaste) {
          kpiWaste.textContent =
            sampleCount > 0 ? historyFmtUsd(resetWaste.totalEstimatedWasteUsd) : "—";
        }
        if (kpiWasteSub) {
          kpiWasteSub.textContent =
            sampleCount > 0
              ? String(resetWaste.detectedResets || 0) +
                " reset(s) · real " +
                historyFmtUsd(resetWaste.realizedWasteUsd) +
                " · proj " +
                historyFmtUsd(resetWaste.projectedWasteUsd)
              : "realized + projected";
        }

        if (sparkWrap && typeof sparkWrap.replaceChildren === "function") {
          sparkWrap.replaceChildren();
          if (quotaByPool.length === 0) {
            sparkWrap.append(
              historyEl(
                "div",
                "acc-sub",
                "No telemetry history snapshots in this window yet. Trigger Local Sync or wait for Auto-Sync.",
              ),
            );
          } else {
            for (let i = 0; i < quotaByPool.length; i += 1) {
              const poolSeries = quotaByPool[i];
              if (!poolSeries) continue;
              const card = historyEl("div", "history-spark-card");
              const top = historyEl("div", "history-spark-top");
              const title = historyEl(
                "span",
                "history-spark-title",
                String(poolSeries.label || poolSeries.key || ""),
              );
              const pctText =
                poolSeries.latestRemainingPercent !== null &&
                poolSeries.latestRemainingPercent !== undefined
                  ? String(Math.round(Number(poolSeries.latestRemainingPercent))) + "%"
                  : "n/a";
              const pctBadge = historyEl(
                "span",
                "badge " + historyBadgeClassForPct(poolSeries.latestRemainingPercent),
                pctText,
              );
              top.append(title, pctBadge);
              card.append(top);
              card.append(buildQuotaSparklineSvg(poolSeries));
              const ptCount = Array.isArray(poolSeries.points) ? poolSeries.points.length : 0;
              card.append(
                historyEl(
                  "div",
                  "acc-sub",
                  String(poolSeries.provider || "") +
                    (poolSeries.poolId ? " · pool:" + String(poolSeries.poolId) : "") +
                    " · " +
                    String(ptCount) +
                    " pts",
                ),
              );
              sparkWrap.append(card);
            }
          }
        }

        if (burnChartWrap && typeof burnChartWrap.replaceChildren === "function") {
          burnChartWrap.replaceChildren();
          const built = buildBurnTimelineSvg(burnTimeline);
          burnChartWrap.append(built.svg);
          if (burnMeta) {
            burnMeta.textContent =
              burnTimeline.length > 0
                ? "peak " + historyFmtUsd(built.maxBurn) + "/24h"
                : "no burn samples";
          }
        }

        if (hourlyChartWrap && typeof hourlyChartWrap.replaceChildren === "function") {
          hourlyChartWrap.replaceChildren();
          hourlyChartWrap.append(buildHourlyBurnSvg(hourlyProfile));
          if (peakMeta) {
            peakMeta.textContent =
              peakBurnHours.length > 0
                ? "peaks: " +
                  peakBurnHours.map((p) => String(p.labelUtc || "")).join(", ")
                : "no peak hours yet";
          }
        }

        if (tableWrap && typeof tableWrap.replaceChildren === "function") {
          tableWrap.replaceChildren();
          if (byAccount.length > 0) {
            const table = historyEl("table", "history-table");
            const thead = historyEl("thead");
            const headRow = historyEl("tr");
            const cols = [
              { label: "Account / Pool", cls: "" },
              { label: "Provider", cls: "" },
              { label: "Plan Cost", cls: "num" },
              { label: "API Value", cls: "num" },
              { label: "ROI", cls: "num" },
              { label: "Util", cls: "num" },
              { label: "Resets", cls: "num" },
              { label: "Waste Est.", cls: "num" },
            ];
            for (let c = 0; c < cols.length; c += 1) {
              headRow.append(historyEl("th", cols[c].cls, cols[c].label));
            }
            thead.append(headRow);
            table.append(thead);

            const tbody = historyEl("tbody");
            for (let i = 0; i < byAccount.length; i += 1) {
              const row = byAccount[i];
              if (!row) continue;
              const tr = historyEl("tr");
              const costLabel =
                row.costSource === "shared_plan_group"
                  ? "$0 (shared)"
                  : row.costSource === "local_free"
                    ? "$0 (free)"
                    : row.costSource === "api_payg"
                      ? "PAYG"
                      : historyFmtUsd(row.monthlySubscriptionCostUsd) + "/mo";
              const wasteTotal =
                Number(row.realizedResetWasteUsd || 0) + Number(row.projectedResetWasteUsd || 0);
              tr.append(
                historyEl("td", "", String(row.label || row.key || "")),
                historyEl("td", "", String(row.provider || "")),
                historyEl("td", "num", costLabel),
                historyEl("td", "num", historyFmtUsd(row.estimatedApiValueUsd)),
                historyEl(
                  "td",
                  "num",
                  typeof row.roiMultiple === "number" ? row.roiMultiple.toFixed(2) + "x" : "—",
                ),
                historyEl(
                  "td",
                  "num",
                  typeof row.weeklyUtilizationPercent === "number"
                    ? String(Math.round(row.weeklyUtilizationPercent)) + "%"
                    : "—",
                ),
                historyEl("td", "num", String(row.resetCount || 0)),
                historyEl("td", "num", historyFmtUsd(wasteTotal)),
              );
              tbody.append(tr);
            }
            table.append(tbody);
            tableWrap.append(table);
          }
        }
      }

      async function loadHistoryAnalytics() {
        const reqSeq = (historyLoadSeq += 1);
        if (activeHistoryAbort) {
          try {
            activeHistoryAbort.abort();
          } catch {}
          activeHistoryAbort = null;
        }
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeHistoryAbort = controller;

        const daysSel = document.getElementById("history-days-select");
        const days = daysSel && daysSel.value ? String(daysSel.value) : "7";
        const params = new URLSearchParams();
        params.set("days", days);
        params.set("maxSeriesPoints", "96");

        try {
          const res = await fetch("/api/history?" + params.toString(), {
            headers: historyHeaders({}),
            ...(controller ? { signal: controller.signal } : {}),
          });
          if (reqSeq !== historyLoadSeq) return false;
          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway authentication required (HTTP 401).");
            }
            return false;
          }
          if (!res.ok) {
            historySetStatus("Failed to load telemetry history (HTTP " + String(res.status) + ").");
            return false;
          }
          const data = await res.json();
          if (reqSeq !== historyLoadSeq) return false;
          historySetStatus("");
          renderHistoryReport(data);
          return true;
        } catch (err) {
          if (reqSeq !== historyLoadSeq) return false;
          if (err && err.name === "AbortError") return false;
          historySetStatus(
            "History fetch failed: " + String(err && err.message ? err.message : err),
          );
          return false;
        } finally {
          if (activeHistoryAbort === controller) {
            activeHistoryAbort = null;
          }
        }
      }

      function clearHistoryView() {
        historyLoadSeq += 1;
        if (activeHistoryAbort) {
          try {
            activeHistoryAbort.abort();
          } catch {}
          activeHistoryAbort = null;
        }
        latestHistoryReport = null;

        const badge = document.getElementById("history-sample-badge");
        if (badge) {
          badge.className = "badge family";
          badge.textContent = "locked";
        }
        const kpiIds = [
          "history-kpi-roi",
          "history-kpi-saved",
          "history-kpi-util",
          "history-kpi-waste",
        ];
        for (let i = 0; i < kpiIds.length; i += 1) {
          const el = document.getElementById(kpiIds[i]);
          if (el) el.textContent = "—";
        }
        const subIds = [
          "history-kpi-roi-sub",
          "history-kpi-saved-sub",
          "history-kpi-util-sub",
          "history-kpi-waste-sub",
          "history-burn-meta",
          "history-peak-meta",
        ];
        for (let i = 0; i < subIds.length; i += 1) {
          const el = document.getElementById(subIds[i]);
          if (el) el.textContent = "—";
        }
        const containerIds = [
          "history-sparklines",
          "history-burn-chart",
          "history-hourly-chart",
          "history-roi-table",
        ];
        for (let i = 0; i < containerIds.length; i += 1) {
          const el = document.getElementById(containerIds[i]);
          if (el && typeof el.replaceChildren === "function") {
            el.replaceChildren();
          }
        }
        historySetStatus("");
      }

      function bindHistoryUiEvents() {
        const refreshBtn = document.getElementById("history-refresh-btn");
        if (refreshBtn && typeof refreshBtn.addEventListener === "function") {
          refreshBtn.addEventListener("click", () => {
            void loadHistoryAnalytics();
          });
        }
        const daysSel = document.getElementById("history-days-select");
        if (daysSel && typeof daysSel.addEventListener === "function") {
          daysSel.addEventListener("change", () => {
            void loadHistoryAnalytics();
          });
        }
      }

      globalThis.__headraceHistoryUi = {
        loadHistoryAnalytics,
        clearHistoryView,
        renderHistoryReport,
        svgEl,
      };

      bindHistoryUiEvents();
  `;
}
