import { HEADRACE_VERSION } from "@headrace/core";

/**
 * Self-contained dark-mode Control Plane, Reservoir & Hive Memory Dashboard HTML.
 * Uses strictly safe DOM APIs (textContent / createElement) to avoid XSS and holds
 * optional Bearer tokens in closure memory only (never localStorage/cookies/URLs).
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
    .header-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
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
    .account-card {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      display: grid;
      gap: 10px;
    }
    .account-row {
      display: grid;
      grid-template-columns: 1.5fr 1fr 1fr 120px;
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
    input[type="text"], input[type="password"], input:not([type]) { flex: 1; min-width: 170px; }
    input[type="number"] { width: 96px; }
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
    button:disabled { opacity: 0.55; cursor: not-allowed; }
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
    .hive-actions, .acc-actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .acc-actions { border-top: 1px solid rgba(38, 49, 71, 0.7); padding-top: 8px; }
    .quota-editor {
      display: none;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      padding: 8px 10px;
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 8px;
    }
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
      padding: 12px 14px;
      font-size: 13px;
      color: var(--amber);
      display: none;
    }
    .auth-unlock-row {
      display: none;
      gap: 8px;
      margin-top: 10px;
      align-items: center;
      flex-wrap: wrap;
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <h1>Headrace</h1>
      <span>Zero-Spillover AI Subscription Router, Auto-Composer &amp; Hive Memory</span>
    </div>
    <div class="header-right">
      <div class="pill" id="endpoint-pill">v${HEADRACE_VERSION} · OpenAI + Anthropic SSE · MCP /mcp · Hive SSE /v1/hive/events</div>
      <button class="secondary small" id="lock-gateway-btn" style="display:none;">Lock Session</button>
    </div>
  </header>

  <main>
    <div class="banner" id="auth-banner">
      <div id="auth-banner-msg"></div>
      <div class="auth-unlock-row" id="auth-unlock-row">
        <input type="password" id="auth-token-input" autocomplete="off" placeholder="Paste Bearer token from $HEADRACE_HOME/vault/gateway.token (held in memory only)" aria-label="Gateway Bearer Token" />
        <button class="small" id="auth-unlock-btn">Unlock Dashboard</button>
      </div>
    </div>

    <section class="card">
      <div class="dag-head" style="margin-bottom:12px;">
        <h2 style="margin:0;">Reservoir Pool, Burn Trajectories, Reservations &amp; Host Headroom</h2>
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
          <a class="btn-link" id="export-csv-link" href="/api/savings/export?format=csv" download="headrace-spillover-ledger.csv">Export Savings CSV</a>
          <button class="secondary small" id="probe-pool-btn">Probe Auth &amp; Quota</button>
        </div>
      </div>
      <div class="kpis" id="kpis"></div>
      <div class="telemetry-strip" id="host-headroom-strip" style="display:none;"></div>
      <div class="telemetry-strip" id="savings-trend-strip" style="display:none;"></div>
      <div style="height:14px"></div>

      <div class="telemetry-strip" id="pool-admin-bar" style="display:none; margin-bottom:12px;">
        <span class="acc-sub" id="pool-admin-msg"></span>
        <input type="password" id="admin-token-input" autocomplete="off" placeholder="Optional X-Headrace-Admin-Token (held in memory only)" aria-label="Pool Admin Token" style="display:none; max-width:340px;" />
        <button class="secondary small" id="admin-token-set-btn" style="display:none;">Unlock Pool Admin</button>
        <button class="secondary small" id="admin-token-clear-btn" style="display:none;">Clear Admin Token</button>
      </div>

      <details class="post-box" id="pool-add-box">
        <summary>+ Add Subscription / Demo Account to Reservoir Pool</summary>
        <div class="controls">
          <input id="add-acc-id" placeholder="Account ID (e.g. my-codex-pro)" aria-label="Account ID" />
          <select id="add-acc-provider" aria-label="Provider">
            <option value="openai">openai</option>
            <option value="anthropic">anthropic</option>
            <option value="google">google</option>
            <option value="openrouter">openrouter</option>
            <option value="local">local</option>
            <option value="custom">custom</option>
          </select>
          <select id="add-acc-adapter" aria-label="Adapter">
            <option value="codex_cli">codex_cli</option>
            <option value="claude_cli">claude_cli</option>
            <option value="gemini_cli">gemini_cli</option>
            <option value="mock">mock</option>
          </select>
          <select id="add-acc-billing" aria-label="Billing kind">
            <option value="subscription">subscription</option>
            <option value="prepaid_credits">prepaid_credits</option>
            <option value="api_payg">api_payg</option>
            <option value="local_free">local_free</option>
          </select>
        </div>
        <div class="controls">
          <input id="add-acc-plan" placeholder="Plan (e.g. chatgpt-pro, claude-max)" aria-label="Plan Name" />
          <input id="add-acc-models" placeholder="Models CSV (e.g. gpt-5.3-codex, gpt-5-mini)" aria-label="Models CSV" />
          <button id="add-acc-btn">Add Account</button>
        </div>
        <div class="acc-sub">Security boundary: credentialed openai_compat API accounts and zeroDataRetention (regulated) accounts must be registered locally via 'headrace pool add'.</div>
      </details>

      <div class="out" id="pool-action-out" style="display:none; margin-bottom:12px;"></div>
      <div class="pool-list" id="pool-list"></div>
    </section>

    <div class="grid-2">
      <section class="card">
        <h2>Live Routed Chat Playground (SSE + Provenance)</h2>
        <div class="controls">
          <select id="chat-model" aria-label="Chat model or virtual alias">
            <option value="auto">auto</option>
            <option value="headrace/balanced">headrace/balanced</option>
            <option value="headrace/drain_first">headrace/drain_first</option>
            <option value="headrace/quality_first">headrace/quality_first</option>
            <option value="headrace/conserve_cost">headrace/conserve_cost</option>
          </select>
          <select id="chat-class" aria-label="Optional task class override">
            <option value="">auto-infer task class</option>
            <option value="backend_implementation">backend_implementation</option>
            <option value="architecture_planning">architecture_planning</option>
            <option value="frontend_ui_design">frontend_ui_design</option>
            <option value="adversarial_code_review">adversarial_code_review</option>
            <option value="bug_triage_debugging">bug_triage_debugging</option>
            <option value="browser_e2e_qa">browser_e2e_qa</option>
            <option value="fast_indexing_grep">fast_indexing_grep</option>
          </select>
          <label class="check"><input type="checkbox" id="chat-stream" checked /> SSE Stream</label>
        </div>
        <div class="controls">
          <input id="chat-prompt" value="Explain how reset-window spillover routing prevents wasted weekly quota." aria-label="Prompt" />
          <button id="chat-send-btn">Send Routed Prompt</button>
        </div>
        <div class="hive-summary" id="chat-provenance"></div>
        <div class="out" id="chat-output">Send a prompt to test live OpenAI-compatible SSE routing, failover, and Spillover Savings recording.</div>
      </section>

      <section class="card">
        <h2>Connect Local Tools, SDKs &amp; MCP</h2>
        <div class="controls">
          <select id="connect-target" aria-label="Client integration target">
            <option value="env">Shell Env (OpenAI + Anthropic)</option>
            <option value="openai">OpenAI SDK (Node / Python)</option>
            <option value="anthropic">Anthropic Messages SDK</option>
            <option value="claude-code">Claude Code CLI</option>
            <option value="codex">Codex CLI</option>
            <option value="cursor">Cursor / OpenAI IDE</option>
            <option value="mcp">MCP Config (17 Tools)</option>
          </select>
          <button class="secondary" id="connect-copy-btn">Copy Snippet</button>
        </div>
        <div class="out" id="connect-output"></div>
      </section>
    </div>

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
        <h2>Auto-Composer (Multi-Model DAG + Persisted Runs)</h2>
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
        <div id="runs-strip" class="telemetry-strip" style="display:none; margin-top:0; margin-bottom:12px;"></div>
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
    (function () {
      let gatewayAuthToken = "";
      let gatewayAdminToken = "";
      let authRequiredMode = false;
      let poolAdminMode = "open_loopback";
      let sessionSeq = 0;
      let poolLoadSeq = 0;
      let routeSeq = 0;
      let composeSeq = 0;
      let chatSeq = 0;
      let activeChatAbort = null;
      let hiveQuerySeq = 0;
      let hiveCoordSeq = 0;
      const STATIC_VIRTUAL_MODELS = [
        "auto",
        "headrace/balanced",
        "headrace/drain_first",
        "headrace/quality_first",
        "headrace/conserve_cost",
      ];
      const DEFAULT_RESET_BY_WINDOW = {
        weekly: "3d",
        burst_5h: "4h",
        daily: "18h",
        monthly: "14d",
        credits: "30d",
      };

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

      function authHeaders(base, includeAdmin) {
        const out = Object.assign({}, base || {});
        if (gatewayAuthToken) {
          out["authorization"] = "Bearer " + gatewayAuthToken;
        }
        if (includeAdmin && gatewayAdminToken) {
          out["x-headrace-admin-token"] = gatewayAdminToken;
        }
        return out;
      }

      function updatePoolAdminControls() {
        const bar = document.getElementById("pool-admin-bar");
        const msg = document.getElementById("pool-admin-msg");
        const input = document.getElementById("admin-token-input");
        const setBtn = document.getElementById("admin-token-set-btn");
        const clearBtn = document.getElementById("admin-token-clear-btn");
        const addBox = document.getElementById("pool-add-box");
        if (poolAdminMode === "cli_only") {
          bar.style.display = "flex";
          msg.textContent = "HTTP pool admin disabled (inference authToken active without separate adminToken). Use 'headrace pool ...' or start with --admin-token-file.";
          input.style.display = "none";
          setBtn.style.display = "none";
          clearBtn.style.display = "none";
          addBox.style.display = "none";
        } else if (poolAdminMode === "admin_token") {
          bar.style.display = "flex";
          msg.textContent = gatewayAdminToken
            ? "Pool Admin unlocked (in-memory X-Headrace-Admin-Token active)."
            : "Pool Admin requires a separate X-Headrace-Admin-Token (held in page memory only).";
          input.style.display = gatewayAdminToken ? "none" : "";
          setBtn.style.display = gatewayAdminToken ? "none" : "";
          clearBtn.style.display = gatewayAdminToken ? "" : "none";
          addBox.style.display = gatewayAdminToken ? "" : "none";
        } else {
          bar.style.display = "none";
          msg.textContent = "";
          input.style.display = "none";
          setBtn.style.display = "none";
          clearBtn.style.display = "none";
          addBox.style.display = "";
        }
      }

      function showAuthBanner(msg, showUnlock) {
        const banner = document.getElementById("auth-banner");
        const msgEl = document.getElementById("auth-banner-msg");
        const unlockRow = document.getElementById("auth-unlock-row");
        msgEl.textContent = msg;
        unlockRow.style.display = showUnlock ? "flex" : "none";
        banner.style.display = "block";
      }

      function hideAuthBanner() {
        const banner = document.getElementById("auth-banner");
        document.getElementById("auth-banner-msg").textContent = "";
        document.getElementById("auth-unlock-row").style.display = "none";
        banner.style.display = "none";
      }

      function showPoolAction(text) {
        const box = document.getElementById("pool-action-out");
        box.textContent = text;
        box.style.display = "block";
      }

      function extractApiError(payload, status) {
        if (payload && typeof payload === "object") {
          if (typeof payload.error === "string") return payload.error;
          if (payload.error && typeof payload.error.message === "string") return payload.error.message;
        }
        return "Request failed (HTTP " + status + ")";
      }

      async function fetchJsonSafe(url, init, includeAdmin) {
        try {
          const opts = Object.assign({}, init || {});
          opts.headers = authHeaders(opts.headers, includeAdmin === true);
          const res = await fetch(url, opts);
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

      function handleAuthExpired(customMsg) {
        gatewayAuthToken = "";
        gatewayAdminToken = "";
        authRequiredMode = true;
        poolAdminMode = "cli_only";
        sessionSeq += 1;
        poolLoadSeq += 1;
        routeSeq += 1;
        composeSeq += 1;
        chatSeq += 1;
        hiveQuerySeq += 1;
        hiveCoordSeq += 1;
        if (activeChatAbort) {
          try { activeChatAbort.abort(); } catch {}
          activeChatAbort = null;
        }
        renderConnectSnippet();
        updatePoolAdminControls();
        const exportLink = document.getElementById("export-csv-link");
        if (exportLink) exportLink.style.display = "none";
        document.getElementById("lock-gateway-btn").style.display = "none";
        clearDashboardDataViews();
        showAuthBanner(
          customMsg || "Gateway authentication required (HTTP 401). Paste your Bearer token below to unlock (held in page memory only).",
          true
        );
      }

      function clearDashboardDataViews() {
        const authInput = document.getElementById("auth-token-input");
        if (authInput) authInput.value = "";
        const adminInput = document.getElementById("admin-token-input");
        if (adminInput) adminInput.value = "";
        for (const draftId of [
          "chat-prompt",
          "compose-goal",
          "add-acc-id",
          "add-acc-plan",
          "add-acc-models",
          "hive-query",
          "hive-post-title",
          "hive-post-files",
          "hive-post-summary",
        ]) {
          const draftEl = document.getElementById(draftId);
          if (draftEl) draftEl.value = "";
        }
        document.getElementById("kpis").replaceChildren();
        document.getElementById("pool-list").replaceChildren();
        const headroomStrip = document.getElementById("host-headroom-strip");
        headroomStrip.replaceChildren();
        headroomStrip.style.display = "none";
        const trendStrip = document.getElementById("savings-trend-strip");
        trendStrip.replaceChildren();
        trendStrip.style.display = "none";
        const runsStrip = document.getElementById("runs-strip");
        runsStrip.replaceChildren();
        runsStrip.style.display = "none";
        document.getElementById("compose-output").replaceChildren();
        document.getElementById("hive-summary").replaceChildren();
        document.getElementById("hive-coord-panel").replaceChildren();
        document.getElementById("hive-output").replaceChildren();
        const hiveActionOut = document.getElementById("hive-action-out");
        hiveActionOut.textContent = "";
        hiveActionOut.style.display = "none";
        const poolActionOut = document.getElementById("pool-action-out");
        poolActionOut.textContent = "";
        poolActionOut.style.display = "none";
        document.getElementById("hive-workspaces-list").replaceChildren();
        document.getElementById("hive-workspace").value = "default-workspace";
        const chatModelSel = document.getElementById("chat-model");
        chatModelSel.replaceChildren();
        for (const vm of STATIC_VIRTUAL_MODELS) {
          const opt = document.createElement("option");
          opt.value = vm;
          opt.textContent = vm;
          chatModelSel.append(opt);
        }
        document.getElementById("chat-provenance").replaceChildren();
        document.getElementById("chat-output").textContent = "Unlock the gateway to run live routed prompts.";
        const chatSendBtn = document.getElementById("chat-send-btn");
        if (chatSendBtn) {
          chatSendBtn.disabled = false;
          chatSendBtn.textContent = "Send Routed Prompt";
        }
        const probeBtn = document.getElementById("probe-pool-btn");
        if (probeBtn) {
          probeBtn.disabled = false;
          probeBtn.textContent = "Probe Auth & Quota";
        }
        const addBtn = document.getElementById("add-acc-btn");
        if (addBtn) {
          addBtn.disabled = false;
        }
        document.getElementById("route-output").textContent = "Unlock the gateway to simulate routing.";
      }

      function renderConnectSnippet() {
        const target = document.getElementById("connect-target").value;
        const origin = window.location.origin;
        const tokenExpr = authRequiredMode ? '$(cat "$HOME/.headrace/vault/gateway.token")' : "headrace-local";
        const keyHint = authRequiredMode ? "process.env.HEADRACE_GATEWAY_TOKEN" : '"headrace-local"';
        const snippets = {
          env: [
            "export OPENAI_BASE_URL='" + origin + "/v1'",
            'export OPENAI_API_KEY="' + tokenExpr + '"',
            "export ANTHROPIC_BASE_URL='" + origin + "'",
            'export ANTHROPIC_AUTH_TOKEN="' + tokenExpr + '"',
          ].join("\\n"),
          openai: [
            'import OpenAI from "openai";',
            "const client = new OpenAI({",
            '  baseURL: "' + origin + '/v1",',
            "  apiKey: " + keyHint + ",",
            "});",
            "const res = await client.chat.completions.create({",
            '  model: "headrace/drain_first",',
            '  messages: [{ role: "user", content: "Review this change." }],',
            "});",
          ].join("\\n"),
          anthropic: [
            'import Anthropic from "@anthropic-ai/sdk";',
            "const client = new Anthropic({",
            '  baseURL: "' + origin + '",',
            "  apiKey: " + keyHint + ",",
            "});",
            "const msg = await client.messages.create({",
            '  model: "headrace/balanced",',
            "  max_tokens: 1024,",
            '  messages: [{ role: "user", content: "Summarize test failures." }],',
            "});",
          ].join("\\n"),
          "claude-code": [
            "ANTHROPIC_BASE_URL='" + origin + "' \\\\",
            'ANTHROPIC_AUTH_TOKEN="' + tokenExpr + '" \\\\',
            "claude",
          ].join("\\n"),
          codex: [
            "OPENAI_BASE_URL='" + origin + "/v1' \\\\",
            'OPENAI_API_KEY="' + tokenExpr + '" \\\\',
            "codex -m headrace/drain_first",
          ].join("\\n"),
          cursor: [
            "Override OpenAI Base URL: " + origin + "/v1",
            "API Key: " + (authRequiredMode ? "(token from $HEADRACE_HOME/vault/gateway.token)" : "headrace-local"),
            "Custom Models: auto, headrace/balanced, headrace/drain_first, headrace/quality_first, headrace/conserve_cost",
          ].join("\\n"),
          mcp: JSON.stringify(
            {
              mcpServers: {
                headrace: Object.assign(
                  { type: "http", url: origin + "/mcp" },
                  authRequiredMode
                    ? { headers: { Authorization: "Bearer \${HEADRACE_GATEWAY_TOKEN}" } }
                    : {}
                ),
              },
            },
            null,
            2
          ),
        };
        document.getElementById("connect-output").textContent = snippets[target] || snippets.env;
      }

      async function loadPool() {
        const reqSeq = ++poolLoadSeq;
        const hadTokenAtStart = Boolean(gatewayAuthToken);
        const [poolRes, savingsRes, reservationsRes, auditRes, headroomRes, seriesRes, modelsRes, runsRes] = await Promise.all([
          fetchJsonSafe("/api/pool/status"),
          fetchJsonSafe("/api/savings"),
          fetchJsonSafe("/api/routing/reservations"),
          fetchJsonSafe("/api/savings/audit"),
          fetchJsonSafe("/api/host/headroom"),
          fetchJsonSafe("/api/savings/series?bucket=day"),
          fetchJsonSafe("/v1/models"),
          fetchJsonSafe("/api/runs"),
        ]);
        if (reqSeq !== poolLoadSeq) return false;
        const any401 = [poolRes, savingsRes, reservationsRes, auditRes, headroomRes, seriesRes, modelsRes, runsRes].some(
          (r) => r.status === 401
        );
        if (any401) {
          handleAuthExpired(
            hadTokenAtStart
              ? "Invalid gateway Bearer token (HTTP 401). Enter a valid token from vault/gateway.token."
              : "Gateway authentication is enabled. Paste your Bearer token below to unlock the local dashboard (held in page memory only)."
          );
          return false;
        }
        if (!poolRes.ok) {
          showAuthBanner(poolRes.error, authRequiredMode && !gatewayAuthToken);
          return false;
        }
        const exportLink = document.getElementById("export-csv-link");
        if (exportLink) exportLink.style.display = "";
        document.getElementById("lock-gateway-btn").style.display = gatewayAuthToken ? "" : "none";
        hideAuthBanner();
        renderConnectSnippet();

        const data = poolRes.data;
        if (Array.isArray(data.accounts) && data.accounts.length === 0) {
          showAuthBanner("No accounts are connected. Add one with 'headrace pool add' or the Add Account panel below.", false);
        }
        poolAdminMode = data.poolAdminMode || "open_loopback";
        updatePoolAdminControls();
        const canMutatePool =
          poolAdminMode === "open_loopback" ||
          (poolAdminMode === "admin_token" && Boolean(gatewayAdminToken));
        const savings = savingsRes.ok ? savingsRes.data : null;
        const reservations = reservationsRes.ok ? reservationsRes.data : null;
        const ledgerAudit = auditRes.ok ? auditRes.data : null;
        const headroom = headroomRes.ok ? headroomRes.data : null;
        const series = seriesRes.ok ? seriesRes.data : null;

        if (modelsRes.ok && Array.isArray(modelsRes.data.data)) {
          const sel = document.getElementById("chat-model");
          const prev = sel.value;
          sel.replaceChildren();
          for (const m of modelsRes.data.data) {
            const opt = document.createElement("option");
            opt.value = m.id;
            opt.textContent = m.owned_by === "headrace" ? m.id + " (smart router)" : m.id;
            sel.append(opt);
          }
          if ([...sel.options].some((o) => o.value === prev)) {
            sel.value = prev;
          }
        }

        const runsStrip = document.getElementById("runs-strip");
        runsStrip.replaceChildren();
        if (runsRes.ok && Array.isArray(runsRes.data.runs) && runsRes.data.runs.length > 0) {
          runsStrip.style.display = "flex";
          runsStrip.append(el("span", "badge memory", "RECENT DAG RUNS"));
          for (const r of runsRes.data.runs.slice(0, 4)) {
            const cls = r.status === "completed" ? "healthy" : r.status === "awaiting_approval" ? "critical" : "family";
            const approvalNote = r.pendingApprovalDigest ? " · approve=" + String(r.pendingApprovalDigest).slice(0, 10) : "";
            runsStrip.append(
              el("span", "badge " + cls, r.runId + " (" + r.status + " " + r.completedStages + "/" + r.totalStages + approvalNote + ")")
            );
          }
        } else {
          runsStrip.style.display = "none";
        }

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
          const card = el("div", "account-card");
          const row = el("div", "account-row");
          const left = el("div");
          left.append(
            el("div", "acc-title", item.account.label + " (" + item.account.id + ")"),
            el("div", "acc-sub", item.account.provider + " · " + item.account.planName + " · " + item.account.models.join(", "))
          );

          const weekly = item.windowUrgencies.find(w => w.kind === "weekly" || w.kind === "monthly" || w.kind === "credits");
          const burst = item.windowUrgencies.find(w => w.kind === "burst_5h" || w.kind === "daily");

          const mid1 = el("div");
          if (weekly) {
            const pct = Math.round(weekly.remainingFraction * 100);
            const trajNote = weekly.trajectoryState === "will_spillover" && weekly.projectedRemainingAtReset !== undefined
              ? " · proj " + Math.round(weekly.projectedRemainingAtReset * 100) + "% spillover"
              : weekly.trajectoryState === "will_exhaust_early" && weekly.projectedExhaustionHours !== null && weekly.projectedExhaustionHours !== undefined
                ? " · burns out ~" + Number(weekly.projectedExhaustionHours).toFixed(1) + "h"
                : "";
            mid1.append(el("div", "acc-sub", weekly.kind + ": " + pct + "% left · resets " + fmtHours(weekly.timeToResetMs) + " (" + weekly.paceRatio.toFixed(2) + "x)" + trajNote));
            const track = el("div", "bar-track");
            const fill = el("div", "bar-fill " + (weekly.riskLevel === "critical" || weekly.riskLevel === "high" ? "critical" : weekly.riskLevel));
            fill.style.width = pct + "%";
            track.append(fill);
            mid1.append(track);
          } else {
            mid1.append(el("div", "acc-sub", "Billing: " + item.account.billingKind + " (no rolling window)"));
          }

          const mid2 = el("div");
          if (burst) {
            const bpct = Math.round(burst.remainingFraction * 100);
            mid2.append(el("div", "acc-sub", burst.kind + ": " + bpct + "% · resets " + fmtHours(burst.timeToResetMs)));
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
          card.append(row);

          if (canMutatePool) {
            const accActions = el("div", "acc-actions");
            const isDisabled = item.account.health === "disabled";
            const toggleBtn = el("button", "secondary small", isDisabled ? "Enable" : "Pause");
            toggleBtn.addEventListener("click", () => {
              void patchAccount(item.account.id, { enabled: isDisabled }, toggleBtn);
            });
            accActions.append(toggleBtn);

            const quotaToggleBtn = el("button", "secondary small", "Set Quota");
            const quotaEditor = el("div", "quota-editor");
            const qKind = document.createElement("select");
            for (const k of ["weekly", "burst_5h", "monthly", "daily", "credits"]) {
              const opt = document.createElement("option");
              opt.value = k;
              opt.textContent = k;
              qKind.append(opt);
            }
            const qPct = document.createElement("input");
            qPct.type = "number";
            qPct.min = "0";
            qPct.max = "100";
            qPct.value = weekly ? String(Math.round(weekly.remainingFraction * 100)) : "100";
            qPct.placeholder = "% left";
            const qReset = document.createElement("input");
            qReset.type = "text";
            qReset.value = DEFAULT_RESET_BY_WINDOW[qKind.value] || "3d";
            qReset.placeholder = "Resets in (e.g. 3d, 4h30m)";
            qKind.addEventListener("change", () => {
              qReset.value = DEFAULT_RESET_BY_WINDOW[qKind.value] || "3d";
            });
            const qSave = el("button", "small", "Apply Quota");
            qSave.addEventListener("click", () => {
              const rawPct = qPct.value.trim();
              if (!rawPct) {
                showPoolAction("Provide a remaining % value in 0..100.");
                return;
              }
              const pctVal = Number(rawPct);
              if (!Number.isFinite(pctVal) || pctVal < 0 || pctVal > 100) {
                showPoolAction("Quota remaining % must be in 0..100.");
                return;
              }
              const resetsVal = qReset.value.trim();
              void patchAccount(
                item.account.id,
                {
                  quotaUpdate: Object.assign(
                    { kind: qKind.value, remainingPercent: pctVal },
                    resetsVal ? { resetsIn: resetsVal } : {}
                  ),
                },
                qSave
              );
            });
            quotaEditor.append(qKind, el("span", "acc-sub", "% left:"), qPct, el("span", "acc-sub", "resets in:"), qReset, qSave);
            quotaToggleBtn.addEventListener("click", () => {
              quotaEditor.style.display = quotaEditor.style.display === "flex" ? "none" : "flex";
            });
            accActions.append(quotaToggleBtn);

            if (item.account.health !== "healthy" && item.account.health !== "disabled") {
              const resetBtn = el("button", "secondary small", "Reset Health");
              resetBtn.addEventListener("click", () => {
                void patchAccount(item.account.id, { resetHealth: true }, resetBtn);
              });
              accActions.append(resetBtn);
            }

            let removeArmed = false;
            let removeTimer = null;
            const removeBtn = el("button", "danger small", "Remove");
            removeBtn.addEventListener("click", () => {
              if (!removeArmed) {
                removeArmed = true;
                removeBtn.textContent = "Confirm Remove";
                removeTimer = setTimeout(() => {
                  removeTimer = null;
                  removeArmed = false;
                  removeBtn.textContent = "Remove";
                }, 4000);
                return;
              }
              if (removeTimer !== null) {
                clearTimeout(removeTimer);
                removeTimer = null;
              }
              removeArmed = false;
              void deleteAccount(item.account.id, removeBtn);
            });
            accActions.append(removeBtn);

            card.append(accActions, quotaEditor);
          }
          list.append(card);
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

      async function addPoolAccount() {
        const reqSession = sessionSeq;
        const btn = document.getElementById("add-acc-btn");
        const id = document.getElementById("add-acc-id").value.trim();
        const provider = document.getElementById("add-acc-provider").value;
        const adapterKind = document.getElementById("add-acc-adapter").value;
        const billingKind = document.getElementById("add-acc-billing").value;
        const planName = document.getElementById("add-acc-plan").value.trim() || undefined;
        const modelsRaw = document.getElementById("add-acc-models").value.trim();
        const models = modelsRaw.split(",").map(s => s.trim()).filter(Boolean);
        if (!id || models.length === 0) {
          showPoolAction("Provide Account ID and at least one model ID.");
          return;
        }
        const payload = { id, provider, adapterKind, billingKind, models };
        if (planName) payload.planName = planName;

        btn.disabled = true;
        try {
          const res = await fetchJsonSafe(
            "/api/pool/accounts",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            },
            true
          );
          if (reqSession !== sessionSeq) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
          if (!res.ok) {
            showPoolAction("Add account error: " + res.error);
            return;
          }
          document.getElementById("add-acc-id").value = "";
          document.getElementById("add-acc-plan").value = "";
          document.getElementById("add-acc-models").value = "";
          showPoolAction("Added " + res.data.account.id + " (" + res.data.account.adapterKind + ")");
          await Promise.all([loadPool(), runRoute(), runCompose()]);
        } finally {
          if (reqSession === sessionSeq) {
            btn.disabled = false;
          }
        }
      }

      async function patchAccount(accountId, body, triggerBtn) {
        const reqSession = sessionSeq;
        if (triggerBtn) triggerBtn.disabled = true;
        try {
          const res = await fetchJsonSafe(
            "/api/pool/accounts/" + encodeURIComponent(accountId),
            {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
            true
          );
          if (reqSession !== sessionSeq) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
          if (!res.ok) {
            showPoolAction("Update '" + accountId + "' error: " + res.error);
            return;
          }
          showPoolAction("Updated '" + accountId + "' (health=" + res.data.account.health + ", spilloverUrgency=" + Number(res.data.spilloverUrgency || 0).toFixed(2) + ")");
          await Promise.all([loadPool(), runRoute(), runCompose()]);
        } finally {
          if (triggerBtn && reqSession === sessionSeq) triggerBtn.disabled = false;
        }
      }

      async function deleteAccount(accountId, triggerBtn) {
        const reqSession = sessionSeq;
        if (triggerBtn) triggerBtn.disabled = true;
        try {
          const res = await fetchJsonSafe(
            "/api/pool/accounts/" + encodeURIComponent(accountId),
            { method: "DELETE" },
            true
          );
          if (reqSession !== sessionSeq) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
          if (!res.ok) {
            showPoolAction("Remove '" + accountId + "' error: " + res.error);
            return;
          }
          showPoolAction("Removed account '" + accountId + "' (" + res.data.totalAccounts + " remaining).");
          await Promise.all([loadPool(), runRoute(), runCompose()]);
        } finally {
          if (triggerBtn && reqSession === sessionSeq) triggerBtn.disabled = false;
        }
      }

      async function sendPlaygroundChat() {
        const btn = document.getElementById("chat-send-btn");
        const model = document.getElementById("chat-model").value;
        const taskClass = document.getElementById("chat-class").value;
        const stream = document.getElementById("chat-stream").checked;
        const prompt = document.getElementById("chat-prompt").value.trim();
        const provEl = document.getElementById("chat-provenance");
        const outEl = document.getElementById("chat-output");
        if (!prompt) {
          outEl.textContent = "Enter a prompt first.";
          return;
        }
        if (activeChatAbort) {
          try { activeChatAbort.abort(); } catch {}
          activeChatAbort = null;
        }
        const controller = new AbortController();
        activeChatAbort = controller;
        const reqChatSeq = ++chatSeq;
        const reqSession = sessionSeq;
        const isStillCurrent = () => reqChatSeq === chatSeq && reqSession === sessionSeq;

        btn.disabled = true;
        btn.textContent = "Routing...";
        provEl.replaceChildren();
        outEl.textContent = "";
        try {
          const headers = authHeaders({ "content-type": "application/json" });
          if (taskClass) headers["x-headrace-task-class"] = taskClass;
          const res = await fetch("/v1/chat/completions", {
            method: "POST",
            headers,
            signal: controller.signal,
            body: JSON.stringify({
              model,
              stream,
              messages: [{ role: "user", content: prompt }],
            }),
          });
          if (!isStillCurrent()) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
          const acc = res.headers.get("x-headrace-account");
          const mod = res.headers.get("x-headrace-model");
          const pre = res.headers.get("x-headrace-preset");
          const cls = res.headers.get("x-headrace-task-class");
          const scr = res.headers.get("x-headrace-score");
          const urg = res.headers.get("x-headrace-spillover-urgency");
          if (acc) provEl.append(el("span", "badge healthy", "account: " + acc));
          if (mod) provEl.append(el("span", "badge family", "model: " + mod));
          if (pre) provEl.append(el("span", "badge memory", "preset: " + pre));
          if (cls) provEl.append(el("span", "badge family", "class: " + cls));
          if (scr) provEl.append(el("span", "badge family", "score: " + scr));
          if (urg) provEl.append(el("span", "badge critical", "spillover: " + urg));

          if (!res.ok) {
            const errBody = await res.json().catch(() => null);
            if (!isStillCurrent()) return;
            outEl.textContent = extractApiError(errBody, res.status);
            return;
          }

          if (!stream) {
            const data = await res.json();
            if (!isStillCurrent()) return;
            const text = data && data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : "";
            outEl.textContent = text || "(empty response)";
          } else {
            if (!res.body) {
              outEl.textContent = "(streaming body unavailable)";
            } else {
              const reader = res.body.getReader();
              const decoder = new TextDecoder();
              let buf = "";
              let text = "";
              let currentEvent = "";
              let streamErrorMsg = "";
              const processSseLine = (rawLine) => {
                if (!isStillCurrent()) return;
                const line = rawLine.trim();
                if (!line) {
                  currentEvent = "";
                  return;
                }
                if (line.startsWith("event:")) {
                  currentEvent = line.slice(6).trim();
                  return;
                }
                if (!line.startsWith("data:")) return;
                const payload = line.slice(5).trim();
                if (!payload || payload === "[DONE]") return;
                let chunk;
                try {
                  chunk = JSON.parse(payload);
                } catch {
                  if (currentEvent === "error") {
                    streamErrorMsg = payload;
                    outEl.textContent = (text ? text + "\\n\\n" : "") + "[Stream error] " + streamErrorMsg;
                  }
                  return;
                }
                if (currentEvent === "error" || (chunk && (chunk.type === "error" || chunk.error))) {
                  const errDetail =
                    chunk && chunk.error
                      ? typeof chunk.error === "string"
                        ? chunk.error
                        : chunk.error.message || JSON.stringify(chunk.error)
                      : payload;
                  streamErrorMsg = String(errDetail || "Stream interrupted.");
                  outEl.textContent = (text ? text + "\\n\\n" : "") + "[Stream error] " + streamErrorMsg;
                  return;
                }
                const delta = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta ? chunk.choices[0].delta.content : "";
                if (typeof delta === "string" && delta) {
                  text += delta;
                  outEl.textContent = text;
                }
              };
              try {
                while (true) {
                  const { value, done } = await reader.read();
                  if (done || !isStillCurrent()) break;
                  buf += decoder.decode(value, { stream: true });
                  const lines = buf.split("\\n");
                  buf = lines.pop() || "";
                  for (const rawLine of lines) processSseLine(rawLine);
                }
                if (isStillCurrent()) {
                  buf += decoder.decode();
                  if (buf.trim()) processSseLine(buf);
                  if (!text && !streamErrorMsg) outEl.textContent = "(stream completed with empty text)";
                }
              } finally {
                try { await reader.cancel(); } catch {}
              }
            }
          }
          if (isStillCurrent()) {
            await loadPool();
          }
        } catch (err) {
          if (!isStillCurrent()) return;
          if (err && err.name === "AbortError") return;
          outEl.textContent = "Chat request failed: " + (err && err.message ? err.message : String(err));
        } finally {
          if (activeChatAbort === controller) {
            activeChatAbort = null;
          }
          if (isStillCurrent()) {
            btn.disabled = false;
            btn.textContent = "Send Routed Prompt";
          }
        }
      }

      async function runRoute() {
        const reqSeq = ++routeSeq;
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
        if (reqSeq !== routeSeq) return;
        if (res.status === 401) {
          handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
          return;
        }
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
        const reqSeq = ++composeSeq;
        const goal = document.getElementById("compose-goal").value;
        const packId = document.getElementById("compose-pack").value || undefined;
        const res = await fetchJsonSafe("/api/compose", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ goal, packId }),
        });
        if (reqSeq !== composeSeq) return;
        if (res.status === 401) {
          handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
          return;
        }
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
        if (res.status === 401) {
          handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
          return;
        }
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
        const reqSession = sessionSeq;
        const payload = { workspaceId, recordId, maxTrustTier: maxTrustTier || "private" };
        if (toMemory) payload.targetScope = "memory";
        const res = await fetchJsonSafe("/v1/hive/blackboard/promote", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (reqSession !== sessionSeq) return;
        if (res.status === 401) {
          handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
          return;
        }
        if (!res.ok) {
          showHiveAction("Promote error: " + res.error);
          return;
        }
        const data = res.data;
        showHiveAction("Promoted " + data.record.id + " -> " + data.record.scope + ":" + data.record.kind + " (" + data.record.verificationStatus + ")");
        await Promise.all([loadPool(), runHiveQuery()]);
      }

      async function rejectHiveRecord(workspaceId, recordId, maxTrustTier) {
        const reqSession = sessionSeq;
        const res = await fetchJsonSafe("/v1/hive/blackboard/reject", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ workspaceId, recordId, maxTrustTier: maxTrustTier || "private", reason: "Rejected via dashboard" }),
        });
        if (reqSession !== sessionSeq) return;
        if (res.status === 401) {
          handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
          return;
        }
        if (!res.ok) {
          showHiveAction("Reject error: " + res.error);
          return;
        }
        const data = res.data;
        showHiveAction("Rejected " + data.record.id + " (status=" + data.record.status + ")");
        await Promise.all([loadPool(), runHiveQuery()]);
      }

      async function postHiveRecord() {
        const reqSession = sessionSeq;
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
        if (reqSession !== sessionSeq) return;
        if (res.status === 401) {
          handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
          return;
        }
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
        const reqSession = sessionSeq;
        const workspaceId = currentHiveWorkspace();
        const res = await fetchJsonSafe("/v1/hive/consolidate", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ workspaceId, mode: "auto" }),
        });
        if (reqSession !== sessionSeq) return;
        if (res.status === 401) {
          handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
          return;
        }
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
        const reqSession = sessionSeq;
        const workspaceId = currentHiveWorkspace();
        const goal = document.getElementById("hive-query").value.trim() || undefined;
        const maxTrustTier = document.getElementById("hive-trust").value;
        const res = await fetchJsonSafe("/v1/hive/handoff", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ workspaceId, goal, maxTrustTier }),
        });
        if (reqSession !== sessionSeq) return;
        if (res.status === 401) {
          handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
          return;
        }
        if (!res.ok) {
          showHiveAction("Handoff error: " + res.error);
          return;
        }
        showHiveAction(res.data.resumePrompt);
      }

      async function loadHiveCoordination(workspaceId, maxTrustTier, includeQuarantined) {
        const reqSeq = ++hiveCoordSeq;
        const reqSession = sessionSeq;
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
          if (reqSeq !== hiveCoordSeq || reqSession !== sessionSeq) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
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
        if (reqSeq !== hiveCoordSeq || reqSession !== sessionSeq) return;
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
        const reqSession = sessionSeq;
        const res = await fetchJsonSafe("/v1/hive/leases/release", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ workspaceId, leaseId, force: true }),
        });
        if (reqSession !== sessionSeq) return;
        if (res.status === 401) {
          handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
          return;
        }
        if (!res.ok) {
          showHiveAction("Release lease error: " + res.error);
          return;
        }
        showHiveAction("Released lease " + leaseId);
        await runHiveQuery();
      }

      async function runPoolProbe() {
        const reqSession = sessionSeq;
        const btn = document.getElementById("probe-pool-btn");
        btn.disabled = true;
        btn.textContent = "Probing...";
        try {
          const res = await fetchJsonSafe("/api/auth/probe", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({}),
          });
          if (reqSession !== sessionSeq) return;
          if (res.status === 401) {
            handleAuthExpired("Pool probe failed (HTTP 401). Unlock the gateway again.");
            return;
          }
          if (!res.ok) {
            showAuthBanner("Pool probe failed: " + res.error, authRequiredMode && !gatewayAuthToken);
            return;
          }
          await loadPool();
        } finally {
          if (reqSession === sessionSeq) {
            btn.disabled = false;
            btn.textContent = "Probe Auth & Quota";
          }
        }
      }

      async function downloadSavingsCsv(ev) {
        ev.preventDefault();
        const reqSession = sessionSeq;
        try {
          const res = await fetch("/api/savings/export?format=csv", {
            headers: authHeaders({ accept: "text/csv, application/json" }),
          });
          if (reqSession !== sessionSeq) return;
          if (res.status === 401) {
            handleAuthExpired("Savings CSV export failed (HTTP 401). Unlock the gateway again.");
            return;
          }
          if (!res.ok) {
            let errMsg = "Savings CSV export failed (HTTP " + res.status + ").";
            try {
              const data = await res.json();
              if (data && data.error) {
                errMsg = typeof data.error === "string" ? data.error : (data.error.message || errMsg);
              }
            } catch {}
            showAuthBanner(errMsg, authRequiredMode && !gatewayAuthToken);
            return;
          }
          const blob = await res.blob();
          if (reqSession !== sessionSeq) return;
          const blobUrl = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = blobUrl;
          a.download = "headrace-spillover-ledger.csv";
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
        } catch (err) {
          if (reqSession !== sessionSeq) return;
          showAuthBanner("Savings CSV export error: " + (err && err.message ? err.message : String(err)), authRequiredMode && !gatewayAuthToken);
        }
      }

      async function unlockWithToken() {
        const input = document.getElementById("auth-token-input");
        const supplied = input.value.trim();
        if (!supplied) {
          showAuthBanner("Paste a non-empty Bearer token from $HEADRACE_HOME/vault/gateway.token.", true);
          return;
        }
        gatewayAuthToken = supplied;
        input.value = "";
        const ok = await loadPool();
        if (ok) {
          await Promise.all([runRoute(), runCompose(), runHiveQuery()]);
        } else if (gatewayAuthToken === supplied) {
          gatewayAuthToken = "";
          if (authRequiredMode) {
            document.getElementById("auth-unlock-row").style.display = "flex";
          }
        }
      }

      function setAdminTokenFromInput() {
        const input = document.getElementById("admin-token-input");
        const supplied = input.value.trim();
        if (!supplied) {
          showPoolAction("Paste a non-empty X-Headrace-Admin-Token to unlock pool administration.");
          return;
        }
        gatewayAdminToken = supplied;
        input.value = "";
        updatePoolAdminControls();
        void loadPool();
      }

      function clearAdminToken() {
        gatewayAdminToken = "";
        const adminInput = document.getElementById("admin-token-input");
        if (adminInput) adminInput.value = "";
        updatePoolAdminControls();
        void loadPool();
      }

      function lockDashboard() {
        gatewayAuthToken = "";
        gatewayAdminToken = "";
        sessionSeq += 1;
        poolLoadSeq += 1;
        routeSeq += 1;
        composeSeq += 1;
        chatSeq += 1;
        hiveQuerySeq += 1;
        hiveCoordSeq += 1;
        if (activeChatAbort) {
          try { activeChatAbort.abort(); } catch {}
          activeChatAbort = null;
        }
        poolAdminMode = "cli_only";
        updatePoolAdminControls();
        const exportLink = document.getElementById("export-csv-link");
        if (exportLink) exportLink.style.display = "none";
        document.getElementById("lock-gateway-btn").style.display = "none";
        clearDashboardDataViews();
        showAuthBanner("Dashboard locked. Paste your Bearer token to unlock again.", true);
      }

      document.getElementById("add-acc-provider").addEventListener("change", (ev) => {
        const p = ev.target.value;
        const adapterSel = document.getElementById("add-acc-adapter");
        adapterSel.value = p === "anthropic" ? "claude_cli" : p === "google" ? "gemini_cli" : p === "openai" ? "codex_cli" : "mock";
      });

      document.getElementById("auth-unlock-btn").addEventListener("click", () => { void unlockWithToken(); });
      document.getElementById("auth-token-input").addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          void unlockWithToken();
        }
      });
      document.getElementById("admin-token-set-btn").addEventListener("click", setAdminTokenFromInput);
      document.getElementById("admin-token-clear-btn").addEventListener("click", clearAdminToken);
      document.getElementById("admin-token-input").addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          setAdminTokenFromInput();
        }
      });
      document.getElementById("lock-gateway-btn").addEventListener("click", lockDashboard);
      document.getElementById("add-acc-btn").addEventListener("click", () => { void addPoolAccount(); });
      document.getElementById("chat-send-btn").addEventListener("click", () => { void sendPlaygroundChat(); });
      document.getElementById("connect-target").addEventListener("change", renderConnectSnippet);
      document.getElementById("connect-copy-btn").addEventListener("click", () => {
        const txt = document.getElementById("connect-output").textContent || "";
        const btn = document.getElementById("connect-copy-btn");
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt).then(() => {
            btn.textContent = "Copied!";
            setTimeout(() => { btn.textContent = "Copy Snippet"; }, 1500);
          }).catch(() => {
            btn.textContent = "Select & Copy";
          });
        }
      });
      document.getElementById("export-csv-link").addEventListener("click", (ev) => { void downloadSavingsCsv(ev); });
      document.getElementById("probe-pool-btn").addEventListener("click", () => { void runPoolProbe(); });
      document.getElementById("route-btn").addEventListener("click", () => { void runRoute(); });
      document.getElementById("compose-btn").addEventListener("click", () => { void runCompose(); });
      document.getElementById("hive-search-btn").addEventListener("click", () => { void runHiveQuery(); });
      document.getElementById("hive-post-btn").addEventListener("click", () => { void postHiveRecord(); });
      document.getElementById("hive-consolidate-btn").addEventListener("click", () => { void runHiveConsolidate(); });
      document.getElementById("hive-handoff-btn").addEventListener("click", () => { void runHiveHandoff(); });

      renderConnectSnippet();
      loadPool()
        .then((ok) => {
          if (ok) return Promise.all([runRoute(), runCompose(), runHiveQuery()]);
        })
        .catch((err) => {
          showAuthBanner("Dashboard initialization failed: " + (err && err.message ? err.message : String(err)), false);
        });
    })();
  </script>
</body>
</html>`;
}
