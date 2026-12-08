/**
 * Self-contained dark-mode Control Plane & Reservoir Dashboard HTML.
 * Uses strictly safe DOM APIs (textContent / createElement) to avoid XSS.
 */
export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Headrace — AI Quota Reservoir & Auto-Composer</title>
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
    .controls { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; }
    input, select, button {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 9px 12px;
      font-size: 13px;
      font-family: inherit;
    }
    input { flex: 1; min-width: 220px; }
    button {
      background: var(--accent);
      color: #06121f;
      font-weight: 700;
      border: none;
      cursor: pointer;
    }
    button:hover { filter: brightness(1.08); }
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
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <h1>Headrace</h1>
      <span>Zero-Spillover AI Subscription Router, Auto-Composer &amp; Hive Memory</span>
    </div>
    <div class="pill" id="endpoint-pill">v0.4.0 · OpenAI + Anthropic SSE · MCP /mcp · Hive /v1/hive</div>
  </header>

  <main>
    <section class="card">
      <h2>Reservoir Pool &amp; Reset-Window Urgency</h2>
      <div class="kpis" id="kpis"></div>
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

    async function loadPool() {
      const [res, savingsRes] = await Promise.all([fetch("/api/pool/status"), fetch("/api/savings")]);
      const data = await res.json();
      const savings = savingsRes.ok ? await savingsRes.json() : null;
      const kpis = document.getElementById("kpis");
      kpis.replaceChildren();
      const items = [
        ["Connected Accounts", String(data.summary.totalAccounts)],
        ["Healthy", String(data.summary.healthyAccounts)],
        ["Urgent Drain Risk", String(data.summary.urgentDrainAccounts.length)],
        ["Throttled / Auth Alert", String(data.summary.throttledAccounts + data.summary.authExpiredAccounts)],
        ["Hive Blackboard / Mem", data.hive ? data.hive.activeBlackboardCount + " / " + data.hive.activeMemoryCount : "0 / 0"],
        ["Rescued Spillover", savings ? "$" + Number(savings.estimatedRescuedSpilloverUsd || 0).toFixed(2) : "$0.00"],
        ["Est. Avoided PAYG", savings ? "$" + Number(savings.estimatedAvoidedPaygUsd || 0).toFixed(2) : "$0.00"],
      ];
      for (const [label, val] of items) {
        const box = el("div", "kpi");
        box.append(el("div", "label", label), el("div", "value", val));
        kpis.append(box);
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
          mid1.append(el("div", "acc-sub", "Weekly: " + pct + "% left · resets " + fmtHours(weekly.timeToResetMs) + " (" + weekly.paceRatio.toFixed(2) + "x)"));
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
        const stateCls = item.account.health === "healthy"
          ? (weekly && (weekly.riskLevel === "critical" || weekly.riskLevel === "high") ? "critical" : "healthy")
          : "throttled";
        right.append(el("span", "badge " + stateCls, item.account.health));

        row.append(left, mid1, mid2, right);
        list.append(row);
      }
    }

    async function runRoute() {
      const payload = {
        promptSummary: "Dashboard simulation",
        taskClass: document.getElementById("route-class").value,
        preset: document.getElementById("route-preset").value,
        weight: document.getElementById("route-weight").value,
      };
      const res = await fetch("/api/route/explain", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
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
      const res = await fetch("/api/compose", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ goal, packId }),
      });
      const plan = await res.json();
      const out = document.getElementById("compose-output");
      out.replaceChildren();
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

    document.getElementById("route-btn").addEventListener("click", runRoute);
    document.getElementById("compose-btn").addEventListener("click", runCompose);
    loadPool().then(() => Promise.all([runRoute(), runCompose()]));
  </script>
</body>
</html>`;
}
