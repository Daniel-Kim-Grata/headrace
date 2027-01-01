/**
 * Safe HTML, CSS, and pure-DOM inline JS fragments for the Cockpit Usage Card
 * Per-Repo / Workspace Burn & Session Attribution section.
 * Uses strictly safe DOM creation APIs compatible with browsers and minimal node:vm harnesses.
 */

export function renderUsageReposStylesCss(): string {
  return `
    .usage-repos-list {
      display: grid;
      gap: 8px;
    }
    .usage-repo-row {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 10px 12px;
      display: grid;
      gap: 6px;
    }
    .usage-repo-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .usage-repo-name {
      font-family: var(--mono);
      font-weight: 700;
      font-size: 13px;
      color: var(--text);
    }
    .usage-repo-metrics {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      font-family: var(--mono);
      font-size: 12px;
      color: var(--muted);
    }
    .usage-repo-usd {
      color: var(--accent);
      font-weight: 700;
    }
    .usage-repo-bar-track {
      height: 7px;
      border-radius: 4px;
      background: #0e131d;
      overflow: hidden;
    }
    .usage-repo-bar-fill {
      height: 100%;
      border-radius: 4px;
      background: var(--accent);
      transition: width 0.25s;
    }
    .usage-repo-meta {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .usage-repo-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      align-items: center;
    }
  `;
}

export function renderUsageReposSectionHtml(): string {
  return `<div id="usage-repos-section" style="margin-top:14px;">
        <div class="acc-sub" style="margin-bottom:8px; text-transform:uppercase;">Spend &amp; Sessions by Repo / Workspace</div>
        <div id="usage-repos-wrap"></div>
      </div>`;
}

export function renderUsageReposScriptJs(): string {
  return `
      function usageReposEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function usageReposFmtTokens(n) {
        if (typeof fmtTokens === "function") return fmtTokens(n);
        const v = Number(n || 0);
        if (!Number.isFinite(v) || v <= 0) return "0";
        if (v >= 1000000) return (v / 1000000).toFixed(2) + "M";
        if (v >= 1000) return (v / 1000).toFixed(1) + "k";
        return String(Math.round(v));
      }

      function clearUsageReposView() {
        const wrap = document.getElementById("usage-repos-wrap");
        if (wrap) wrap.replaceChildren();
      }

      function renderUsageByRepo(byRepo, windowHours) {
        const wrap = document.getElementById("usage-repos-wrap");
        if (!wrap) return;
        wrap.replaceChildren();
        const rows = Array.isArray(byRepo) ? byRepo : [];
        const winHrs = Number(windowHours || 24);
        const winLabel = winHrs === 168 ? "7d" : String(Number.isFinite(winHrs) && winHrs > 0 ? winHrs : 24) + "h";

        if (rows.length === 0) {
          wrap.append(
            usageReposEl(
              "div",
              "acc-sub",
              "No repo or workspace spend recorded in the last " + winLabel + "."
            )
          );
          return;
        }

        let totalCost = 0;
        let totalTokensAll = 0;
        let maxCost = 0;
        let maxTokens = 0;
        for (let i = 0; i < rows.length; i += 1) {
          const r = rows[i] || {};
          const cost = Number.isFinite(Number(r.estimatedCostUsd)) ? Math.max(0, Number(r.estimatedCostUsd)) : 0;
          const toks = Number.isFinite(Number(r.totalTokens)) ? Math.max(0, Number(r.totalTokens)) : 0;
          totalCost += cost;
          totalTokensAll += toks;
          if (cost > maxCost) maxCost = cost;
          if (toks > maxTokens) maxTokens = toks;
        }

        const list = usageReposEl("div", "usage-repos-list");
        const visible = rows.slice(0, 12);
        for (let i = 0; i < visible.length; i += 1) {
          const row = visible[i] || {};
          const repoName = String(row.repo || "unknown");
          const cost = Number.isFinite(Number(row.estimatedCostUsd)) ? Math.max(0, Number(row.estimatedCostUsd)) : 0;
          const toks = Number.isFinite(Number(row.totalTokens)) ? Math.max(0, Number(row.totalTokens)) : 0;
          const turns = Number.isFinite(Number(row.turns)) ? Math.max(0, Math.floor(Number(row.turns))) : 0;
          const sessions = Number.isFinite(Number(row.sessions)) ? Math.max(0, Math.floor(Number(row.sessions))) : 0;
          const active = Number.isFinite(Number(row.activeSessions)) ? Math.max(0, Math.floor(Number(row.activeSessions))) : 0;
          const stalled = Number.isFinite(Number(row.stalledSessions)) ? Math.max(0, Math.floor(Number(row.stalledSessions))) : 0;

          const sharePct =
            totalCost > 0
              ? (cost / totalCost) * 100
              : totalTokensAll > 0
                ? (toks / totalTokensAll) * 100
                : 0;
          let barPct = 0;
          if (maxCost > 0 && cost > 0) {
            barPct = Math.max(4, Math.min(100, Math.round((cost / maxCost) * 100)));
          } else if (maxCost === 0 && maxTokens > 0 && toks > 0) {
            barPct = Math.max(4, Math.min(100, Math.round((toks / maxTokens) * 100)));
          } else if (toks > 0 || active > 0 || stalled > 0) {
            barPct = 4;
          }

          const card = usageReposEl("div", "usage-repo-row");

          const head = usageReposEl("div", "usage-repo-head");
          head.append(usageReposEl("span", "usage-repo-name", repoName));

          const metrics = usageReposEl("div", "usage-repo-metrics");
          metrics.append(
            usageReposEl("span", "usage-repo-usd", "$" + cost.toFixed(4) + " (" + sharePct.toFixed(1) + "%)"),
            usageReposEl("span", "", usageReposFmtTokens(toks) + " tok"),
            usageReposEl("span", "", String(turns) + (turns === 1 ? " turn" : " turns"))
          );
          head.append(metrics);
          card.append(head);

          const track = usageReposEl("div", "usage-repo-bar-track");
          const fill = usageReposEl("div", "usage-repo-bar-fill");
          fill.style.width = String(barPct) + "%";
          track.append(fill);
          card.append(track);

          const meta = usageReposEl("div", "usage-repo-meta");
          const chips = usageReposEl("div", "usage-repo-chips");
          const providers = Array.isArray(row.providers) ? row.providers : [];
          for (let pIdx = 0; pIdx < providers.length; pIdx += 1) {
            const prov = String(providers[pIdx] || "").trim();
            if (prov) {
              chips.append(usageReposEl("span", "badge family", prov));
            }
          }
          if (sessions > 0) {
            chips.append(usageReposEl("span", "badge muted-badge", String(sessions) + " sess"));
          }
          if (active > 0) {
            chips.append(usageReposEl("span", "badge healthy", String(active) + " active"));
          }
          if (stalled > 0) {
            chips.append(usageReposEl("span", "badge throttled", String(stalled) + " stalled"));
          }
          meta.append(chips);

          const topModels = Array.isArray(row.topModels) ? row.topModels : [];
          if (topModels.length > 0) {
            meta.append(usageReposEl("span", "acc-sub", topModels.slice(0, 3).join(", ")));
          }
          card.append(meta);
          list.append(card);
        }

        wrap.append(list);
      }

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceUsageReposUi = {
          renderUsageByRepo,
          clearUsageReposView,
        };
      }
  `;
}
