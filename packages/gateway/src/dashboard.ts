import { HEADRACE_VERSION } from "@headrace/core";

/**
 * Self-contained dark-mode Control Plane, Reservoir & Hive Memory Dashboard HTML.
 * Uses strictly safe DOM APIs (textContent / createElement) to avoid XSS.
 */
export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Headrace — AI Quota Reservoir, Auto-Composer &amp; Hive Memory</title>
  <style>
    :root {
      --bg: #0b0e14;
      --surface: #121722;
      --surface-2: #182030;
      --border: #263147;
      --text: #e6edf7;
      --muted: #8b9bb4;
      --accent: #38bdf8;
      --green: #34d399;
      --amber: #fbbf24;
      --red: #f87171;
      --purple: #a78bfa;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.5;
    }
    header {
      border-bottom: 1px solid var(--border);
      padding: 18px 28px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
      background: rgba(18, 23, 34, 0.85);
      backdrop-filter: blur(8px);
      position: sticky;
      top: 0;
      z-index: 10;
    }
    .brand { display: flex; align-items: baseline; gap: 12px; }
    .brand h1 { margin: 0; font-size: 19px; letter-spacing: -0.02em; }
    .brand span { color: var(--muted); font-size: 13px; }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-family: var(--mono);
      font-size: 12px;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--accent);
    }
    main { max-width: 1260px; margin: 0 auto; padding: 24px 28px 60px; display: grid; gap: 22px; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(460px, 1fr)); gap: 20px; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px 20px;
    }
    .card h2 {
      margin: 0 0 12px;
      font-size: 14px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
    }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
    .kpi {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
    }
    .kpi .label { font-size: 12px; color: var(--muted); }
    .kpi .value { font-size: 24px; font-weight: 700; margin-top: 2px; font-family: var(--mono); }
    .pool-list { display: grid; gap: 10px; }
    .account-row {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      display: grid;
      grid-template-columns: 1.5fr 1fr 1fr 110px;
      gap: 12px;
      align-items: center;
    }
    @media (max-width: 820px) {
      .account-row { grid-template-columns: 1fr; }
    }
    .acc-title { font-weight: 600; font-size: 14px; }
    .acc-sub { font-size: 12px; color: var(--muted); font-family: var(--mono); }
    .bar-track { height: 8px; border-radius: 4px; background: #0e131d; overflow: hidden; margin-top: 4px; }
    .bar-fill { height: 100%; border-radius: 4px; background: var(--accent); transition: width 0.25s; }
    .bar-fill.critical { background: var(--amber); }
    .bar-fill.conserve { background: var(--purple); }
    .bar-fill.exhausted { background: var(--red); }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 6px;
      font-size: 11px;
      font-family: var(--mono);
      font-weight: 600;
      border: 1px solid var(--border);
    }
    .badge.healthy { color: var(--green); border-color: rgba(52,211,153,0.35); }
    .badge.critical { color: var(--amber); border-color: rgba(251,191,36,0.45); }
    .badge.throttled { color: var(--red); border-color: rgba(248,113,113,0.45); }
    .badge.family { color: var(--accent); border-color: rgba(56,189,248,0.35); }
    .badge.memory { color: var(--purple); border-color: rgba(167,139,250,0.45); }
    .controls { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; align-items: center; }
    input, select, button {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 9px 12px;
      font-size: 13px;
      font-family: inherit;
    }
    input[type="text"], input:not([type]) { flex: 1; min-width: 180px; }
    input[type="checkbox"] { width: auto; min-width: 0; margin: 0; accent-color: var(--accent); }
    label.check {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      color: var(--muted);
      cursor: pointer;
    }
    button {
      background: var(--accent);
      color: #06121f;
      font-weight: 700;
      border: none;
      cursor: pointer;
    }
    button:hover { filter: brightness(1.08); }
    button.secondary, a.btn-link {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      font-weight: 600;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      border-radius: 6px;
      padding: 4px 9px;
      font-size: 11px;
    }
    a.btn-link:hover { filter: brightness(1.12); }
    .telemetry-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      padding: 10px 12px;
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      margin-top: 12px;
      font-family: var(--mono);
      font-size: 12px;
    }
    button.small {
      padding: 4px 9px;
      font-size: 11px;
      border-radius: 6px;
    }
    button.danger {
      background: transparent;
      color: var(--red);
      border: 1px solid rgba(248,113,113,0.45);
      font-weight: 600;
    }
    .out {
      background: #090c12;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px;
      font-family: var(--mono);
      font-size: 12px;
      white-space: pre-wrap;
      overflow-x: auto;
    }
    .dag-node {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      margin-bottom: 10px;
    }
    .dag-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; align-items: center; }
    .dag-meta { margin-top: 6px; font-size: 12px; color: var(--muted); font-family: var(--mono); }
    .hive-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .hive-summary { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
    details.post-box {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 14px;
      margin-bottom: 14px;
    }
    details.post-box summary {
      cursor: pointer;
      font-size: 13px;
      font-weight: 600;
      color: var(--accent);
      user-select: none;
    }
    details.post-box .controls { margin-top: 12px; margin-bottom: 0; }
    .banner {
      background: rgba(251, 191, 36, 0.12);
      border: 1px solid rgba(251, 191, 36, 0.4);
      border-radius: 10px;
      padding: 10px 14px;
      font-size: 13px;
      color: var(--amber);
      display: none;
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <h1>Headrace</h1>
      <span>Zero-Spillover AI Subscription Router, Auto-Composer &amp; Hive Memory</span>
    </div>
    <div class="pill" id="endpoint-pill">v${HEADRACE_VERSION} · OpenAI + Anthropic SSE · MCP /mcp · Hive SSE /v1/hive/events</div>
  </header>

  <main>
    <div class="banner" id="auth-banner"></div>
    <div class="banner" id="token-form">
      <label for="token-input">This gateway needs its token. Paste the contents of its token file.</label>
      <div class="controls" style="margin:10px 0 0;">
        <input id="token-input" type="password" autocomplete="off" spellcheck="false" />
        <button id="token-save-btn">Unlock</button>
      </div>
    </div>

    <section class="card">
      <div class="dag-head" style="margin-bottom:12px;">
        <h2 style="margin:0;">Reservoir Pool, Burn Trajectories, Reservations &amp; Host Headroom</h2>
        <div style="display:flex; gap:8px; align-items:center;">
          <a class="btn-link" id="export-csv-link" href="/api/savings/export?format=csv" download="headrace-spillover-ledger.csv">Export Savings CSV</a>
          <button class="secondary small" id="probe-pool-btn">Probe Auth &amp; Quota</button>
        </div>
      </div>
      <div class="kpis" id="kpis"></div>
      <div class="telemetry-strip" id="host-headroom-strip" style="display:none;"></div>
      <div class="telemetry-strip" id="savings-trend-strip" style="display:none;"></div>
      <div style="height:14px"></div>
      <div class="pool-list" id="pool-list"></div>
    </section>

    <div class="grid-2">
      <section class="card">
        <h2>Routing Simulator (Explainable Score Breakdown)</h2>
        <div class="controls">
          <select id="route-class">
            <option value="backend_implementation">backend_implementation</option>
            <option value="architecture_planning">architecture_planning</option>
            <option value="frontend_ui_design">frontend_ui_design</option>
            <option value="adversarial_code_review">adversarial_code_review</option>
            <option value="browser_e2e_qa">browser_e2e_qa</option>
            <option value="mobile_qa">mobile_qa</option>
            <option value="multimodal_creative_review">multimodal_creative_review</option>
            <option value="copy_and_scriptwriting">copy_and_scriptwriting</option>
            <option value="quant_math_modeling">quant_math_modeling</option>
            <option value="fast_indexing_grep">fast_indexing_grep</option>
          </select>
          <select id="route-preset">
            <option value="balanced">balanced</option>
            <option value="drain_first">drain_first</option>
            <option value="quality_first">quality_first</option>
            <option value="conserve_cost">conserve_cost</option>
          </select>
          <select id="route-weight">
            <option value="light">light</option>
            <option value="medium" selected>medium</option>
            <option value="heavy">heavy</option>
          </select>
          <button id="route-btn">Simulate Route</button>
        </div>
        <div class="out" id="route-output">Click "Simulate Route" to inspect live scoring.</div>
      </section>

      <section class="card">
        <h2>Auto-Composer (Multi-Model DAG + Sandboxes)</h2>
        <div class="controls">
          <input id="compose-goal" value="Ship Stripe webhook idempotency with MicroVM CI and human-grade QA" />
          <select id="compose-pack">
            <option value="">auto-detect pack</option>
            <option value="backend-cicd">backend-cicd</option>
            <option value="web-human-qa">web-human-qa</option>
            <option value="mobile-app-qa">mobile-app-qa</option>
            <option value="creative-content-pipeline">creative-content-pipeline</option>
            <option value="research-quant-lab">research-quant-lab</option>
            <option value="ops-preflight-verify">ops-preflight-verify</option>
          </select>
          <button id="compose-btn">Compose DAG</button>
        </div>
        <div id="compose-output"></div>
      </section>
    </div>

    <section class="card" id="hive-card">
      <h2>Hive Blackboard, Consolidated Memory &amp; Handoff Capsules</h2>
      <div class="controls">
        <input id="hive-workspace" list="hive-workspaces-list" value="default-workspace" placeholder="workspaceId" aria-label="Hive workspace ID" />
        <datalist id="hive-workspaces-list"></datalist>
        <select id="hive-scope" aria-label="Hive scope">
          <option value="all">all scopes</option>
          <option value="blackboard">blackboard</option>
          <option value="memory">consolidated memory</option>
        </select>
        <select id="hive-trust" aria-label="Max trust tier">
          <option value="private">trust &lt;= private</option>
          <option value="public">trust &lt;= public</option>
          <option value="regulated">trust &lt;= regulated</option>
        </select>
        <input id="hive-query" placeholder="Search Hive (BM25 symbols, contracts, pitfalls, files)..." aria-label="Hive search query" />
        <label class="check"><input type="checkbox" id="hive-quarantined" /> Quarantined</label>
        <button id="hive-search-btn">Query Hive</button>
        <button class="secondary" id="hive-consolidate-btn">Consolidate (Auto)</button>
        <button class="secondary" id="hive-handoff-btn">Handoff Capsule</button>
      </div>

      <details class="post-box">
        <summary>+ Post Entry to Repo Blackboard</summary>
        <div class="controls">
          <select id="hive-post-kind" aria-label="Record kind">
            <option value="fact">fact</option>
            <option value="interface_contract">interface_contract</option>
            <option value="decision">decision</option>
            <option value="failed_attempt">failed_attempt</option>
            <option value="open_question">open_question</option>
            <option value="artifact_ref">artifact_ref</option>
            <option value="handoff_note">handoff_note</option>
          </select>
          <select id="hive-post-trust" aria-label="Trust tier">
            <option value="private">private</option>
            <option value="public">public</option>
            <option value="regulated">regulated</option>
          </select>
          <input id="hive-post-title" placeholder="Short title (e.g. Webhook Idempotency Contract)" />
          <input id="hive-post-files" placeholder="Related files (e.g. src/webhooks.ts:42-68)" />
        </div>
        <div class="controls">
          <input id="hive-post-summary" placeholder="Concise finding, contract, or failed attempt summary..." />
          <button id="hive-post-btn">Post to Blackboard</button>
        </div>
      </details>

      <div class="hive-summary" id="hive-summary"></div>
      <div id="hive-coord-panel" style="margin-bottom:14px;"></div>
      <div id="hive-output"></div>
      <div class="out" id="hive-action-out" style="display:none; margin-top:12px;"></div>
    </section>
  </main>

  <script>
    function el(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function fmtHours(ms) {
      const hrs = Math.max(0, ms / 3600000);
      if (hrs >= 24) return (hrs / 24).toFixed(1) + "d";
      return hrs.toFixed(1) + "h";
    }

    function showAuthBanner(msg) {
      const banner = document.getElementById("auth-banner");
      banner.textContent = msg;
      banner.style.display = "block";
    }

    function hideAuthBanner() {
      const banner = document.getElementById("auth-banner");
      banner.textContent = "";
      banner.style.display = "none";
    }

    function extractApiError(payload, status) {
      if (payload && typeof payload === "object") {
        if (typeof payload.error === "string") return payload.error;
        if (payload.error && typeof payload.error.message === "string") return payload.error.message;
      }
      return "Request failed (HTTP " + status + ")";
    }

    // Kept for this tab only, and sent only to this gateway's own origin.
    const TOKEN_KEY = "headrace-gateway-token";
    let gatewayToken = "";
    try {
      gatewayToken = sessionStorage.getItem(TOKEN_KEY) || "";
    } catch {}

    function authedFetch(path, init) {
      const headers = new Headers((init && init.headers) || {});
      if (gatewayToken) headers.set("authorization", "Bearer " + gatewayToken);
      return fetch(path, Object.assign({}, init, { headers }));
    }

    function setGatewayToken(token) {
      gatewayToken = token;
      try {
        if (token) sessionStorage.setItem(TOKEN_KEY, token);
        else sessionStorage.removeItem(TOKEN_KEY);
      } catch {}
    }

    function showTokenForm(visible) {
      document.getElementById("token-form").style.display = visible ? "block" : "none";
    }

    async function fetchJsonSafe(url, init) {
      try {
        const res = await authedFetch(url, init);
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          return { ok: false, status: res.status, data, error: extractApiError(data, res.status) };
        }
        if (data === null) {
          return { ok: false, status: res.status, data: null, error: "Invalid JSON response (HTTP " + res.status + ")" };
        }
        return { ok: true, status: res.status, data, error: null };
      } catch (err) {
        return {
          ok: false,
          status: 0,
          data: null,
          error: "Network error reaching Headrace gateway: " + (err && err.message ? err.message : String(err)),
        };
      }
    }

    async function loadPool() {
      const [poolRes, savingsRes, reservationsRes, auditRes, headroomRes, seriesRes] = await Promise.all([
        fetchJsonSafe("/api/pool/status"),
        fetchJsonSafe("/api/savings"),
        fetchJsonSafe("/api/routing/reservations"),
        fetchJsonSafe("/api/savings/audit"),
        fetchJsonSafe("/api/host/headroom"),
        fetchJsonSafe("/api/savings/series?bucket=day"),
      ]);
      if (poolRes.status === 401) {
        const exportLink = document.getElementById("export-csv-link");
        if (exportLink) exportLink.style.display = "none";
        if (gatewayToken) {
          setGatewayToken("");
          showAuthBanner("That token was not accepted.");
        } else {
          hideAuthBanner();
        }
        showTokenForm(true);
        return false;
      }
      if (!poolRes.ok) {
        showAuthBanner(poolRes.error);
        return false;
      }
      const exportLink = document.getElementById("export-csv-link");
      if (exportLink) exportLink.style.display = "";
      hideAuthBanner();
      showTokenForm(false);
      const data = poolRes.data;
      if (data.accounts.length === 0) {
        showAuthBanner("No accounts are connected. Add one with 'headrace pool add', then restart the gateway.");
      }
      const savings = savingsRes.ok ? savingsRes.data : null;
      const reservations = reservationsRes.ok ? reservationsRes.data : null;
      const ledgerAudit = auditRes.ok ? auditRes.data : null;
      const headroom = headroomRes.ok ? headroomRes.data : null;
      const series = seriesRes.ok ? seriesRes.data : null;
      const kpis = document.getElementById("kpis");
      kpis.replaceChildren();
      const auditLabel = ledgerAudit
        ? (ledgerAudit.valid ? "CLEAN (" + ledgerAudit.checkedCount + ")" : ledgerAudit.anomalyCount + " ANOMALIES")
        : "—";
      const items = [
        ["Connected Accounts", String(data.summary.totalAccounts)],
        ["Healthy", String(data.summary.healthyAccounts)],
        ["Urgent Drain Risk", String(data.summary.urgentDrainAccounts.length)],
        ["In-Flight Reserved", reservations ? String(reservations.activeCount || 0) : "0"],
        ["Throttled / Auth Alert", String(data.summary.throttledAccounts + data.summary.authExpiredAccounts)],
        ["Hive Blackboard / Mem", data.hive ? data.hive.activeBlackboardCount + " / " + data.hive.activeMemoryCount : "0 / 0"],
        ["Rescued Spillover", savings ? "$" + Number(savings.estimatedRescuedSpilloverUsd || 0).toFixed(2) : "$0.00"],
        ["Ledger Integrity", auditLabel],
      ];
      for (const [label, val] of items) {
        const box = el("div", "kpi");
        box.append(el("div", "label", label), el("div", "value", val));
        kpis.append(box);
      }

      const headroomStrip = document.getElementById("host-headroom-strip");
      headroomStrip.replaceChildren();
      if (headroom && headroom.snapshot && headroom.evaluation) {
        const s = headroom.snapshot;
        const admitted = headroom.evaluation.admitted === true;
        headroomStrip.style.display = "flex";
        headroomStrip.append(
          el("span", "badge " + (admitted ? "healthy" : "critical"), admitted ? "HEADROOM ADMITTED" : "HEADROOM PRESSURED"),
          el("span", "", "RAM free: " + Number(s.memoryFreePercent || 0).toFixed(0) + "% (" + Math.round(s.freeMemMb || 0) + "/" + Math.round(s.totalMemMb || 0) + " MiB)"),
          el("span", "", s.swapUsedPercent !== undefined ? "Swap: " + Number(s.swapUsedPercent).toFixed(1) + "%" : "Swap: n/a"),
          el("span", "", s.freeDiskGb !== undefined ? "Disk free: " + Number(s.freeDiskGb).toFixed(1) + " GiB" : "Disk: n/a"),
          el("span", "", "Load 1m: " + Number(s.loadAvg1m || 0).toFixed(2) + "/" + String(s.cpuCount || 1) + " CPUs")
        );
      } else {
        headroomStrip.style.display = "none";
      }

      const trendStrip = document.getElementById("savings-trend-strip");
      trendStrip.replaceChildren();
      if (series && Array.isArray(series.buckets) && series.buckets.length > 0) {
        trendStrip.style.display = "flex";
        trendStrip.append(el("span", "badge memory", "DAILY SPILLOVER TREND"));
        for (const b of series.buckets.slice(-5)) {
          const day = String(b.bucketStart || "").slice(0, 10);
          trendStrip.append(
            el("span", "badge family", day + ": " + b.requestCount + " req · $" + Number(b.estimatedRescuedSpilloverUsd || 0).toFixed(3))
          );
        }
      } else {
        trendStrip.style.display = "none";
      }

      const list = document.getElementById("pool-list");
      list.replaceChildren();
      for (const item of data.accounts) {
        const row = el("div", "account-row");
        const left = el("div");
        left.append(
          el("div", "acc-title", item.account.label),
          el("div", "acc-sub", item.account.provider + " · " + item.account.planName + " · " + item.account.models.join(", "))
        );

        const weekly = item.windowUrgencies.find(w => w.kind === "weekly" || w.kind === "monthly");
        const burst = item.windowUrgencies.find(w => w.kind === "burst_5h");

        const mid1 = el("div");
        if (weekly) {
          const pct = Math.round(weekly.remainingFraction * 100);
          const trajNote = weekly.trajectoryState === "will_spillover" && weekly.projectedRemainingAtReset !== undefined
            ? " · proj " + Math.round(weekly.projectedRemainingAtReset * 100) + "% spillover"
            : weekly.trajectoryState === "will_exhaust_early" && weekly.projectedExhaustionHours !== null && weekly.projectedExhaustionHours !== undefined
              ? " · burns out ~" + Number(weekly.projectedExhaustionHours).toFixed(1) + "h"
              : "";
          mid1.append(el("div", "acc-sub", "Weekly: " + pct + "% left · resets " + fmtHours(weekly.timeToResetMs) + " (" + weekly.paceRatio.toFixed(2) + "x)" + trajNote));
          const track = el("div", "bar-track");
          const fill = el("div", "bar-fill " + (weekly.riskLevel === "critical" || weekly.riskLevel === "high" ? "critical" : weekly.riskLevel));
          fill.style.width = pct + "%";
          track.append(fill);
          mid1.append(track);
        } else {
          mid1.append(el("div", "acc-sub", "Billing: " + item.account.billingKind));
        }

        const mid2 = el("div");
        if (burst) {
          const bpct = Math.round(burst.remainingFraction * 100);
          mid2.append(el("div", "acc-sub", "5h Burst: " + bpct + "% · resets " + fmtHours(burst.timeToResetMs)));
          const track = el("div", "bar-track");
          const fill = el("div", "bar-fill " + (bpct <= 5 ? "exhausted" : ""));
          fill.style.width = bpct + "%";
          track.append(fill);
          mid2.append(track);
        } else {
          mid2.append(el("div", "acc-sub", "Spillover urgency: " + item.spilloverUrgency.toFixed(2)));
        }

        const right = el("div");
        right.style.display = "flex";
        right.style.flexDirection = "column";
        right.style.gap = "4px";
        right.style.alignItems = "flex-end";
        const stateCls = item.account.health === "healthy"
          ? (weekly && (weekly.riskLevel === "critical" || weekly.riskLevel === "high") ? "critical" : "healthy")
          : "throttled";
        right.append(el("span", "badge " + stateCls, item.account.health));
        const accRes = reservations && reservations.reservations ? reservations.reservations[item.account.id] : null;
        if (accRes && accRes.activeCount > 0) {
          right.append(el("span", "badge family", "reserved: " + accRes.activeCount));
        }
        const diag = Array.isArray(data.authDiagnostics)
          ? data.authDiagnostics.find(d => d.accountId === item.account.id)
          : null;
        if (diag && diag.needsProactiveRefresh) {
          right.append(el("span", "badge critical", "refresh-due"));
        } else if (diag && diag.circuitHalfOpen) {
          right.append(el("span", "badge critical", "half-open"));
        } else if (weekly && weekly.trajectoryState && weekly.trajectoryState !== "idle") {
          const tCls = weekly.trajectoryState === "will_spillover" ? "critical" : weekly.trajectoryState === "will_exhaust_early" ? "throttled" : "family";
          right.append(el("span", "badge " + tCls, weekly.trajectoryState));
        }

        row.append(left, mid1, mid2, right);
        list.append(row);
      }

      if (data.hive && Array.isArray(data.hive.workspaces)) {
        const dl = document.getElementById("hive-workspaces-list");
        dl.replaceChildren();
        const wsInput = document.getElementById("hive-workspace");
        for (const ws of data.hive.workspaces) {
          const opt = document.createElement("option");
          opt.value = ws.workspaceId;
          dl.append(opt);
        }
        if (
          data.hive.workspaces.length > 0 &&
          (!wsInput.value || wsInput.value === "default-workspace") &&
          !data.hive.workspaces.some(w => w.workspaceId === wsInput.value)
        ) {
          wsInput.value = data.hive.workspaces[0].workspaceId;
        }
      }
      return true;
    }

    async function runRoute() {
      const payload = {
        promptSummary: "Dashboard simulation",
        taskClass: document.getElementById("route-class").value,
        preset: document.getElementById("route-preset").value,
        weight: document.getElementById("route-weight").value,
      };
      const res = await fetchJsonSafe("/api/route/explain", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        document.getElementById("route-output").textContent = res.error;
        return;
      }
      const data = res.data;
      const lines = [data.explanation, ""];
      lines.push("RANKED CANDIDATES:");
      for (const c of data.rankedCandidates.slice(0, 6)) {
        lines.push(
          "  " + c.breakdown.totalScore.toFixed(3) + "  " + c.accountId.padEnd(16) +
          " " + c.modelId.padEnd(20) +
          " eval=" + c.breakdown.evalScore.toFixed(2) +
          " spill=" + c.breakdown.spilloverUrgency.toFixed(2) +
          " burst=" + c.breakdown.burstHeadroom.toFixed(2)
        );
      }
      if (data.disqualified.length) {
        lines.push("", "DISQUALIFIED:");
        for (const d of data.disqualified.slice(0, 6)) {
          lines.push("  [" + d.reasonCode + "] " + d.accountId + ": " + d.detail);
        }
      }
      document.getElementById("route-output").textContent = lines.join("\\n");
    }

    async function runCompose() {
      const goal = document.getElementById("compose-goal").value;
      const packId = document.getElementById("compose-pack").value || undefined;
      const res = await fetchJsonSafe("/api/compose", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ goal, packId }),
      });
      const out = document.getElementById("compose-output");
      out.replaceChildren();
      if (!res.ok) {
        out.append(el("div", "out", res.error));
        return;
      }
      const plan = res.data;
      out.append(el("div", "acc-sub", "Pack: " + plan.packName + " (" + plan.packId + ") · Cross-family diversity: " + (plan.inventory.hasCrossFamilyDiversity ? "ON" : "OFF")));
      const spacer = el("div");
      spacer.style.height = "10px";
      out.append(spacer);
      for (const node of plan.nodes) {
        const card = el("div", "dag-node");
        const head = el("div", "dag-head");
        head.append(el("strong", "", node.id + " — " + node.title));
        const assigned = node.routing.selected
          ? node.routing.selected.accountId + " / " + node.routing.selected.modelId
          : "UNASSIGNED";
        head.append(el("span", "badge family", assigned));
        card.append(head);
        const deps = node.dependsOn.length ? "deps: " + node.dependsOn.join(", ") : "entry stage";
        const reviewNote = node.crossFamilyReviewOf ? " · cross-family audit of " + node.crossFamilyReviewOf : "";
        const approvalNote = node.requiresHumanApproval ? " · HUMAN APPROVAL GATE" : "";
        card.append(el("div", "dag-meta", node.sandbox.tier + " (" + node.sandbox.driver + ") · " + deps + reviewNote + approvalNote));
        out.append(card);
      }
    }

    function showHiveAction(text) {
      const box = document.getElementById("hive-action-out");
      box.textContent = text;
      box.style.display = "block";
    }

    function currentHiveWorkspace() {
      const raw = document.getElementById("hive-workspace").value.trim();
      return raw || "default-workspace";
    }

    let hiveQuerySeq = 0;
    let hiveCoordSeq = 0;

    async function runHiveQuery() {
      const reqSeq = ++hiveQuerySeq;
      const workspaceId = currentHiveWorkspace();
      const scope = document.getElementById("hive-scope").value;
      const maxTrustTier = document.getElementById("hive-trust").value;
      const allowZeroDataRetention = maxTrustTier === "regulated";
      const query = document.getElementById("hive-query").value.trim() || undefined;
      const includeQuarantined = document.getElementById("hive-quarantined").checked;
      const res = await fetchJsonSafe("/v1/hive/memory/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId, scope, maxTrustTier, allowZeroDataRetention, query, includeQuarantined, limit: 20 }),
      });
      if (reqSeq !== hiveQuerySeq) return;
      const summaryEl = document.getElementById("hive-summary");
      const out = document.getElementById("hive-output");
      summaryEl.replaceChildren();
      out.replaceChildren();

      if (!res.ok) {
        out.append(el("div", "out", res.error));
        return;
      }
      const data = res.data;

      const s = data.summary;
      if (s) {
        summaryEl.append(
          el("span", "badge family", "workspace: " + s.workspaceId),
          el("span", "badge healthy", "blackboard: " + s.activeBlackboardCount),
          el("span", "badge memory", "memory: " + s.activeMemoryCount),
          el("span", "badge healthy", "verified: " + s.verifiedCount),
          el("span", "badge " + (s.quarantinedCount > 0 ? "critical" : "family"), "quarantined: " + s.quarantinedCount),
          el("span", "badge " + (s.potentiallyStaleCount > 0 ? "critical" : "family"), "stale: " + s.potentiallyStaleCount)
        );
        if (s.potentialContradictionCount > 0) {
          summaryEl.append(
            el("span", "badge throttled", "contradictions: " + s.potentialContradictionCount)
          );
        }
      }

      void loadHiveCoordination(workspaceId, maxTrustTier, includeQuarantined);

      if (!data.hits || data.hits.length === 0) {
        out.append(el("div", "acc-sub", "No active Hive records found in '" + workspaceId + "'. Post a finding above or run 'headrace hive post'."));
        return;
      }

      for (const hit of data.hits) {
        const r = hit.record;
        const card = el("div", "dag-node");
        const head = el("div", "dag-head");
        head.append(el("strong", "", r.title));

        const badges = el("div");
        badges.style.display = "flex";
        badges.style.gap = "6px";
        badges.style.flexWrap = "wrap";
        badges.append(
          el("span", "badge " + (r.scope === "memory" ? "memory" : "family"), r.scope + ":" + r.kind),
          el("span", "badge " + (r.verificationStatus === "verified" ? "healthy" : r.verificationStatus === "quarantined" ? "critical" : "family"), r.verificationStatus),
          el("span", "badge family", r.trustTier)
        );
        if (r.staleness === "potentially_stale") {
          badges.append(el("span", "badge throttled", "STALE"));
        }
        head.append(badges);
        card.append(head);

        const bodyText = el("div");
        bodyText.style.marginTop = "6px";
        bodyText.style.fontSize = "13px";
        bodyText.textContent = r.summary;
        card.append(bodyText);

        const metaParts = ["id=" + r.id, "score=" + Number(hit.score || 0).toFixed(2), "x" + (r.confirmations || 1)];
        if (r.relatedFiles && r.relatedFiles.length) metaParts.push("files=" + r.relatedFiles.join(", "));
        if (r.staleReason) metaParts.push("stale: " + r.staleReason);
        card.append(el("div", "dag-meta", metaParts.join(" · ")));

        const actions = el("div", "hive-actions");
        if (r.verificationStatus !== "verified") {
          const verifyBtn = el("button", "secondary small", "Verify");
          verifyBtn.addEventListener("click", () => {
            void promoteHiveRecord(workspaceId, r.id, false, r.trustTier);
          });
          actions.append(verifyBtn);
        }
        if (r.scope === "blackboard") {
          const memBtn = el("button", "secondary small", "Promote -> Memory");
          memBtn.addEventListener("click", () => {
            void promoteHiveRecord(workspaceId, r.id, true, r.trustTier);
          });
          actions.append(memBtn);
        }
        if (r.scope === "blackboard" && r.verificationStatus !== "verified") {
          const rejectBtn = el("button", "danger small", "Reject");
          rejectBtn.addEventListener("click", () => {
            void rejectHiveRecord(workspaceId, r.id, r.trustTier);
          });
          actions.append(rejectBtn);
        }
        if (actions.childElementCount > 0) {
          card.append(actions);
        }

        out.append(card);
      }
    }

    async function promoteHiveRecord(workspaceId, recordId, toMemory, maxTrustTier) {
      const payload = { workspaceId, recordId, maxTrustTier: maxTrustTier || "private" };
      if (toMemory) payload.targetScope = "memory";
      const res = await fetchJsonSafe("/v1/hive/blackboard/promote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        showHiveAction("Promote error: " + res.error);
        return;
      }
      const data = res.data;
      showHiveAction("Promoted " + data.record.id + " -> " + data.record.scope + ":" + data.record.kind + " (" + data.record.verificationStatus + ")");
      await Promise.all([loadPool(), runHiveQuery()]);
    }

    async function rejectHiveRecord(workspaceId, recordId, maxTrustTier) {
      const res = await fetchJsonSafe("/v1/hive/blackboard/reject", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId, recordId, maxTrustTier: maxTrustTier || "private", reason: "Rejected via dashboard" }),
      });
      if (!res.ok) {
        showHiveAction("Reject error: " + res.error);
        return;
      }
      const data = res.data;
      showHiveAction("Rejected " + data.record.id + " (status=" + data.record.status + ")");
      await Promise.all([loadPool(), runHiveQuery()]);
    }

    async function postHiveRecord() {
      const workspaceId = currentHiveWorkspace();
      const kind = document.getElementById("hive-post-kind").value;
      const trustTier = document.getElementById("hive-post-trust").value;
      const title = document.getElementById("hive-post-title").value.trim();
      const summary = document.getElementById("hive-post-summary").value.trim();
      const rawFiles = document.getElementById("hive-post-files").value.trim();
      if (!title || !summary) {
        showHiveAction("Provide both Title and Summary to post to the Hive Blackboard.");
        return;
      }
      const relatedFiles = rawFiles
        ? rawFiles.split(",").map(s => s.trim()).filter(Boolean)
        : undefined;
      const res = await fetchJsonSafe("/v1/hive/blackboard", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId, kind, trustTier, title, summary, relatedFiles }),
      });
      if (!res.ok) {
        showHiveAction("Post error: " + res.error);
        return;
      }
      const data = res.data;
      document.getElementById("hive-post-title").value = "";
      document.getElementById("hive-post-summary").value = "";
      document.getElementById("hive-post-files").value = "";
      const tierRank = { public: 0, private: 1, regulated: 2 };
      const trustSelect = document.getElementById("hive-trust");
      if ((tierRank[trustTier] || 0) > (tierRank[trustSelect.value] || 0)) {
        trustSelect.value = trustTier;
      }
      showHiveAction((data.deduplicated ? "Confirmed existing " : "Posted ") + data.record.id + " to '" + workspaceId + "' (" + data.record.verificationStatus + ")");
      await Promise.all([loadPool(), runHiveQuery()]);
    }

    async function runHiveConsolidate() {
      const workspaceId = currentHiveWorkspace();
      const res = await fetchJsonSafe("/v1/hive/consolidate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId, mode: "auto" }),
      });
      if (!res.ok) {
        showHiveAction("Consolidate error: " + res.error);
        return;
      }
      const data = res.data;
      const lines = [
        "HIVE CONSOLIDATION (" + data.workspaceId + ", mode=" + data.mode + ")",
        "  Expired pruned:       " + data.expiredPruned,
        "  DAG outcomes added:   " + data.dagOutcomesIngested,
        "  Auto-promoted to mem: " + data.autoPromotedCount,
        "  Spillover LLM ran:    " + String(data.llmConsolidationRan) + (data.llmConsolidationRan && data.spilloverAccountId ? " via " + data.spilloverAccountId + "/" + data.spilloverModelId : ""),
        "  LLM memories created: " + data.llmMemoriesCreated + " (rescued tokens: " + data.rescuedTokens + ")",
      ];
      if (data.llmSkippedReason) lines.push("  Note: " + data.llmSkippedReason);
      showHiveAction(lines.join("\\n"));
      await Promise.all([loadPool(), runHiveQuery()]);
    }

    async function runHiveHandoff() {
      const workspaceId = currentHiveWorkspace();
      const goal = document.getElementById("hive-query").value.trim() || undefined;
      const maxTrustTier = document.getElementById("hive-trust").value;
      const res = await fetchJsonSafe("/v1/hive/handoff", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId, goal, maxTrustTier }),
      });
      if (!res.ok) {
        showHiveAction("Handoff error: " + res.error);
        return;
      }
      showHiveAction(res.data.resumePrompt);
    }

    async function loadHiveCoordination(workspaceId, maxTrustTier, includeQuarantined) {
      const reqSeq = ++hiveCoordSeq;
      const panel = document.getElementById("hive-coord-panel");
      let sinceSeq = 0;
      let latestSeq = 0;
      let leases = [];
      let signals = [];
      for (let page = 0; page < 4; page += 1) {
        const qs = new URLSearchParams({
          workspaceId,
          maxTrustTier: maxTrustTier || "private",
          allowZeroDataRetention: maxTrustTier === "regulated" ? "true" : "false",
          includeQuarantined: includeQuarantined ? "true" : "false",
          sinceSeq: String(sinceSeq),
          limit: "100",
        });
        const res = await fetchJsonSafe("/v1/hive/signals?" + qs.toString());
        if (reqSeq !== hiveCoordSeq) return;
        if (!res.ok) {
          if (page === 0) panel.replaceChildren();
          return;
        }
        const data = res.data;
        leases = Array.isArray(data.activePeerLeases) ? data.activePeerLeases : [];
        latestSeq = data.latestSeq || 0;
        const pageSignals = Array.isArray(data.signals) ? data.signals : [];
        signals = signals.concat(pageSignals);
        const nextCursor = data.cursor || 0;
        if (pageSignals.length < 100 || nextCursor >= latestSeq) break;
        sinceSeq = nextCursor;
      }
      panel.replaceChildren();
      if (leases.length === 0 && signals.length === 0) return;

      const box = el("div", "dag-node");
      const head = el("div", "dag-head");
      head.append(
        el("strong", "", "Live Cross-Agent Coordination (Leases & Delta Bus)"),
        el("span", "badge family", leases.length + " active leases · seq#" + latestSeq)
      );
      box.append(head);

      for (const l of leases.slice(0, 5)) {
        const row = el("div", "dag-meta");
        row.style.display = "flex";
        row.style.justifyContent = "space-between";
        row.style.alignItems = "center";
        row.style.gap = "8px";
        row.append(
          el("span", "", "[lease:" + l.mode + "] " + l.agentId + " -> " + (l.scopePaths || []).join(", ") + " (" + l.intent + ")")
        );
        const relBtn = el("button", "danger small", "Release");
        relBtn.addEventListener("click", () => {
          void releaseHiveLease(workspaceId, l.leaseId);
        });
        row.append(relBtn);
        box.append(row);
      }

      for (const sig of signals.slice(-5).reverse()) {
        const files = sig.scopeFiles && sig.scopeFiles.length ? " [" + sig.scopeFiles.join(", ") + "]" : "";
        box.append(
          el("div", "dag-meta", "[sig#" + sig.seq + ":" + sig.kind + "] " + sig.fromAgentId + files + ": " + sig.summary)
        );
      }
      panel.append(box);
    }

    async function releaseHiveLease(workspaceId, leaseId) {
      const res = await fetchJsonSafe("/v1/hive/leases/release", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId, leaseId, force: true }),
      });
      if (!res.ok) {
        showHiveAction("Release lease error: " + res.error);
        return;
      }
      showHiveAction("Released lease " + leaseId);
      await runHiveQuery();
    }

    async function runPoolProbe() {
      const btn = document.getElementById("probe-pool-btn");
      btn.disabled = true;
      btn.textContent = "Probing...";
      const res = await fetchJsonSafe("/api/auth/probe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      btn.disabled = false;
      btn.textContent = "Probe Auth & Quota";
      if (!res.ok) {
        showAuthBanner("Pool probe failed: " + res.error);
        return;
      }
      await loadPool();
    }

    async function downloadSavingsCsv(ev) {
      ev.preventDefault();
      try {
        const res = await authedFetch("/api/savings/export?format=csv", {
          headers: { accept: "text/csv, application/json" },
        });
        if (!res.ok) {
          let errMsg = "Savings CSV export failed (HTTP " + res.status + ").";
          try {
            const data = await res.json();
            if (data && data.error) {
              errMsg = typeof data.error === "string" ? data.error : (data.error.message || errMsg);
            }
          } catch {}
          showAuthBanner(errMsg);
          return;
        }
        const blob = await res.blob();
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = blobUrl;
        a.download = "headrace-spillover-ledger.csv";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      } catch (err) {
        showAuthBanner("Savings CSV export error: " + (err && err.message ? err.message : String(err)));
      }
    }

    document.getElementById("export-csv-link").addEventListener("click", (ev) => { void downloadSavingsCsv(ev); });
    document.getElementById("probe-pool-btn").addEventListener("click", () => { void runPoolProbe(); });
    document.getElementById("route-btn").addEventListener("click", () => { void runRoute(); });
    document.getElementById("compose-btn").addEventListener("click", () => { void runCompose(); });
    document.getElementById("hive-search-btn").addEventListener("click", () => { void runHiveQuery(); });
    document.getElementById("hive-post-btn").addEventListener("click", () => { void postHiveRecord(); });
    document.getElementById("hive-consolidate-btn").addEventListener("click", () => { void runHiveConsolidate(); });
    document.getElementById("hive-handoff-btn").addEventListener("click", () => { void runHiveHandoff(); });
    function loadDashboard() {
      return loadPool()
        .then((ok) => {
          if (ok) return Promise.all([runRoute(), runCompose(), runHiveQuery()]);
        })
        .catch((err) => {
          showAuthBanner("Dashboard initialization failed: " + (err && err.message ? err.message : String(err)));
        });
    }

    function submitToken() {
      const input = document.getElementById("token-input");
      const token = input.value.trim();
      input.value = "";
      if (!/^[\\x21-\\x7e]+$/.test(token)) {
        showAuthBanner("Paste the token as one line, without spaces.");
        return;
      }
      setGatewayToken(token);
      void loadDashboard();
    }

    document.getElementById("token-save-btn").addEventListener("click", submitToken);
    document.getElementById("token-input").addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") submitToken();
    });
    void loadDashboard();
  </script>
</body>
</html>`;
}
