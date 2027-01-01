import { HEADRACE_VERSION } from "@headrace/core";
import {
  renderAlertsBannerHtml,
  renderAlertsCardHtml,
  renderAlertsScriptJs,
  renderAlertsStylesCss,
} from "./dashboardAlerts.js";
import {
  renderArenaCardHtml,
  renderArenaQuickPanelHtml,
  renderArenaQuickTabHtml,
  renderArenaScriptJs,
} from "./dashboardArena.js";
import {
  renderBatchScriptJs,
  renderBatchSectionHtml,
  renderBatchStylesCss,
} from "./dashboardBatch.js";
import {
  renderCalibrationCardHtml,
  renderCalibrationScriptJs,
  renderCalibrationStylesCss,
} from "./dashboardCalibration.js";
import {
  renderCatalogScriptJs,
  renderCatalogSectionHtml,
  renderCatalogStylesCss,
} from "./dashboardCatalog.js";
import { renderCostsScriptJs, renderCostsStylesCss } from "./dashboardCosts.js";
import {
  renderDebateControlsHtml,
  renderDebateScriptJs,
  renderDebateStylesCss,
} from "./dashboardDebate.js";
import {
  renderDrillScriptJs,
  renderDrillSectionHtml,
  renderDrillStylesCss,
} from "./dashboardDrill.js";
import {
  renderEfficiencyScriptJs,
  renderEfficiencySectionHtml,
  renderEfficiencyStylesCss,
} from "./dashboardEfficiency.js";
import {
  renderForecastScriptJs,
  renderForecastSectionHtml,
  renderForecastStylesCss,
} from "./dashboardForecast.js";
import {
  renderGuardrailsCardHtml,
  renderGuardrailsScriptJs,
  renderGuardrailsStylesCss,
} from "./dashboardGuardrails.js";
import {
  renderHandoffModalHtml,
  renderHandoffScriptJs,
  renderHandoffStylesCss,
} from "./dashboardHandoff.js";
import {
  renderHistoryCardHtml,
  renderHistoryScriptJs,
  renderHistoryStylesCss,
} from "./dashboardHistory.js";
import {
  renderNotificationsScriptJs,
  renderNotificationsSectionHtml,
  renderNotificationsStylesCss,
} from "./dashboardNotifications.js";
import {
  renderProfilesScriptJs,
  renderProfilesStylesCss,
  renderQaRouteProfileSelectHtml,
  renderRouteProfilePickerHtml,
} from "./dashboardProfiles.js";
import {
  renderRecipesPickerHtml,
  renderRecipesScriptJs,
  renderRecipesStylesCss,
} from "./dashboardRecipes.js";
import {
  renderReplayModalHtml,
  renderReplayScriptJs,
  renderReplayStylesCss,
  renderSwarmReplayTriggerHtml,
} from "./dashboardReplay.js";
import {
  renderReportScriptJs,
  renderReportSectionHtml,
  renderReportStylesCss,
} from "./dashboardReport.js";
import {
  renderSchedulerScriptJs,
  renderSchedulerSectionHtml,
  renderSchedulerStylesCss,
} from "./dashboardScheduler.js";
import {
  renderSessionsFilterBarHtml,
  renderSessionsScriptJs,
  renderSessionsStylesCss,
} from "./dashboardSessions.js";
import {
  renderUsageReposScriptJs,
  renderUsageReposSectionHtml,
  renderUsageReposStylesCss,
} from "./dashboardUsageRepos.js";
import {
  renderWorkspacesScriptJs,
  renderWorkspacesSectionHtml,
  renderWorkspacesStylesCss,
} from "./dashboardWorkspaces.js";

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
    .hive-search-controls { flex-wrap: wrap; }
    #hive-query { flex: 1 1 320px; min-width: 240px; }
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
    .cockpit-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
      gap: 12px;
    }
    .sub-card {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 13px 15px;
      display: grid;
      gap: 8px;
      align-content: start;
    }
    .dual-pool-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 8px;
      margin-top: 4px;
    }
    .pool-bucket {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
      display: grid;
      gap: 6px;
    }
    .pool-bucket-title {
      font-size: 11px;
      font-family: var(--mono);
      font-weight: 700;
      color: var(--accent);
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .bar-fill.healthy { background: var(--green); }
    .badge.muted-badge { color: var(--muted); border-color: rgba(139,155,180,0.3); }
    .infra-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    .data-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      font-family: var(--mono);
    }
    .data-table th, .data-table td {
      text-align: left;
      padding: 7px 8px;
      border-bottom: 1px solid rgba(38, 49, 71, 0.7);
    }
    .data-table th {
      color: var(--muted);
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .data-table td.num, .data-table th.num { text-align: right; }
    .worker-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 12px;
      margin-top: 12px;
    }
    .worker-card {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      display: grid;
      gap: 8px;
      align-content: start;
    }
    .worker-out {
      background: #090c12;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
      font-family: var(--mono);
      font-size: 11px;
      white-space: pre-wrap;
      max-height: 150px;
      overflow-y: auto;
    }
    .session-item {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 9px 11px;
      display: grid;
      gap: 4px;
      margin-bottom: 8px;
    }
    .chip-btn {
      cursor: pointer;
      background: #0e131d;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 3px 8px;
      font-size: 11px;
      font-family: var(--mono);
      font-weight: 600;
    }
    .cockpit-toolbar {
      border-bottom: 1px solid var(--border);
      background: rgba(14, 19, 29, 0.94);
      padding: 10px 28px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .toolbar-group {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .profiles-strip {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .profile-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 7px;
      border-radius: 7px;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .toolbar-hint {
      width: 100%;
      padding: 7px 11px;
      border-radius: 8px;
      background: rgba(251, 191, 36, 0.1);
      border: 1px solid rgba(251, 191, 36, 0.35);
      color: var(--amber);
      font-family: var(--mono);
      font-size: 12px;
    }
    .shortcuts-help-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      padding: 10px 14px;
      border-radius: 10px;
      background: #0e131d;
      border: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 12px;
      color: var(--muted);
    }
    .kbd {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 5px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--text);
      font-family: var(--mono);
      font-size: 11px;
      font-weight: 700;
    }
    .qa-drawer {
      background: var(--surface);
      border: 1px solid rgba(56, 189, 248, 0.45);
      border-radius: 12px;
      padding: 16px 18px;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.35);
    }
    .qa-drawer-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 12px;
    }
    .qa-tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    button.qa-tab-active {
      background: var(--accent);
      color: #06121f;
      border: 1px solid var(--accent);
      font-weight: 700;
    }
    .badge.plan-tone-0 { color: #38bdf8; border-color: rgba(56,189,248,0.45); background: rgba(56,189,248,0.1); }
    .badge.plan-tone-1 { color: #34d399; border-color: rgba(52,211,153,0.45); background: rgba(52,211,153,0.1); }
    .badge.plan-tone-2 { color: #a78bfa; border-color: rgba(167,139,250,0.45); background: rgba(167,139,250,0.1); }
    .badge.plan-tone-3 { color: #fbbf24; border-color: rgba(251,191,36,0.45); background: rgba(251,191,36,0.1); }
    .badge.plan-tone-4 { color: #f472b6; border-color: rgba(244,114,182,0.45); background: rgba(244,114,182,0.1); }
    .badge.plan-tone-5 { color: #2dd4bf; border-color: rgba(45,212,191,0.45); background: rgba(45,212,191,0.1); }
    .badge.runway-surplus { color: #fbbf24; border-color: rgba(251,191,36,0.5); background: rgba(251,191,36,0.12); }
    .runway-list {
      display: grid;
      gap: 8px;
    }
    .runway-row {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 10px 12px;
      display: grid;
      gap: 5px;
    }
    .runway-action {
      font-size: 12px;
      color: var(--text);
    }
    .runway-action-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
    }
    .table-scroll {
      width: 100%;
      overflow-x: auto;
    }
    @media (max-width: 720px) {
      header { padding: 12px 14px; }
      .cockpit-toolbar { padding: 10px 14px; gap: 8px; }
      main { padding: 14px 14px 44px; gap: 14px; }
      .card { padding: 14px; }
      .grid-2, .cockpit-grid, .dual-pool-grid, .worker-grid, .kpis { grid-template-columns: 1fr; }
      .account-row { grid-template-columns: 1fr; }
      .qa-drawer-head { flex-direction: column; align-items: flex-start; }
      .controls input[type="text"],
      .controls input[type="password"],
      .controls input:not([type]),
      .controls select {
        min-width: 0;
        width: 100%;
      }
      #hive-query {
        flex: 1 1 100%;
        min-width: 0;
        width: 100%;
      }
      .table-scroll {
        overflow-x: auto;
        -webkit-overflow-scrolling: touch;
      }
      .data-table { min-width: 520px; }
    }
    ${renderAlertsStylesCss()}
    ${renderHistoryStylesCss()}
    ${renderHandoffStylesCss()}
    ${renderCostsStylesCss()}
    ${renderDebateStylesCss()}
    ${renderUsageReposStylesCss()}
    ${renderCalibrationStylesCss()}
    ${renderRecipesStylesCss()}
    ${renderGuardrailsStylesCss()}
    ${renderReplayStylesCss()}
    ${renderSessionsStylesCss()}
    ${renderEfficiencyStylesCss()}
    ${renderProfilesStylesCss()}
    ${renderForecastStylesCss()}
    ${renderSchedulerStylesCss()}
    ${renderCatalogStylesCss()}
    ${renderWorkspacesStylesCss()}
    ${renderBatchStylesCss()}
    ${renderNotificationsStylesCss()}
    ${renderDrillStylesCss()}
    ${renderReportStylesCss()}
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <h1>Headrace</h1>
      <span>Model &amp; Subscription Orchestration Control Plane · Multi-Model Swarms &amp; Hive Memory</span>
    </div>
    <div class="header-right">
      <div class="pill" id="endpoint-pill">v${HEADRACE_VERSION} · OpenAI + Anthropic SSE · 26-Tool MCP · History · Handoff · Arena · Alerts · Swarms SSE · Telemetry</div>
      <button class="secondary small" id="lock-gateway-btn" style="display:none;">Lock Session</button>
    </div>
  </header>

  <nav class="cockpit-toolbar" id="cockpit-toolbar" aria-label="Cockpit Utility and Quick Navigation">
    <div class="toolbar-group">
      <span class="badge muted-badge" id="autosync-pill">Auto-Sync: checking...</span>
      <div class="profiles-strip" id="active-profiles-strip"></div>
    </div>
    <div class="toolbar-group">
      <button class="small" id="top-sync-now-btn" title="Sync local subscriptions into reservoir pool (S)">Sync Local Now</button>
      <button class="secondary small" id="quick-action-open-btn" title="Toggle Quick-Action Drawer (K or Cmd/Ctrl+K)">Quick Action (K)</button>
      <button class="chip-btn" id="jump-telemetry-btn" title="Jump to Live Telemetry (1)">1 Telemetry</button>
      <button class="chip-btn" id="jump-usage-btn" title="Jump to Usage &amp; Runway (2)">2 Usage</button>
      <button class="chip-btn" id="jump-swarm-btn" title="Jump to Swarm Mission Control (3)">3 Swarms</button>
      <button class="chip-btn" id="jump-pool-btn" title="Jump to Reservoir Pool (4)">4 Pool</button>
      <button class="chip-btn" id="jump-hive-btn" title="Jump to Hive Memory (5)">5 Hive</button>
      <button class="chip-btn" id="jump-arena-btn" title="Jump to Cross-Model Arena (6)">6 Arena</button>
      <button class="chip-btn" id="jump-alerts-btn" title="Jump to Quota Alerts (7)">7 Alerts</button>
      <button class="chip-btn" id="jump-history-btn" title="Jump to Telemetry History &amp; ROI (8)">8 History</button>
      <button class="chip-btn" id="jump-calibration-btn" title="Jump to Empirical Auto-Calibration (9)">9 Calibrate</button>
      <button class="chip-btn" id="jump-guardrails-btn" title="Jump to Autonomous Quota &amp; Spend Guardrails (0)">0 Guardrails</button>
      <button class="secondary small" id="shortcuts-help-btn" title="Toggle Keyboard Shortcuts (?)">?</button>
    </div>
    <div class="toolbar-hint" id="toolbar-hint" style="display:none;"></div>
  </nav>

  <main>
    <div class="shortcuts-help-bar" id="shortcuts-help-bar" style="display:none;">
      <span><span class="kbd">K</span> / <span class="kbd">Cmd+K</span> Quick Action</span>
      <span><span class="kbd">R</span> Refresh All</span>
      <span><span class="kbd">S</span> Sync Local Now</span>
      <span><span class="kbd">1</span>–<span class="kbd">0</span> Jump Sections</span>
      <span><span class="kbd">?</span> Shortcuts</span>
      <span><span class="kbd">Esc</span> Close Drawer</span>
    </div>

    <section class="qa-drawer" id="quick-action-drawer" style="display:none;" aria-label="Quick-Action Drawer">
      <div class="qa-drawer-head">
        <div class="qa-tabs">
          <button class="small qa-tab-active" id="qa-tab-ask">Ask</button>
          <button class="secondary small" id="qa-tab-route">Route</button>
          <button class="secondary small" id="qa-tab-swarm">Swarm</button>
          ${renderArenaQuickTabHtml()}
        </div>
        <button class="secondary small" id="qa-close-btn">Close (Esc)</button>
      </div>

      <div id="qa-panel-ask">
        <div class="controls" style="margin-bottom:8px;">
          <select id="qa-ask-model" aria-label="Quick Ask model or preset">
            <option value="auto">auto</option>
            <option value="headrace/balanced">headrace/balanced</option>
            <option value="headrace/drain_first">headrace/drain_first</option>
            <option value="headrace/quality_first">headrace/quality_first</option>
            <option value="headrace/conserve_cost">headrace/conserve_cost</option>
          </select>
          <input id="qa-ask-prompt" type="text" placeholder="Ask any model/preset in your pool (Enter to send)..." aria-label="Quick Ask Prompt" />
          <button id="qa-ask-send-btn">Run Ask</button>
        </div>
        <div class="hive-summary" id="qa-ask-provenance" style="margin-bottom:8px;"></div>
        <div class="out" id="qa-ask-output" style="display:none; max-height:220px; overflow-y:auto;"></div>
      </div>

      <div id="qa-panel-route" style="display:none;">
        <div class="controls" style="margin-bottom:8px;">
          ${renderQaRouteProfileSelectHtml()}
          <select id="qa-route-class" aria-label="Quick Route task class">
            <option value="backend_implementation">backend_implementation</option>
            <option value="architecture_planning">architecture_planning</option>
            <option value="frontend_ui_design">frontend_ui_design</option>
            <option value="adversarial_code_review">adversarial_code_review</option>
            <option value="bug_triage_debugging">bug_triage_debugging</option>
            <option value="browser_e2e_qa">browser_e2e_qa</option>
            <option value="mobile_qa">mobile_qa</option>
            <option value="multimodal_creative_review">multimodal_creative_review</option>
            <option value="copy_and_scriptwriting">copy_and_scriptwriting</option>
            <option value="quant_math_modeling">quant_math_modeling</option>
            <option value="fast_indexing_grep">fast_indexing_grep</option>
          </select>
          <select id="qa-route-preset" aria-label="Quick Route preset">
            <option value="balanced">balanced</option>
            <option value="drain_first">drain_first</option>
            <option value="quality_first">quality_first</option>
            <option value="conserve_cost">conserve_cost</option>
          </select>
          <select id="qa-route-weight" aria-label="Quick Route weight">
            <option value="light">light</option>
            <option value="medium" selected>medium</option>
            <option value="heavy">heavy</option>
          </select>
          <button id="qa-route-run-btn">Explain Route</button>
        </div>
        <div class="out" id="qa-route-output" style="display:none; max-height:200px; overflow-y:auto;"></div>
      </div>

      <div id="qa-panel-swarm" style="display:none;">
        <div class="controls" style="margin-bottom:8px;">
          <input id="qa-swarm-goal" type="text" placeholder="Quick Swarm goal (launches live SSE in Mission Control)..." aria-label="Quick Swarm Goal" />
          <select id="qa-swarm-topology" aria-label="Quick Swarm Topology">
            <option value="fanout">fanout</option>
            <option value="debate">debate</option>
            <option value="dag">dag</option>
            <option value="pipeline">pipeline</option>
          </select>
          <label class="check"><input type="checkbox" id="qa-swarm-dry-run" /> Dry Run</label>
          <button id="qa-swarm-launch-btn">Launch Swarm</button>
        </div>
        <div class="out" id="qa-swarm-output" style="display:none; max-height:160px; overflow-y:auto;"></div>
      </div>
      ${renderArenaQuickPanelHtml()}
    </section>
    <div class="banner" id="auth-banner">
      <div id="auth-banner-msg"></div>
      <div class="auth-unlock-row" id="auth-unlock-row">
        <input type="password" id="auth-token-input" autocomplete="off" placeholder="Paste Bearer token from $HEADRACE_HOME/vault/gateway-auth.token or gateway.token (held in memory only)" aria-label="Gateway Bearer Token" />
        <button class="small" id="auth-unlock-btn">Unlock Dashboard</button>
      </div>
    </div>
    ${renderAlertsBannerHtml()}

    <section class="card" id="infra-card">
      <div class="dag-head" style="margin-bottom:10px;">
        <h2 style="margin:0;">Cross-Harness Infrastructure Health</h2>
        <button class="secondary small" id="refresh-infra-btn">Refresh Infra</button>
      </div>
      <div class="infra-strip" id="infra-health-strip"></div>
      <div class="acc-sub" id="infra-locked-note" style="display:none;">Locked — unlock with Bearer token above to load live data.</div>
    </section>

    <section class="card" id="telemetry-card">
      <div class="dag-head" style="margin-bottom:12px;">
        <h2 style="margin:0;">Live Subscriptions &amp; Dual-Pool Telemetry</h2>
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
          <button class="secondary small" id="refresh-telemetry-btn">Refresh Telemetry</button>
          <button class="small" id="sync-telemetry-btn">Sync Local Subscriptions</button>
        </div>
      </div>
      <div class="out" id="telemetry-action-out" style="display:none; margin-bottom:12px;"></div>
      <div class="cockpit-grid" id="telemetry-grid"></div>
      <div class="acc-sub" id="telemetry-locked-note" style="display:none;">Locked — unlock with Bearer token above to load live data.</div>
      <div class="telemetry-strip" id="telemetry-advisories" style="display:none;"></div>
    </section>

    <section class="card" id="usage-card">
      <div class="dag-head" style="margin-bottom:12px;">
        <h2 style="margin:0;">Usage, Cost-Equivalent, Quota Runway &amp; Active Sessions Radar</h2>
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
          <select id="usage-window-select" aria-label="Usage Window">
            <option value="24" selected>24h window</option>
            <option value="168">7d window</option>
          </select>
          <button class="secondary small" id="refresh-usage-btn">Refresh Usage</button>
        </div>
      </div>
      <div class="kpis" id="usage-kpis"></div>
      <div class="acc-sub" id="usage-locked-note" style="display:none;">Locked — unlock with Bearer token above to load live data.</div>
      <div style="height:14px"></div>
      <div style="margin-bottom:14px;">
        <div class="acc-sub" style="margin-bottom:8px; text-transform:uppercase;">Quota Runway &amp; Recommended Actions</div>
        <div id="usage-runway-wrap"></div>
      </div>
      <div class="grid-2">
        <div>
          <div class="acc-sub" style="margin-bottom:8px; text-transform:uppercase;">Recent Token Burn &amp; USD-Equivalent by Model</div>
          <div class="table-scroll" id="usage-table-wrap"></div>
        </div>
        <div>
          <div class="acc-sub" style="margin-bottom:8px; text-transform:uppercase;">Active &amp; Stalled CLI / IDE Sessions</div>
          ${renderSessionsFilterBarHtml()}
          <div id="active-sessions-list"></div>
        </div>
      </div>
      ${renderUsageReposSectionHtml()}
      ${renderEfficiencySectionHtml()}
      ${renderForecastSectionHtml()}
    </section>

    <section class="card" id="swarm-card">
      <div class="dag-head" style="margin-bottom:12px;">
        <h2 style="margin:0;">Multi-Model Swarm Mission Control</h2>
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
          <span class="badge family" id="swarm-status-pill">idle</span>
          ${renderSwarmReplayTriggerHtml()}
        </div>
      </div>
      ${renderRecipesPickerHtml()}
      <div class="controls">
        <input id="swarm-goal" placeholder="Swarm goal (e.g. Audit auth failover &amp; dual-pool quota routing across providers)" aria-label="Swarm Goal" />
        <select id="swarm-topology" aria-label="Swarm Topology">
          <option value="fanout">Fan-Out (Parallel + Judge)</option>
          <option value="debate">Debate (Multi-Round Adversarial + Judge)</option>
          <option value="dag">DAG (Auto-Composer)</option>
          <option value="pipeline">Pipeline (Role Chain)</option>
        </select>
        <select id="swarm-preset" aria-label="Swarm Routing Preset">
          <option value="balanced">balanced</option>
          <option value="drain_first">drain_first</option>
          <option value="quality_first">quality_first</option>
          <option value="conserve_cost">conserve_cost</option>
        </select>
      </div>
      <div class="controls">
        <label class="acc-sub" for="swarm-parallel">Parallelism (1-8):</label>
        <input id="swarm-parallel" type="number" min="1" max="8" value="3" aria-label="Swarm Parallelism" />
        ${renderDebateControlsHtml()}
        <label class="check"><input type="checkbox" id="swarm-cross-family" checked /> Cross-Family</label>
        <label class="check"><input type="checkbox" id="swarm-dry-run" /> Dry Run</label>
        <button id="swarm-launch-btn">Launch Swarm</button>
        <button class="danger" id="swarm-cancel-btn" disabled>Cancel Swarm</button>
      </div>
      <div class="telemetry-strip" id="swarms-recent-strip" style="display:none; margin-top:0; margin-bottom:12px;"></div>
      <div class="worker-grid" id="swarm-workers-grid"></div>
      <div class="out" id="swarm-events-log" style="display:none; margin-top:12px; max-height:180px; overflow-y:auto;"></div>
      <div class="out" id="swarm-synthesis-out" style="display:none; margin-top:12px;"></div>
    </section>

    <section class="card" id="pool-card">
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
        <summary>+ Add Subscription / Local / Demo Account to Reservoir Pool</summary>
        <div class="controls">
          <input id="add-acc-id" placeholder="Account ID (e.g. my-codex-pro)" aria-label="Account ID" />
          <select id="add-acc-provider" aria-label="Provider">
            <option value="openai">openai</option>
            <option value="anthropic">anthropic</option>
            <option value="google">google</option>
            <option value="antigravity">antigravity</option>
            <option value="openrouter">openrouter</option>
            <option value="local">local</option>
            <option value="custom">custom</option>
          </select>
          <select id="add-acc-adapter" aria-label="Adapter">
            <option value="codex_cli">codex_cli</option>
            <option value="claude_cli">claude_cli</option>
            <option value="gemini_cli">gemini_cli</option>
            <option value="agy_cli">agy_cli</option>
            <option value="ollama">ollama</option>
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
          <input id="add-acc-plan" placeholder="Plan (e.g. chatgpt-pro, claude-max, antigravity)" aria-label="Plan Name" />
          <input id="add-acc-models" placeholder="Models CSV (e.g. gpt-5.3-codex, gemini-4-neon-high)" aria-label="Models CSV" />
          <button id="add-acc-btn">Add Account</button>
        </div>
        <div class="acc-sub">Security boundary: credentialed openai_compat API accounts, custom configDir/baseUrl, and zeroDataRetention (regulated) accounts must be registered locally via 'headrace pool add'.</div>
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
          <input id="chat-prompt" value="Explain how reset-window spillover routing prevents wasted weekly quota." placeholder="Enter a prompt to test live routed completion and SSE streaming..." aria-label="Chat Playground Prompt" />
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
            <option value="mcp">MCP Config (26 Tools)</option>
            <option value="mcp-stdio">MCP Stdio (Zero-Token, 26 Tools)</option>
          </select>
          <button class="secondary" id="connect-copy-btn">Copy Snippet</button>
        </div>
        <div class="out" id="connect-output"></div>
      </section>
    </div>

    <div class="grid-2">
      <section class="card">
        <h2>Routing Simulator (Explainable Score Breakdown)</h2>
        ${renderRouteProfilePickerHtml()}
        <div class="controls">
          <select id="route-class" aria-label="Routing Simulator Task Class">
            <option value="backend_implementation">backend_implementation</option>
            <option value="architecture_planning">architecture_planning</option>
            <option value="frontend_ui_design">frontend_ui_design</option>
            <option value="adversarial_code_review">adversarial_code_review</option>
            <option value="bug_triage_debugging">bug_triage_debugging</option>
            <option value="browser_e2e_qa">browser_e2e_qa</option>
            <option value="mobile_qa">mobile_qa</option>
            <option value="multimodal_creative_review">multimodal_creative_review</option>
            <option value="copy_and_scriptwriting">copy_and_scriptwriting</option>
            <option value="quant_math_modeling">quant_math_modeling</option>
            <option value="fast_indexing_grep">fast_indexing_grep</option>
          </select>
          <select id="route-preset" aria-label="Routing Simulator Preset">
            <option value="balanced">balanced</option>
            <option value="drain_first">drain_first</option>
            <option value="quality_first">quality_first</option>
            <option value="conserve_cost">conserve_cost</option>
          </select>
          <select id="route-weight" aria-label="Routing Simulator Weight">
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
          <input id="compose-goal" value="Ship Stripe webhook idempotency with MicroVM CI and human-grade QA" placeholder="Describe a multi-stage goal to decompose into a DAG..." aria-label="Auto-Composer Goal" />
          <select id="compose-pack" aria-label="Auto-Composer Workflow Pack">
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
      <div class="controls hive-search-controls" id="hive-search-controls">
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

    ${renderArenaCardHtml()}

    ${renderAlertsCardHtml()}

    ${renderHistoryCardHtml()}

    ${renderCalibrationCardHtml()}

    ${renderGuardrailsCardHtml()}

    ${renderSchedulerSectionHtml()}

    ${renderCatalogSectionHtml()}

    ${renderWorkspacesSectionHtml()}

    ${renderBatchSectionHtml()}

    ${renderNotificationsSectionHtml()}

    ${renderDrillSectionHtml()}

    ${renderReportSectionHtml()}
  </main>
  ${renderHandoffModalHtml()}
  ${renderReplayModalHtml()}

  <script>
    (function () {
      let gatewayAuthToken = "";
      let gatewayAdminToken = "";
      let authRequiredMode = false;
      let poolAdminMode = "open_loopback";
      let sessionSeq = 0;
      let poolLoadSeq = 0;
      let healthLoadSeq = 0;
      let telemetryLoadSeq = 0;
      let usageLoadSeq = 0;
      let infraLoadSeq = 0;
      let syncActionSeq = 0;
      let swarmsLoadSeq = 0;
      let swarmStreamSeq = 0;
      let routeSeq = 0;
      let composeSeq = 0;
      let chatSeq = 0;
      let qaAskSeq = 0;
      let qaRouteSeq = 0;
      let qaSwarmSeq = 0;
      let activeChatAbort = null;
      let activeQaAskAbort = null;
      let activeQaRouteAbort = null;
      let activeSwarmStreamAbort = null;
      let activeSwarmId = "";
      let liveSwarmWorkers = new Map();
      let liveSwarmEvents = [];
      let hiveQuerySeq = 0;
      let hiveCoordSeq = 0;
      let latestRunwayByKey = new Map();
      let latestAutoSync = null;
      let latestAgswitchProfile = "";
      let latestTelemetryProviders = [];
      let latestPoolData = null;
      let latestPoolReservations = null;
      let latestTelemetrySnapshot = null;
      let quickDrawerOpen = false;
      let shortcutsHelpOpen = false;
      let activeQuickTab = "ask";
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
        if (hrs >= 1) return hrs.toFixed(1) + "h";
        const mins = Math.max(0, Math.round(ms / 60000));
        return mins + "m";
      }

      function fmtTokens(n) {
        const v = Number(n || 0);
        if (v >= 1000000) return (v / 1000000).toFixed(2) + "M";
        if (v >= 1000) return (v / 1000).toFixed(1) + "k";
        return String(Math.round(v));
      }

      function fmtBytes(bytes) {
        const b = Number(bytes || 0);
        if (b >= 1073741824) return (b / 1073741824).toFixed(1) + " GiB";
        if (b >= 1048576) return Math.round(b / 1048576) + " MiB";
        return b + " B";
      }

      function fmtResetCountdown(iso) {
        const ms = Date.parse(String(iso || ""));
        if (!Number.isFinite(ms)) return "n/a";
        const diff = ms - Date.now();
        if (diff <= 0) return "resetting";
        return fmtHours(diff);
      }

      function safeScrollIntoView(node) {
        if (node && typeof node.scrollIntoView === "function") {
          node.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }

      function safeFocus(node) {
        if (node && typeof node.focus === "function") {
          node.focus();
        }
      }

      function fmtDurationShort(ms) {
        const n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) return "—";
        if (n >= 3600000) {
          const h = n / 3600000;
          return (Math.abs(h - Math.round(h)) < 0.05 ? String(Math.round(h)) : h.toFixed(1)) + "h";
        }
        if (n >= 60000) {
          return String(Math.round(n / 60000)) + "m";
        }
        return String(Math.max(1, Math.round(n / 1000))) + "s";
      }

      function fmtAgeShort(iso) {
        const ms = Date.parse(String(iso || ""));
        if (!Number.isFinite(ms)) return "ready";
        const diff = Math.max(0, Date.now() - ms);
        if (diff < 60000) return "just now";
        if (diff < 3600000) return String(Math.round(diff / 60000)) + "m ago";
        if (diff < 86400000) return String(Math.round(diff / 3600000)) + "h ago";
        return String(Math.round(diff / 86400000)) + "d ago";
      }

      function fmtRunwayHours(hours) {
        const h = Number(hours);
        if (!Number.isFinite(h) || h < 0) return "n/a";
        if (h >= 48) return (h / 24).toFixed(1) + "d";
        if (h >= 1 && Math.abs(h - Math.round(h)) < 0.05) return String(Math.round(h)) + "h";
        return h.toFixed(1) + "h";
      }

      function shortPlanGroup(planGroup) {
        const raw = String(planGroup || "").trim();
        if (!raw) return "";
        const tail = raw.includes(":") ? raw.slice(raw.indexOf(":") + 1) : raw;
        if (tail.startsWith("sub-") && tail.length > 10) {
          return "sub-" + tail.slice(4, 10);
        }
        return tail.length > 10 ? tail.slice(0, 10) : tail;
      }

      function planGroupToneIndex(planGroup) {
        const raw = String(planGroup || "");
        let hash = 2166136261;
        for (let i = 0; i < raw.length; i += 1) {
          hash ^= raw.charCodeAt(i);
          hash = Math.imul(hash, 16777619);
        }
        return (hash >>> 0) % 6;
      }

      function makePlanGroupBadge(planGroup, compact) {
        const shortId = shortPlanGroup(planGroup);
        if (!shortId) return null;
        const tone = planGroupToneIndex(planGroup);
        const badge = el("span", "badge plan-tone-" + tone, compact ? shortId : "plan: " + shortId);
        badge.title = "Subscription planGroup: " + String(planGroup);
        return badge;
      }

      function lookupRunway(accountId, poolId) {
        if (!accountId) return null;
        if (poolId) {
          return latestRunwayByKey.get(accountId + ":" + poolId) || null;
        }
        return latestRunwayByKey.get(accountId + ":") || latestRunwayByKey.get(accountId) || null;
      }

      function makeRunwayPaceBadge(entry) {
        if (!entry || !entry.paceStatus) return null;
        let cls = "healthy";
        let label = "ON PACE";
        if (entry.paceStatus === "exhausted") {
          cls = "throttled";
          label = "EXHAUSTED";
        } else if (entry.paceStatus === "burning_fast") {
          cls = "critical";
          const eta = entry.projectedHoursToExhaustion;
          label = eta !== null && eta !== undefined && Number.isFinite(Number(eta))
            ? "BURN FAST ~" + fmtRunwayHours(Number(eta))
            : "BURN FAST";
        } else if (entry.paceStatus === "surplus_expiring") {
          cls = "runway-surplus";
          label = "SURPLUS";
        } else {
          cls = "healthy";
          label = "ON PACE";
        }
        const badge = el("span", "badge " + cls, label);
        if (entry.recommendedAction) {
          badge.title = String(entry.recommendedAction);
        }
        return badge;
      }

      function showToolbarHint(text) {
        const hint = document.getElementById("toolbar-hint");
        if (!hint) return;
        hint.textContent = text;
        hint.style.display = "block";
      }

      function hideToolbarHint() {
        const hint = document.getElementById("toolbar-hint");
        if (!hint) return;
        hint.textContent = "";
        hint.style.display = "none";
      }

      function canMutateAdmin() {
        return (
          poolAdminMode === "open_loopback" ||
          (poolAdminMode === "admin_token" && Boolean(gatewayAdminToken))
        );
      }

      function renderAutoSyncPill(status) {
        const pill = document.getElementById("autosync-pill");
        if (!pill) return;
        if (!status || typeof status !== "object") {
          pill.className = "badge muted-badge";
          pill.textContent = "Auto-Sync: off";
          pill.title = "Background auto-sync is disabled.";
          return;
        }
        latestAutoSync = status;
        if (!status.enabled) {
          pill.className = "badge muted-badge";
          pill.textContent = "Auto-Sync: off";
          pill.title = "Background auto-sync is disabled.";
          return;
        }
        const intervalTxt = fmtDurationShort(status.intervalMs);
        if (status.lastError) {
          pill.className = "badge throttled";
          pill.textContent = "Auto-Sync: error (" + String(status.lastError).slice(0, 48) + ")";
          pill.title = "Interval: " + intervalTxt + " · Error: " + String(status.lastError);
          return;
        }
        if (status.running) {
          pill.className = "badge family";
          pill.textContent = "Auto-Sync: " + intervalTxt + " · syncing...";
          pill.title = "Auto-sync run in progress (runs: " + String(status.runsTotal || 0) + ")";
          return;
        }
        const ageTxt = status.lastSuccessAt ? fmtAgeShort(status.lastSuccessAt) : "ready";
        const countParts = [];
        if (typeof status.lastAddedCount === "number" && status.lastAddedCount > 0) {
          countParts.push("+" + status.lastAddedCount);
        }
        if (typeof status.lastUpdatedCount === "number" && status.lastUpdatedCount > 0) {
          countParts.push("~" + status.lastUpdatedCount);
        }
        const detail = countParts.length > 0 ? ageTxt + ", " + countParts.join("/") : ageTxt;
        pill.className = "badge healthy";
        pill.textContent = "Auto-Sync: " + intervalTxt + " · ok (" + detail + ")";
        pill.title =
          "Runs: " +
          String(status.runsTotal || 0) +
          (status.lastSuccessAt ? " · Last success: " + status.lastSuccessAt : "");
      }

      function renderActiveProfilesStrip() {
        const strip = document.getElementById("active-profiles-strip");
        if (!strip) return;
        strip.replaceChildren();
        if (latestAgswitchProfile) {
          const agBadge = el("span", "badge family", "agswitch: " + latestAgswitchProfile);
          agBadge.title = "Active agswitch profile";
          strip.append(agBadge);
        }
        const byId = new Map();
        for (const p of latestTelemetryProviders) {
          if (p && p.accountId) byId.set(p.accountId, p);
        }
        const claudeProfiles = [];
        const c1 = byId.get("claude-code-primary");
        if (c1) claudeProfiles.push({ tag: "Claude #1", rec: c1 });
        const c2 = byId.get("claude-code-account2");
        if (c2) claudeProfiles.push({ tag: "Claude #2", rec: c2 });
        if (claudeProfiles.length === 0) {
          let idx = 1;
          for (const p of latestTelemetryProviders) {
            if (p && p.adapterKind === "claude_cli") {
              claudeProfiles.push({ tag: "Claude #" + idx, rec: p });
              idx += 1;
            }
          }
        }
        for (const item of claudeProfiles) {
          const p = item.rec;
          const chip = el("span", "profile-chip");
          const authText = p.authenticated ? "ok" : p.installed ? "signed out" : "missing";
          const authCls = p.authenticated ? "healthy" : p.installed ? "critical" : "muted-badge";
          chip.append(el("span", "badge " + authCls, item.tag + ": " + authText));
          if (p.planGroup) {
            const pgBadge = makePlanGroupBadge(p.planGroup, true);
            if (pgBadge) chip.append(pgBadge);
          }
          chip.title = (p.label || p.accountId) + (p.planGroup ? " · " + p.planGroup : "");
          strip.append(chip);
        }
      }

      function setQuickActionTab(tab) {
        activeQuickTab = tab === "route" || tab === "swarm" || tab === "arena" ? tab : "ask";
        const askPanel = document.getElementById("qa-panel-ask");
        const routePanel = document.getElementById("qa-panel-route");
        const swarmPanel = document.getElementById("qa-panel-swarm");
        const arenaPanel = document.getElementById("qa-panel-arena");
        if (askPanel) askPanel.style.display = activeQuickTab === "ask" ? "" : "none";
        if (routePanel) routePanel.style.display = activeQuickTab === "route" ? "" : "none";
        if (swarmPanel) swarmPanel.style.display = activeQuickTab === "swarm" ? "" : "none";
        if (arenaPanel) arenaPanel.style.display = activeQuickTab === "arena" ? "" : "none";
        const askTab = document.getElementById("qa-tab-ask");
        const routeTab = document.getElementById("qa-tab-route");
        const swarmTab = document.getElementById("qa-tab-swarm");
        const arenaTab = document.getElementById("qa-tab-arena");
        if (askTab) askTab.className = activeQuickTab === "ask" ? "small qa-tab-active" : "secondary small";
        if (routeTab) routeTab.className = activeQuickTab === "route" ? "small qa-tab-active" : "secondary small";
        if (swarmTab) swarmTab.className = activeQuickTab === "swarm" ? "small qa-tab-active" : "secondary small";
        if (arenaTab) arenaTab.className = activeQuickTab === "arena" ? "small qa-tab-active" : "secondary small";
      }

      function setQuickDrawerOpen(nextOpen) {
        quickDrawerOpen = Boolean(nextOpen);
        const drawer = document.getElementById("quick-action-drawer");
        if (drawer) drawer.style.display = quickDrawerOpen ? "block" : "none";
        if (quickDrawerOpen) {
          setQuickActionTab(activeQuickTab);
          if (activeQuickTab === "ask") {
            safeFocus(document.getElementById("qa-ask-prompt"));
          } else if (activeQuickTab === "swarm") {
            safeFocus(document.getElementById("qa-swarm-goal"));
          } else if (activeQuickTab === "arena") {
            safeFocus(document.getElementById("qa-arena-prompt"));
          }
        }
      }

      function toggleQuickActionDrawer() {
        setQuickDrawerOpen(!quickDrawerOpen);
      }

      function setShortcutsHelpOpen(nextOpen) {
        shortcutsHelpOpen = Boolean(nextOpen);
        const bar = document.getElementById("shortcuts-help-bar");
        if (bar) bar.style.display = shortcutsHelpOpen ? "flex" : "none";
      }

      function toggleShortcutsHelpBar() {
        setShortcutsHelpOpen(!shortcutsHelpOpen);
      }

      function closeQuickOverlays() {
        let closed = false;
        if (quickDrawerOpen) {
          setQuickDrawerOpen(false);
          closed = true;
        }
        if (shortcutsHelpOpen) {
          setShortcutsHelpOpen(false);
          closed = true;
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceReplayUi &&
          typeof globalThis.__headraceReplayUi.closeReplayModal === "function" &&
          globalThis.__headraceReplayUi.closeReplayModal()
        ) {
          closed = true;
        }
        return closed;
      }

      function jumpToSection(sectionId) {
        safeScrollIntoView(document.getElementById(sectionId));
      }

      function barToneForRemaining(frac) {
        const f = Number(frac);
        if (!Number.isFinite(f) || f <= 0.05) return "exhausted";
        if (f <= 0.25) return "critical";
        return "healthy";
      }

      function renderWindowBar(win, labelPrefix) {
        const wrap = el("div");
        const frac = Number.isFinite(Number(win.remainingFraction)) ? Math.max(0, Math.min(1, Number(win.remainingFraction))) : 0;
        const pct = Math.round(frac * 100);
        const resetLabel = win.timeToResetMs !== undefined ? fmtHours(win.timeToResetMs) : fmtResetCountdown(win.resetsAt);
        const paceNote = typeof win.paceRatio === "number" && Number.isFinite(win.paceRatio)
          ? " · " + win.paceRatio.toFixed(2) + "x"
          : "";
        const burnNote = typeof win.burnRateFractionPerHour === "number" && win.burnRateFractionPerHour > 0
          ? " · burn " + (win.burnRateFractionPerHour * 100).toFixed(1) + "%/h"
          : "";
        const prefix = labelPrefix ? labelPrefix + " " : "";
        wrap.append(el("div", "acc-sub", prefix + win.kind + ": " + pct + "% left · resets " + resetLabel + paceNote + burnNote));
        const track = el("div", "bar-track");
        const tone = win.riskLevel
          ? (win.riskLevel === "critical" || win.riskLevel === "high" ? "critical" : win.riskLevel === "exhausted" ? "exhausted" : win.riskLevel === "conserve" ? "conserve" : "healthy")
          : barToneForRemaining(frac);
        const fill = el("div", "bar-fill " + tone);
        fill.style.width = pct + "%";
        track.append(fill);
        wrap.append(track);
        return wrap;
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
        const syncBtn = document.getElementById("sync-telemetry-btn");
        const canAdmin =
          poolAdminMode === "open_loopback" ||
          (poolAdminMode === "admin_token" && Boolean(gatewayAdminToken));
        if (syncBtn) syncBtn.style.display = canAdmin ? "" : "none";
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
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCostsUi &&
          typeof globalThis.__headraceCostsUi.syncAdminState === "function"
        ) {
          globalThis.__headraceCostsUi.syncAdminState();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCalibrationUi &&
          typeof globalThis.__headraceCalibrationUi.syncAdminState === "function"
        ) {
          globalThis.__headraceCalibrationUi.syncAdminState();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceRecipesUi &&
          typeof globalThis.__headraceRecipesUi.syncAdminState === "function"
        ) {
          globalThis.__headraceRecipesUi.syncAdminState();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceGuardrailsUi &&
          typeof globalThis.__headraceGuardrailsUi.syncAdminState === "function"
        ) {
          globalThis.__headraceGuardrailsUi.syncAdminState();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceSchedulerUi &&
          typeof globalThis.__headraceSchedulerUi.syncAdminState === "function"
        ) {
          globalThis.__headraceSchedulerUi.syncAdminState();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceBatchUi &&
          typeof globalThis.__headraceBatchUi.syncAdminState === "function"
        ) {
          globalThis.__headraceBatchUi.syncAdminState();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceNotificationsUi &&
          typeof globalThis.__headraceNotificationsUi.syncAdminState === "function"
        ) {
          globalThis.__headraceNotificationsUi.syncAdminState();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceDrillUi &&
          typeof globalThis.__headraceDrillUi.syncAdminState === "function"
        ) {
          globalThis.__headraceDrillUi.syncAdminState();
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
        healthLoadSeq += 1;
        telemetryLoadSeq += 1;
        usageLoadSeq += 1;
        infraLoadSeq += 1;
        syncActionSeq += 1;
        swarmsLoadSeq += 1;
        swarmStreamSeq += 1;
        routeSeq += 1;
        composeSeq += 1;
        chatSeq += 1;
        qaAskSeq += 1;
        qaRouteSeq += 1;
        qaSwarmSeq += 1;
        hiveQuerySeq += 1;
        hiveCoordSeq += 1;
        if (activeChatAbort) {
          try { activeChatAbort.abort(); } catch {}
          activeChatAbort = null;
        }
        if (activeQaAskAbort) {
          try { activeQaAskAbort.abort(); } catch {}
          activeQaAskAbort = null;
        }
        if (activeQaRouteAbort) {
          try { activeQaRouteAbort.abort(); } catch {}
          activeQaRouteAbort = null;
        }
        if (activeSwarmStreamAbort) {
          try { activeSwarmStreamAbort.abort(); } catch {}
          activeSwarmStreamAbort = null;
        }
        activeSwarmId = "";
        liveSwarmWorkers = new Map();
        liveSwarmEvents = [];
        latestRunwayByKey = new Map();
        latestAutoSync = null;
        latestAgswitchProfile = "";
        latestTelemetryProviders = [];
        latestPoolData = null;
        latestPoolReservations = null;
        latestTelemetrySnapshot = null;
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
          "qa-ask-prompt",
          "qa-swarm-goal",
          "qa-arena-prompt",
          "arena-prompt",
          "arena-models",
          "arena-accounts",
          "compose-goal",
          "swarm-goal",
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
        const qaArenaOut = document.getElementById("qa-arena-output");
        if (qaArenaOut) {
          qaArenaOut.textContent = "";
          qaArenaOut.style.display = "none";
        }
        if (typeof clearAlertsView === "function") {
          clearAlertsView();
        } else if (typeof disconnectAlertsStream === "function") {
          disconnectAlertsStream();
        }
        if (typeof globalThis !== "undefined" && globalThis.__headraceArenaUi) {
          globalThis.__headraceArenaUi.clearArenaView();
        }
        if (typeof clearHistoryView === "function") {
          clearHistoryView();
        } else if (typeof globalThis !== "undefined" && globalThis.__headraceHistoryUi) {
          globalThis.__headraceHistoryUi.clearHistoryView();
        }
        if (typeof globalThis !== "undefined" && globalThis.__headraceHandoffUi) {
          globalThis.__headraceHandoffUi.clearHandoffModal();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCostsUi &&
          typeof globalThis.__headraceCostsUi.clearCostsView === "function"
        ) {
          globalThis.__headraceCostsUi.clearCostsView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceUsageReposUi &&
          typeof globalThis.__headraceUsageReposUi.clearUsageReposView === "function"
        ) {
          globalThis.__headraceUsageReposUi.clearUsageReposView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCalibrationUi &&
          typeof globalThis.__headraceCalibrationUi.clearCalibrationView === "function"
        ) {
          globalThis.__headraceCalibrationUi.clearCalibrationView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceRecipesUi &&
          typeof globalThis.__headraceRecipesUi.clearRecipesView === "function"
        ) {
          globalThis.__headraceRecipesUi.clearRecipesView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceGuardrailsUi &&
          typeof globalThis.__headraceGuardrailsUi.clearGuardrailsView === "function"
        ) {
          globalThis.__headraceGuardrailsUi.clearGuardrailsView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceReplayUi &&
          typeof globalThis.__headraceReplayUi.clearReplayModal === "function"
        ) {
          globalThis.__headraceReplayUi.clearReplayModal();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceSessionsUi &&
          typeof globalThis.__headraceSessionsUi.clearSessionsView === "function"
        ) {
          globalThis.__headraceSessionsUi.clearSessionsView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceEfficiencyUi &&
          typeof globalThis.__headraceEfficiencyUi.clearEfficiencyView === "function"
        ) {
          globalThis.__headraceEfficiencyUi.clearEfficiencyView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceProfilesUi &&
          typeof globalThis.__headraceProfilesUi.clearProfilesView === "function"
        ) {
          globalThis.__headraceProfilesUi.clearProfilesView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceForecastUi &&
          typeof globalThis.__headraceForecastUi.clearForecastView === "function"
        ) {
          globalThis.__headraceForecastUi.clearForecastView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceSchedulerUi &&
          typeof globalThis.__headraceSchedulerUi.clearSchedulerView === "function"
        ) {
          globalThis.__headraceSchedulerUi.clearSchedulerView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCatalogUi &&
          typeof globalThis.__headraceCatalogUi.clearCatalogView === "function"
        ) {
          globalThis.__headraceCatalogUi.clearCatalogView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceWorkspacesUi &&
          typeof globalThis.__headraceWorkspacesUi.clearWorkspacesView === "function"
        ) {
          globalThis.__headraceWorkspacesUi.clearWorkspacesView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceBatchUi &&
          typeof globalThis.__headraceBatchUi.clearBatchView === "function"
        ) {
          globalThis.__headraceBatchUi.clearBatchView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceNotificationsUi &&
          typeof globalThis.__headraceNotificationsUi.clearNotificationsView === "function"
        ) {
          globalThis.__headraceNotificationsUi.clearNotificationsView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceDrillUi &&
          typeof globalThis.__headraceDrillUi.clearDrillView === "function"
        ) {
          globalThis.__headraceDrillUi.clearDrillView();
        }
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceReportUi &&
          typeof globalThis.__headraceReportUi.clearReportView === "function"
        ) {
          globalThis.__headraceReportUi.clearReportView();
        }
        for (const lockedId of ["infra-locked-note", "telemetry-locked-note", "usage-locked-note"]) {
          const lockedEl = document.getElementById(lockedId);
          if (lockedEl) lockedEl.style.display = "block";
        }
        setQuickDrawerOpen(false);
        setShortcutsHelpOpen(false);
        hideToolbarHint();
        const autoSyncPill = document.getElementById("autosync-pill");
        if (autoSyncPill) {
          autoSyncPill.className = "badge muted-badge";
          autoSyncPill.textContent = "Auto-Sync: locked";
          autoSyncPill.title = "";
        }
        const activeProfilesStrip = document.getElementById("active-profiles-strip");
        if (activeProfilesStrip) activeProfilesStrip.replaceChildren();
        const topSyncBtn = document.getElementById("top-sync-now-btn");
        if (topSyncBtn) {
          topSyncBtn.disabled = false;
          topSyncBtn.textContent = "Sync Local Now";
        }
        const qaAskProv = document.getElementById("qa-ask-provenance");
        if (qaAskProv) qaAskProv.replaceChildren();
        const qaAskOut = document.getElementById("qa-ask-output");
        if (qaAskOut) {
          qaAskOut.textContent = "";
          qaAskOut.style.display = "none";
        }
        const qaRouteOut = document.getElementById("qa-route-output");
        if (qaRouteOut) {
          qaRouteOut.textContent = "";
          qaRouteOut.style.display = "none";
        }
        const qaSwarmOut = document.getElementById("qa-swarm-output");
        if (qaSwarmOut) {
          qaSwarmOut.textContent = "";
          qaSwarmOut.style.display = "none";
        }
        const qaAskBtn = document.getElementById("qa-ask-send-btn");
        if (qaAskBtn) {
          qaAskBtn.disabled = false;
          qaAskBtn.textContent = "Run Ask";
        }
        const qaRouteBtn = document.getElementById("qa-route-run-btn");
        if (qaRouteBtn) {
          qaRouteBtn.disabled = false;
          qaRouteBtn.textContent = "Explain Route";
        }
        const qaSwarmBtn = document.getElementById("qa-swarm-launch-btn");
        if (qaSwarmBtn) {
          qaSwarmBtn.disabled = false;
          qaSwarmBtn.textContent = "Launch Swarm";
        }
        const qaModelSel = document.getElementById("qa-ask-model");
        if (qaModelSel) {
          qaModelSel.replaceChildren();
          for (const vm of STATIC_VIRTUAL_MODELS) {
            const opt = document.createElement("option");
            opt.value = vm;
            opt.textContent = vm;
            qaModelSel.append(opt);
          }
        }
        document.getElementById("infra-health-strip").replaceChildren();
        document.getElementById("telemetry-grid").replaceChildren();
        const telAdv = document.getElementById("telemetry-advisories");
        telAdv.replaceChildren();
        telAdv.style.display = "none";
        const telAct = document.getElementById("telemetry-action-out");
        telAct.textContent = "";
        telAct.style.display = "none";
        document.getElementById("usage-kpis").replaceChildren();
        const runwayWrap = document.getElementById("usage-runway-wrap");
        if (runwayWrap) runwayWrap.replaceChildren();
        document.getElementById("usage-table-wrap").replaceChildren();
        document.getElementById("active-sessions-list").replaceChildren();
        const swarmsRecent = document.getElementById("swarms-recent-strip");
        swarmsRecent.replaceChildren();
        swarmsRecent.style.display = "none";
        document.getElementById("swarm-workers-grid").replaceChildren();
        const swarmEventsLog = document.getElementById("swarm-events-log");
        swarmEventsLog.textContent = "";
        swarmEventsLog.style.display = "none";
        const swarmSynthOut = document.getElementById("swarm-synthesis-out");
        swarmSynthOut.textContent = "";
        swarmSynthOut.style.display = "none";
        const swarmPill = document.getElementById("swarm-status-pill");
        if (swarmPill) {
          swarmPill.className = "badge family";
          swarmPill.textContent = "locked";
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
        const syncBtn = document.getElementById("sync-telemetry-btn");
        if (syncBtn) {
          syncBtn.disabled = false;
          syncBtn.textContent = "Sync Local Subscriptions";
        }
        const refreshTelBtn = document.getElementById("refresh-telemetry-btn");
        if (refreshTelBtn) {
          refreshTelBtn.disabled = false;
          refreshTelBtn.textContent = "Refresh Telemetry";
        }
        const refreshUsageBtn = document.getElementById("refresh-usage-btn");
        if (refreshUsageBtn) {
          refreshUsageBtn.disabled = false;
          refreshUsageBtn.textContent = "Refresh Usage";
        }
        const refreshInfraBtn = document.getElementById("refresh-infra-btn");
        if (refreshInfraBtn) {
          refreshInfraBtn.disabled = false;
          refreshInfraBtn.textContent = "Refresh Infra";
        }
        const swarmLaunchBtn = document.getElementById("swarm-launch-btn");
        if (swarmLaunchBtn) {
          swarmLaunchBtn.disabled = false;
          swarmLaunchBtn.textContent = "Launch Swarm";
        }
        const swarmCancelBtn = document.getElementById("swarm-cancel-btn");
        if (swarmCancelBtn) {
          swarmCancelBtn.disabled = true;
          swarmCancelBtn.textContent = "Cancel Swarm";
        }
        document.getElementById("route-output").textContent = "Unlock the gateway to simulate routing.";
      }

      function renderConnectSnippet() {
        const target = document.getElementById("connect-target").value;
        const origin = window.location.origin;
        const tokenExpr = authRequiredMode ? '$(cat "$HOME/.headrace/vault/gateway-auth.token")' : "headrace-local";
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
            "API Key: " + (authRequiredMode ? "(token from $HEADRACE_HOME/vault/gateway-auth.token)" : "headrace-local"),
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
          "mcp-stdio": JSON.stringify(
            {
              mcpServers: {
                headrace: {
                  command: "headrace",
                  args: ["mcp"],
                },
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
              ? "Invalid gateway Bearer token (HTTP 401). Enter a valid token from vault/gateway-auth.token (or vault/gateway.token)."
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
        for (const lockedId of ["infra-locked-note", "telemetry-locked-note", "usage-locked-note"]) {
          const lockedEl = document.getElementById(lockedId);
          if (lockedEl) lockedEl.style.display = "none";
        }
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
          for (const selId of ["chat-model", "qa-ask-model"]) {
            const sel = document.getElementById(selId);
            if (!sel) continue;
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

        latestPoolData = data;
        latestPoolReservations = reservations;
        renderPoolList(data, reservations);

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

      function renderPoolList(data, reservations) {
        if (!data || !Array.isArray(data.accounts)) return;
        const canMutatePool = canMutateAdmin();
        const list = document.getElementById("pool-list");
        list.replaceChildren();
        for (const item of data.accounts) {
          const card = el("div", "account-card");
          const row = el("div", "account-row");
          const left = el("div");
          const titleRow = el("div", "hive-actions");
          titleRow.append(el("div", "acc-title", item.account.label + " (" + item.account.id + ")"));
          if (item.account.planGroup) {
            const pgBadge = makePlanGroupBadge(item.account.planGroup, false);
            if (pgBadge) titleRow.append(pgBadge);
          }
          left.append(
            titleRow,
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
          const accRunway = lookupRunway(item.account.id, null);
          if (accRunway) {
            const paceBadge = makeRunwayPaceBadge(accRunway);
            if (paceBadge) right.append(paceBadge);
          }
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

          const poolScopedWins = (item.windowUrgencies || []).filter((w) => Boolean(w.poolId));
          if (poolScopedWins.length > 0) {
            const byPool = new Map();
            for (const w of poolScopedWins) {
              if (!byPool.has(w.poolId)) byPool.set(w.poolId, []);
              byPool.get(w.poolId).push(w);
            }
            const dpGrid = el("div", "dual-pool-grid");
            for (const [poolId, wins] of byPool.entries()) {
              const cfg = item.account.quotaPools && item.account.quotaPools[poolId];
              const bucket = el("div", "pool-bucket");
              const titleText = cfg && cfg.label ? "Pool: " + poolId + " (" + cfg.label + ")" : "Pool: " + poolId;
              const bucketHead = el("div", "dag-head");
              bucketHead.append(el("div", "pool-bucket-title", titleText));
              const poolRunway = lookupRunway(item.account.id, poolId);
              if (poolRunway) {
                const pBadge = makeRunwayPaceBadge(poolRunway);
                if (pBadge) bucketHead.append(pBadge);
              }
              bucket.append(bucketHead);
              for (const w of wins) {
                bucket.append(renderWindowBar(w, ""));
              }
              if (poolRunway && poolRunway.recommendedAction) {
                bucket.append(el("div", "runway-action-sub", poolRunway.recommendedAction));
              }
              dpGrid.append(bucket);
            }
            card.append(dpGrid);
          } else if (accRunway && accRunway.recommendedAction) {
            card.append(el("div", "runway-action-sub", accRunway.recommendedAction));
          }

          if (item.account.effortCap) {
            right.append(el("span", "badge memory", "effort <= " + item.account.effortCap));
          }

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
        const activeProfileId =
          typeof globalThis !== "undefined" &&
          globalThis.__headraceProfilesUi &&
          typeof globalThis.__headraceProfilesUi.getActiveRouteProfileId === "function"
            ? globalThis.__headraceProfilesUi.getActiveRouteProfileId()
            : "";
        const payload = {
          promptSummary: "Dashboard simulation",
          taskClass: document.getElementById("route-class").value,
          preset: document.getElementById("route-preset").value,
          weight: document.getElementById("route-weight").value,
          ...(activeProfileId ? { profile: activeProfileId } : {}),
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
          const hiveQuery = {
            workspaceId,
            maxTrustTier: maxTrustTier || "private",
            allowZeroDataRetention: maxTrustTier === "regulated" ? "true" : "false",
            includeQuarantined: includeQuarantined ? "true" : "false",
            sinceSeq: String(sinceSeq),
            limit: "100",
          };
          const qsStr = typeof URLSearchParams === "function"
            ? new URLSearchParams(hiveQuery).toString()
            : Object.entries(hiveQuery)
                .map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v))
                .join("&");
          const res = await fetchJsonSafe("/v1/hive/signals?" + qsStr);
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

      function showTelemetryAction(text) {
        const box = document.getElementById("telemetry-action-out");
        box.textContent = text;
        box.style.display = "block";
      }

      async function loadGatewayHealth() {
        const reqSeq = ++healthLoadSeq;
        const reqSession = sessionSeq;
        const res = await fetchJsonSafe("/health");
        if (reqSeq !== healthLoadSeq || reqSession !== sessionSeq) return;
        if (res.status === 401) {
          handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
          return;
        }
        if (res.ok && res.data && res.data.autoSync && typeof res.data.autoSync === "object") {
          renderAutoSyncPill(res.data.autoSync);
        } else if (res.ok && !latestAutoSync) {
          renderAutoSyncPill(null);
        }
      }

      async function loadInfraHealth(forceRefresh) {
        const reqSeq = ++infraLoadSeq;
        const reqSession = sessionSeq;
        const btn = document.getElementById("refresh-infra-btn");
        if (forceRefresh && btn) {
          btn.disabled = true;
          btn.textContent = "Checking...";
        }
        try {
          const res = await fetchJsonSafe(forceRefresh ? "/api/infra?refresh=1" : "/api/infra");
          if (reqSeq !== infraLoadSeq || reqSession !== sessionSeq) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
          const strip = document.getElementById("infra-health-strip");
          strip.replaceChildren();
          if (!res.ok) {
            strip.append(el("span", "badge throttled", "infra error: " + res.error));
            return;
          }
          const data = res.data;
          const overallCls = data.overallStatus === "ok" ? "healthy" : data.overallStatus === "error" ? "throttled" : "critical";
          strip.append(el("span", "badge " + overallCls, "INFRA " + String(data.overallStatus || "ok").toUpperCase()));
          const checks = Array.isArray(data.checks) ? data.checks : [];
          let foundAgswitchProfile = "";
          for (const chk of checks) {
            const cls =
              chk.status === "ok"
                ? "healthy"
                : chk.status === "warn"
                  ? "critical"
                  : chk.status === "error"
                    ? "throttled"
                    : "muted-badge";
            const shortName = String(chk.name || "").replace(/^cli:/, "").replace(/^launchd:/, "");
            let badgeText = shortName + ": " + chk.status;
            if (chk.name === "agswitch") {
              if (chk.details && chk.details.profile) {
                foundAgswitchProfile = String(chk.details.profile);
                badgeText = "agswitch: " + foundAgswitchProfile;
              } else if (chk.status === "ok" && typeof chk.summary === "string") {
                const match = chk.summary.match(/Active(?:\s+agswitch\s+profile)?:\s*([^\s]+)/i);
                if (match && match[1]) foundAgswitchProfile = match[1];
              }
            }
            const badge = el("span", "badge " + cls, badgeText);
            badge.title = String(chk.summary || "");
            strip.append(badge);
          }
          latestAgswitchProfile = foundAgswitchProfile;
          renderActiveProfilesStrip();
          if (data.hostHeadroom) {
            const hr = data.hostHeadroom;
            const diskText = hr.diskAvailableGb !== undefined ? " · Disk " + Number(hr.diskAvailableGb).toFixed(1) + " GB free" : "";
            strip.append(
              el(
                "span",
                "acc-sub",
                "RAM " + Math.round(hr.freeMemoryMb || 0) + "/" + Math.round(hr.totalMemoryMb || 0) + " MB free" + diskText
              )
            );
          }
        } finally {
          if (forceRefresh && btn && reqSession === sessionSeq && reqSeq === infraLoadSeq) {
            btn.disabled = false;
            btn.textContent = "Refresh Infra";
          }
        }
      }

      function renderTelemetryGrid(snap) {
        if (!snap || typeof snap !== "object") return;
        const grid = document.getElementById("telemetry-grid");
        const advStrip = document.getElementById("telemetry-advisories");
        grid.replaceChildren();
        advStrip.replaceChildren();
        advStrip.style.display = "none";

        const providers = Array.isArray(snap.providers) ? snap.providers : [];
        if (providers.length === 0) {
          grid.append(el("div", "acc-sub", "No local subscriptions detected yet."));
          return;
        }

        for (const p of providers) {
          const card = el("div", "sub-card");
          const head = el("div", "dag-head");
          head.append(el("div", "acc-title", p.label || p.accountId));
          const badges = el("div", "hive-actions");
          badges.append(
            el("span", "badge " + (p.authenticated ? "healthy" : p.installed ? "critical" : "muted-badge"), p.authenticated ? "auth ok" : p.installed ? "signed out" : "not installed")
          );
          if (p.planTier || p.subscriptionType) {
            badges.append(el("span", "badge memory", p.planTier || p.subscriptionType));
          }
          if (p.planGroup) {
            const pgBadge = makePlanGroupBadge(p.planGroup, false);
            if (pgBadge) badges.append(pgBadge);
          }
          const windows = Array.isArray(p.windows) ? p.windows : [];
          const poolScoped = windows.filter((w) => Boolean(w.poolId));
          const accRunway = poolScoped.length === 0 ? lookupRunway(p.accountId, null) : null;
          if (accRunway) {
            const paceBadge = makeRunwayPaceBadge(accRunway);
            if (paceBadge) badges.append(paceBadge);
          }
          if (Array.isArray(p.activeSessions) && p.activeSessions.length > 0) {
            badges.append(el("span", "badge family", p.activeSessions.length + " active"));
          }
          head.append(badges);
          card.append(head);

          const modelsCount = Array.isArray(p.models) ? p.models.length : 0;
          card.append(
            el(
              "div",
              "acc-sub",
              p.provider + " · " + p.adapterKind + " · " + modelsCount + " model(s)"
            )
          );

          if (poolScoped.length > 0) {
            const byPool = new Map();
            for (const w of poolScoped) {
              if (!byPool.has(w.poolId)) byPool.set(w.poolId, []);
              byPool.get(w.poolId).push(w);
            }
            const dpGrid = el("div", "dual-pool-grid");
            for (const [poolId, wins] of byPool.entries()) {
              const cfg = p.quotaPools && p.quotaPools[poolId];
              const bucket = el("div", "pool-bucket");
              const pTitle = cfg && cfg.label ? poolId + " · " + cfg.label : poolId;
              const bucketHead = el("div", "dag-head");
              bucketHead.append(el("div", "pool-bucket-title", pTitle));
              const poolRunway = lookupRunway(p.accountId, poolId);
              if (poolRunway) {
                const pBadge = makeRunwayPaceBadge(poolRunway);
                if (pBadge) bucketHead.append(pBadge);
              }
              bucket.append(bucketHead);
              for (const w of wins) {
                bucket.append(renderWindowBar(w, ""));
              }
              if (poolRunway && poolRunway.recommendedAction) {
                bucket.append(el("div", "runway-action-sub", poolRunway.recommendedAction));
              }
              dpGrid.append(bucket);
            }
            card.append(dpGrid);
          } else if (windows.length > 0) {
            for (const w of windows) {
              card.append(renderWindowBar(w, ""));
            }
          } else if (p.adapterKind === "ollama") {
            const loaded = Array.isArray(snap.ollamaLoadedModels) ? snap.ollamaLoadedModels : [];
            if (loaded.length > 0) {
              const vramRow = el("div", "hive-actions");
              for (const lm of loaded.slice(0, 4)) {
                const vramTxt = lm.sizeVramBytes ? " (" + fmtBytes(lm.sizeVramBytes) + " VRAM)" : "";
                vramRow.append(el("span", "badge healthy", lm.name + vramTxt));
              }
              card.append(vramRow);
            } else {
              card.append(el("div", "acc-sub", p.authenticated ? "0 models currently resident in VRAM" : "Ollama daemon offline"));
            }
          } else {
            card.append(el("div", "acc-sub", "No active quota windows reported."));
          }

          if (accRunway && accRunway.recommendedAction) {
            card.append(el("div", "runway-action-sub", accRunway.recommendedAction));
          }

          if (Array.isArray(p.advisories) && p.advisories.length > 0) {
            const has429 = p.advisories.some((a) => String(a).toLowerCase().includes("429") || String(a).toLowerCase().includes("cooldown"));
            card.append(
              el(
                "div",
                "acc-sub",
                (has429 ? "429/Cooldown: " : "Note: ") + p.advisories.slice(0, 2).join(" · ")
              )
            );
          }

          grid.append(card);
        }

        if (Array.isArray(snap.advisories) && snap.advisories.length > 0) {
          advStrip.style.display = "flex";
          advStrip.append(el("span", "badge critical", "TELEMETRY ADVISORIES"));
          for (const adv of snap.advisories.slice(0, 4)) {
            advStrip.append(el("span", "acc-sub", String(adv)));
          }
        }
      }

      async function loadLocalTelemetry(forceRefresh) {
        const reqSeq = ++telemetryLoadSeq;
        const reqSession = sessionSeq;
        const btn = document.getElementById("refresh-telemetry-btn");
        if (forceRefresh && btn) {
          btn.disabled = true;
          btn.textContent = "Refreshing...";
        }
        try {
          const res = await fetchJsonSafe(
            forceRefresh ? "/api/telemetry/local?refresh=1" : "/api/telemetry/local"
          );
          if (reqSeq !== telemetryLoadSeq || reqSession !== sessionSeq) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
          if (!res.ok) {
            const grid = document.getElementById("telemetry-grid");
            const advStrip = document.getElementById("telemetry-advisories");
            grid.replaceChildren();
            advStrip.replaceChildren();
            advStrip.style.display = "none";
            grid.append(el("div", "out", "Telemetry unavailable: " + res.error));
            return;
          }
          const snap = res.data;
          if (snap.autoSync && typeof snap.autoSync === "object") {
            renderAutoSyncPill(snap.autoSync);
          }
          latestTelemetrySnapshot = snap;
          latestTelemetryProviders = Array.isArray(snap.providers) ? snap.providers : [];
          renderActiveProfilesStrip();
          renderTelemetryGrid(snap);
        } finally {
          if (forceRefresh && btn && reqSession === sessionSeq && reqSeq === telemetryLoadSeq) {
            btn.disabled = false;
            btn.textContent = "Refresh Telemetry";
          }
        }
      }

      async function syncLocalSubscriptions() {
        const reqSession = sessionSeq;
        const reqSyncSeq = ++syncActionSeq;
        const btn = document.getElementById("sync-telemetry-btn");
        const topBtn = document.getElementById("top-sync-now-btn");
        if (btn) {
          btn.disabled = true;
          btn.textContent = "Syncing...";
        }
        if (topBtn) {
          topBtn.disabled = true;
          topBtn.textContent = "Syncing...";
        }
        try {
          const res = await fetchJsonSafe(
            "/api/telemetry/sync",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ discoverNewAccounts: true }),
            },
            true
          );
          if (reqSession !== sessionSeq || reqSyncSeq !== syncActionSeq) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
          if (!res.ok) {
            showTelemetryAction("Sync error: " + res.error);
            return;
          }
          const d = res.data;
          const addedCount = Array.isArray(d.addedAccountIds) ? d.addedAccountIds.length : 0;
          const updatedCount = Array.isArray(d.updatedAccountIds) ? d.updatedAccountIds.length : 0;
          showTelemetryAction(
            "Synced local subscriptions into pool (" +
              addedCount +
              " added, " +
              updatedCount +
              " updated, " +
              String(d.totalPoolAccounts || 0) +
              " total accounts)."
          );
          hideToolbarHint();
          await Promise.all([
            loadPool(),
            loadGatewayHealth(),
            loadLocalTelemetry(false),
            loadUsageRadar(false),
            typeof loadHistoryAnalytics === "function" ? loadHistoryAnalytics() : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCostsUi &&
          typeof globalThis.__headraceCostsUi.loadCosts === "function"
            ? globalThis.__headraceCostsUi.loadCosts()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCalibrationUi &&
          typeof globalThis.__headraceCalibrationUi.loadCalibration === "function"
            ? globalThis.__headraceCalibrationUi.loadCalibration()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceRecipesUi &&
          typeof globalThis.__headraceRecipesUi.loadRecipes === "function"
            ? globalThis.__headraceRecipesUi.loadRecipes()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceGuardrailsUi &&
          typeof globalThis.__headraceGuardrailsUi.loadGuardrails === "function"
            ? globalThis.__headraceGuardrailsUi.loadGuardrails()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceProfilesUi &&
          typeof globalThis.__headraceProfilesUi.loadProfiles === "function"
            ? globalThis.__headraceProfilesUi.loadProfiles()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceSchedulerUi &&
          typeof globalThis.__headraceSchedulerUi.loadSchedulerMission === "function"
            ? globalThis.__headraceSchedulerUi.loadSchedulerMission()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCatalogUi &&
          typeof globalThis.__headraceCatalogUi.loadCatalog === "function"
            ? globalThis.__headraceCatalogUi.loadCatalog()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceWorkspacesUi &&
          typeof globalThis.__headraceWorkspacesUi.loadWorkspaces === "function"
            ? globalThis.__headraceWorkspacesUi.loadWorkspaces()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceNotificationsUi &&
          typeof globalThis.__headraceNotificationsUi.loadNotifications === "function"
            ? globalThis.__headraceNotificationsUi.loadNotifications()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceDrillUi &&
          typeof globalThis.__headraceDrillUi.loadDrillScenarios === "function"
            ? globalThis.__headraceDrillUi.loadDrillScenarios()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceReportUi &&
          typeof globalThis.__headraceReportUi.loadReport === "function"
            ? globalThis.__headraceReportUi.loadReport()
            : Promise.resolve(),
          ]);
        } finally {
          if (reqSession === sessionSeq && reqSyncSeq === syncActionSeq) {
            if (btn) {
              btn.disabled = false;
              btn.textContent = "Sync Local Subscriptions";
            }
            if (topBtn) {
              topBtn.disabled = false;
              topBtn.textContent = "Sync Local Now";
            }
          }
        }
      }

      function renderUsageRunway(runway, fallbackWindowHours) {
        const wrap = document.getElementById("usage-runway-wrap");
        if (!wrap) return;
        wrap.replaceChildren();
        if (!runway || !Array.isArray(runway.entries) || runway.entries.length === 0) {
          wrap.append(el("div", "acc-sub", "No quota runway forecasts reported yet."));
          return;
        }
        const summary = runway.summary || {};
        const sumStrip = el("div", "hive-summary");
        if (summary.exhaustedCount > 0) {
          sumStrip.append(el("span", "badge throttled", "exhausted: " + summary.exhaustedCount));
        }
        if (summary.burningFastCount > 0) {
          sumStrip.append(el("span", "badge critical", "burn fast: " + summary.burningFastCount));
        }
        if (summary.surplusExpiringCount > 0) {
          sumStrip.append(el("span", "badge runway-surplus", "surplus: " + summary.surplusExpiringCount));
        }
        if (summary.onPaceCount > 0) {
          sumStrip.append(el("span", "badge healthy", "on pace: " + summary.onPaceCount));
        }
        if (summary.topAction) {
          sumStrip.append(el("span", "acc-sub", "Top action: " + summary.topAction));
        }
        if (sumStrip.childElementCount > 0) {
          wrap.append(sumStrip);
        }

        const list = el("div", "runway-list");
        for (const entry of runway.entries) {
          const row = el("div", "runway-row");
          const head = el("div", "dag-head");
          const titleText = entry.poolLabel
            ? entry.label + " (" + entry.poolLabel + ")"
            : entry.poolId
              ? entry.label + " (" + entry.poolId + ")"
              : entry.label || entry.accountId;
          head.append(el("strong", "", titleText));

          const badges = el("div", "hive-actions");
          if (entry.planGroup) {
            const pgBadge = makePlanGroupBadge(entry.planGroup, false);
            if (pgBadge) badges.append(pgBadge);
          }
          const paceBadge = makeRunwayPaceBadge(entry);
          if (paceBadge) badges.append(paceBadge);
          head.append(badges);
          row.append(head);

          const remText =
            entry.remainingFraction !== null && entry.remainingFraction !== undefined
              ? Math.round(Number(entry.remainingFraction) * 100) + "% left"
              : "no rolling window";
          const etaText =
            entry.projectedHoursToExhaustion !== null && entry.projectedHoursToExhaustion !== undefined
              ? "ETA ~" + fmtRunwayHours(entry.projectedHoursToExhaustion)
              : "ETA: safe";
          const resetText =
            entry.hoursUntilReset !== null && entry.hoursUntilReset !== undefined
              ? "resets in " + fmtRunwayHours(entry.hoursUntilReset)
              : "reset n/a";
          const burnPctText =
            typeof entry.burnRateFractionPerHour === "number" && entry.burnRateFractionPerHour > 0
              ? (entry.burnRateFractionPerHour * 100).toFixed(1) + "%/h"
              : "0%/h";
          const winHrs =
            entry.recentUsage && entry.recentUsage.windowHours
              ? entry.recentUsage.windowHours
              : runway.windowHours || fallbackWindowHours || 24;
          const winLabel = winHrs === 168 ? "7d" : String(winHrs) + "h";
          const usageRateText = entry.recentUsage
            ? fmtTokens(entry.recentUsage.tokensPerHour || 0) +
              " tok/h · $" +
              Number(entry.recentUsage.usdPerHour || 0).toFixed(2) +
              "/h (" +
              winLabel +
              ")"
            : winLabel + " burn";
          row.append(
            el(
              "div",
              "acc-sub",
              [remText, etaText + " vs " + resetText, "burn " + burnPctText, usageRateText].join(" · ")
            )
          );
          if (entry.recommendedAction) {
            row.append(el("div", "runway-action", entry.recommendedAction));
          }
          list.append(row);
        }
        wrap.append(list);
      }

      async function loadUsageRadar(forceRefresh) {
        const reqSeq = ++usageLoadSeq;
        const reqSession = sessionSeq;
        const sessionsEpochAtStart =
          typeof globalThis !== "undefined" &&
          globalThis.__headraceSessionsUi &&
          typeof globalThis.__headraceSessionsUi.getInteractionEpoch === "function"
            ? globalThis.__headraceSessionsUi.getInteractionEpoch()
            : 0;
        const btn = document.getElementById("refresh-usage-btn");
        const winSel = document.getElementById("usage-window-select");
        const windowHours = winSel && Number(winSel.value) === 168 ? 168 : 24;
        if (forceRefresh && btn) {
          btn.disabled = true;
          btn.textContent = "Refreshing...";
        }
        try {
          const url =
            "/api/usage?windowHours=" +
            String(windowHours) +
            (forceRefresh ? "&refresh=1" : "");
          const res = await fetchJsonSafe(url);
          if (reqSeq !== usageLoadSeq || reqSession !== sessionSeq) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
          const kpisEl = document.getElementById("usage-kpis");
          const tableWrap = document.getElementById("usage-table-wrap");
          const sessionsEl = document.getElementById("active-sessions-list");
          kpisEl.replaceChildren();
          tableWrap.replaceChildren();

          if (!res.ok) {
            renderUsageRunway(null, windowHours);
            if (
              typeof globalThis !== "undefined" &&
              globalThis.__headraceSessionsUi &&
              typeof globalThis.__headraceSessionsUi.clearSessionsView === "function"
            ) {
              globalThis.__headraceSessionsUi.clearSessionsView();
            } else {
              sessionsEl.replaceChildren();
            }
            if (
              typeof globalThis !== "undefined" &&
              globalThis.__headraceUsageReposUi &&
              typeof globalThis.__headraceUsageReposUi.clearUsageReposView === "function"
            ) {
              globalThis.__headraceUsageReposUi.clearUsageReposView();
            }
            if (
              typeof globalThis !== "undefined" &&
              globalThis.__headraceEfficiencyUi &&
              typeof globalThis.__headraceEfficiencyUi.clearEfficiencyView === "function"
            ) {
              globalThis.__headraceEfficiencyUi.clearEfficiencyView();
            }
            if (
              typeof globalThis !== "undefined" &&
              globalThis.__headraceForecastUi &&
              typeof globalThis.__headraceForecastUi.clearForecastView === "function"
            ) {
              globalThis.__headraceForecastUi.clearForecastView();
            }
            tableWrap.append(el("div", "out", "Usage unavailable: " + res.error));
            return;
          }
          const data = res.data;
          latestRunwayByKey = new Map();
          if (data.runway && Array.isArray(data.runway.entries)) {
            for (const entry of data.runway.entries) {
              if (!entry || !entry.accountId) continue;
              latestRunwayByKey.set(entry.accountId + ":" + (entry.poolId || ""), entry);
              if (!latestRunwayByKey.has(entry.accountId)) {
                latestRunwayByKey.set(entry.accountId, entry);
              }
            }
          }
          renderUsageRunway(data.runway || null, data.windowHours || windowHours);
          if (latestPoolData) {
            renderPoolList(latestPoolData, latestPoolReservations);
          }
          if (latestTelemetrySnapshot) {
            renderTelemetryGrid(latestTelemetrySnapshot);
          }

          const totals = data.totals || {};
          const activeSessions = Array.isArray(data.activeSessions) ? data.activeSessions : [];
          const stalledSessions = Array.isArray(data.stalledSessions) ? data.stalledSessions : [];

          const usageKpiItems = [
            ["Local Tokens (" + String(data.windowHours || windowHours) + "h)", fmtTokens(totals.totalLocalTokens || 0)],
            ["USD-Equivalent Spend", "$" + Number(totals.localEstimatedCostUsd || 0).toFixed(2)],
            ["Spillover Rescued", "$" + Number(totals.estimatedRescuedSpilloverUsd || 0).toFixed(2)],
            ["Total Avoided PAYG", "$" + Number(totals.estimatedAvoidedPaygUsd || 0).toFixed(2)],
            ["Active Sessions", String(activeSessions.length)],
            ["Stalled (429/Auth)", String(stalledSessions.length)],
          ];
          for (const [label, val] of usageKpiItems) {
            const box = el("div", "kpi");
            box.append(el("div", "label", label), el("div", "value", val));
            kpisEl.append(box);
          }

          const byModel = Array.isArray(data.byModel) ? data.byModel : [];
          if (byModel.length === 0) {
            tableWrap.append(el("div", "acc-sub", "No recent local model token burn recorded in window."));
          } else {
            const table = el("table", "data-table");
            const thead = document.createElement("thead");
            const hr = document.createElement("tr");
            for (const [col, cls] of [
              ["Provider", ""],
              ["Account", ""],
              ["Model", ""],
              ["Turns", "num"],
              ["In / Out", "num"],
              ["USD Eq.", "num"],
            ]) {
              const th = el("th", cls, col);
              hr.append(th);
            }
            thead.append(hr);
            table.append(thead);

            const tbody = document.createElement("tbody");
            for (const row of byModel.slice(0, 12)) {
              const tr = document.createElement("tr");
              tr.append(
                el("td", "", row.provider),
                el("td", "", row.accountLabel),
                el("td", "", row.model),
                el("td", "num", String(row.turns || 0)),
                el("td", "num", fmtTokens(row.inputTokens || 0) + " / " + fmtTokens(row.outputTokens || 0)),
                el("td", "num", "$" + Number(row.estimatedCostUsd || 0).toFixed(3))
              );
              tbody.append(tr);
            }
            table.append(tbody);
            tableWrap.append(table);
          }

          if (
            typeof globalThis !== "undefined" &&
            globalThis.__headraceSessionsUi &&
            typeof globalThis.__headraceSessionsUi.syncFromUsage === "function"
          ) {
            globalThis.__headraceSessionsUi.syncFromUsage(activeSessions, stalledSessions, {
              startedAtEpoch: sessionsEpochAtStart,
              forceRefresh: forceRefresh === true,
            });
          } else {
            sessionsEl.replaceChildren();
            if (activeSessions.length === 0 && stalledSessions.length === 0) {
              sessionsEl.append(el("div", "acc-sub", "No active or stalled CLI/IDE sessions detected right now."));
            } else {
              for (const s of activeSessions.slice(0, 8)) {
                const box = el("div", "session-item");
                const top = el("div", "dag-head");
                top.append(
                  el("strong", "", s.accountLabel || s.provider),
                  el("span", "badge healthy", s.provider + " · " + s.status)
                );
                box.append(top);
                const parts = ["id=" + String(s.sessionId || "").slice(0, 18)];
                if (s.model) parts.push("model=" + s.model);
                if (s.cwd) parts.push("dir=" + s.cwd);
                box.append(el("div", "acc-sub", parts.join(" · ")));
                sessionsEl.append(box);
              }
              for (const st of stalledSessions.slice(0, 6)) {
                const box = el("div", "session-item");
                const top = el("div", "dag-head");
                const rightWrap = el("div", "hive-actions");
                rightWrap.append(
                  el("span", "badge throttled", st.recommendedAccountId ? "handoff -> " + st.recommendedAccountId : "stalled")
                );
                if (st.sessionId) {
                  const handoffBtn = el("button", "secondary small", "Handoff");
                  if (typeof handoffBtn.addEventListener === "function") {
                    handoffBtn.addEventListener("click", () => {
                      if (
                        typeof globalThis !== "undefined" &&
                        globalThis.__headraceHandoffUi &&
                        typeof globalThis.__headraceHandoffUi.inspectSessionHandoff === "function"
                      ) {
                        void globalThis.__headraceHandoffUi.inspectSessionHandoff(String(st.sessionId));
                      }
                    });
                  }
                  rightWrap.append(handoffBtn);
                }
                top.append(
                  el("strong", "", "STALLED (" + st.tool + "): " + st.stopReason),
                  rightWrap
                );
                box.append(top);
                box.append(el("div", "acc-sub", String(st.detail || "").slice(0, 140)));
                sessionsEl.append(box);
              }
            }
          }
          if (
            typeof globalThis !== "undefined" &&
            globalThis.__headraceUsageReposUi &&
            typeof globalThis.__headraceUsageReposUi.renderUsageByRepo === "function"
          ) {
            globalThis.__headraceUsageReposUi.renderUsageByRepo(
              Array.isArray(data.byRepo) ? data.byRepo : [],
              data.windowHours || windowHours
            );
          }
          if (
            typeof globalThis !== "undefined" &&
            globalThis.__headraceEfficiencyUi &&
            typeof globalThis.__headraceEfficiencyUi.loadEfficiency === "function"
          ) {
            void globalThis.__headraceEfficiencyUi.loadEfficiency(
              data.windowHours || windowHours,
              forceRefresh === true
            );
          }
          if (
            typeof globalThis !== "undefined" &&
            globalThis.__headraceForecastUi &&
            typeof globalThis.__headraceForecastUi.loadForecast === "function"
          ) {
            void globalThis.__headraceForecastUi.loadForecast();
          }
        } finally {
          if (forceRefresh && btn && reqSession === sessionSeq && reqSeq === usageLoadSeq) {
            btn.disabled = false;
            btn.textContent = "Refresh Usage";
          }
        }
      }

      function setSwarmStatusPill(statusText, cls) {
        const pill = document.getElementById("swarm-status-pill");
        if (!pill) return;
        pill.className = "badge " + (cls || "family");
        pill.textContent = statusText;
      }

      function renderSwarmWorkerCards() {
        const grid = document.getElementById("swarm-workers-grid");
        grid.replaceChildren();
        for (const w of liveSwarmWorkers.values()) {
          const card = el("div", "worker-card");
          const head = el("div", "dag-head");
          head.append(el("strong", "", w.workerId + " · " + (w.title || w.role || "worker")));
          const statusCls =
            w.status === "completed"
              ? "healthy"
              : w.status === "failed" || w.status === "cancelled"
                ? "throttled"
                : w.status === "running"
                  ? "critical"
                  : "family";
          head.append(el("span", "badge " + statusCls, w.status || "pending"));
          card.append(head);

          const badges = el("div", "hive-actions");
          if (w.round) badges.append(el("span", "badge critical", "R" + String(w.round)));
          if (w.role) badges.append(el("span", "badge memory", w.role));
          if (w.accountId || w.accountLabel) {
            badges.append(el("span", "badge family", w.accountLabel || w.accountId));
          }
          if (w.modelId) badges.append(el("span", "badge family", w.modelId));
          if (w.family) badges.append(el("span", "badge healthy", w.family));
          if (w.poolId) badges.append(el("span", "badge memory", "pool: " + w.poolId));
          if (w.failovers && w.failovers > 0) {
            badges.append(el("span", "badge critical", "failover x" + w.failovers));
          }
          card.append(badges);

          if (w.error) {
            card.append(el("div", "acc-sub", "Error: " + w.error));
          }
          if (w.output) {
            card.append(el("div", "worker-out", w.output));
          }
          grid.append(card);
        }
      }

      function renderSwarmRecordView(record, dryRunPlan) {
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceReplayUi &&
          typeof globalThis.__headraceReplayUi.setActiveSwarm === "function"
        ) {
          globalThis.__headraceReplayUi.setActiveSwarm(
            !dryRunPlan && record && record.swarmId ? String(record.swarmId) : "",
          );
        }
        liveSwarmWorkers = new Map();
        if (dryRunPlan && Array.isArray(dryRunPlan.workers)) {
          for (const pw of dryRunPlan.workers) {
            liveSwarmWorkers.set(pw.workerId, {
              workerId: pw.workerId,
              role: pw.role,
              title: pw.title,
              round: pw.round,
              debaterSlot: pw.debaterSlot,
              status: pw.accountId ? "planned" : "unassigned",
              accountId: pw.accountId,
              accountLabel: pw.accountLabel,
              modelId: pw.modelId,
              family: pw.family,
              poolId: pw.poolId,
              failovers: 0,
              output: pw.explanation || "",
            });
          }
          if (dryRunPlan.synthesizer) {
            const sp = dryRunPlan.synthesizer;
            liveSwarmWorkers.set(sp.workerId || "synthesizer", {
              workerId: sp.workerId || "synthesizer",
              role: sp.role || "synthesizer",
              title: sp.title || "Synthesizer / Judge",
              status: sp.accountId ? "planned" : "unassigned",
              accountId: sp.accountId,
              accountLabel: sp.accountLabel,
              modelId: sp.modelId,
              family: sp.family,
              poolId: sp.poolId,
              failovers: 0,
              output: sp.explanation || "",
            });
          }
          renderSwarmWorkerCards();
          const synthOut = document.getElementById("swarm-synthesis-out");
          synthOut.textContent = [
            "DRY-RUN SWARM PLAN (" + dryRunPlan.topology + ", preset=" + dryRunPlan.preset + ")",
            "  Model families:        " + ((dryRunPlan.modelFamilies || []).join(", ") || "none"),
            "  Estimated PAYG cost:   $" + Number(dryRunPlan.totalEstimatedCostUsd || 0).toFixed(4),
            "  Avoided PAYG savings:  $" + Number(dryRunPlan.totalEstimatedAvoidedPaygUsd || 0).toFixed(4),
            dryRunPlan.advisories && dryRunPlan.advisories.length
              ? "  Advisories:            " + dryRunPlan.advisories.join(" | ")
              : "",
          ].filter(Boolean).join("\\n");
          synthOut.style.display = "block";
          return;
        }

        if (!record) return;
        const results = Array.isArray(record.results) ? record.results : [];
        for (const r of results) {
          liveSwarmWorkers.set(r.workerId, {
            workerId: r.workerId,
            role: r.role,
            title: r.title,
            round: r.round,
            debaterSlot: r.debaterSlot,
            status: r.status,
            accountId: r.accountId,
            accountLabel: r.accountLabel,
            modelId: r.modelId,
            family: r.family,
            failovers: r.attempts && r.attempts > 1 ? r.attempts - 1 : 0,
            output: r.output || "",
            error: r.error || "",
          });
        }
        if (record.synthesis) {
          const s = record.synthesis;
          liveSwarmWorkers.set(s.workerId || "synthesizer", {
            workerId: s.workerId || "synthesizer",
            role: s.role || "synthesizer",
            title: s.title || "Synthesizer / Judge",
            status: s.status,
            accountId: s.accountId,
            accountLabel: s.accountLabel,
            modelId: s.modelId,
            family: s.family,
            failovers: s.attempts && s.attempts > 1 ? s.attempts - 1 : 0,
            output: s.output || "",
            error: s.error || "",
          });
        }
        renderSwarmWorkerCards();

        const synthOut = document.getElementById("swarm-synthesis-out");
        const finalText =
          (record.synthesis && record.synthesis.output) ||
          record.summary ||
          record.error ||
          "";
        if (finalText) {
          synthOut.textContent = finalText;
          synthOut.style.display = "block";
        }
      }

      async function loadRecentSwarms() {
        const reqSeq = ++swarmsLoadSeq;
        const reqSession = sessionSeq;
        const res = await fetchJsonSafe("/api/swarms?limit=8");
        if (reqSeq !== swarmsLoadSeq || reqSession !== sessionSeq) return;
        if (res.status === 401) {
          handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
          return;
        }
        const strip = document.getElementById("swarms-recent-strip");
        strip.replaceChildren();
        if (!res.ok || !Array.isArray(res.data.swarms) || res.data.swarms.length === 0) {
          strip.style.display = "none";
          return;
        }
        strip.style.display = "flex";
        strip.append(
          el(
            "span",
            "badge memory",
            "SWARMS (" + String(res.data.activeCount || 0) + "/" + String(res.data.maxActiveSwarms || 4) + " active)"
          )
        );
        for (const sw of res.data.swarms.slice(0, 6)) {
          const btn = el(
            "button",
            "chip-btn",
            sw.swarmId + " [" + sw.topology + ":" + sw.status + " " + sw.completedWorkers + "/" + sw.workerCount + "]"
          );
          btn.addEventListener("click", () => {
            void inspectSwarm(sw.swarmId);
          });
          strip.append(btn);
        }
      }

      async function inspectSwarm(swarmId) {
        const reqSession = sessionSeq;
        const res = await fetchJsonSafe("/api/swarms/" + encodeURIComponent(swarmId));
        if (reqSession !== sessionSeq) return;
        if (res.status === 401) {
          handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
          return;
        }
        if (!res.ok) return;
        const rec = res.data;
        const cls =
          rec.status === "completed"
            ? "healthy"
            : rec.status === "failed" || rec.status === "cancelled"
              ? "throttled"
              : "critical";
        setSwarmStatusPill(rec.swarmId + " · " + rec.status, cls);
        renderSwarmRecordView(rec, null);
        const logEl = document.getElementById("swarm-events-log");
        if (Array.isArray(rec.events) && rec.events.length > 0) {
          logEl.textContent = rec.events
            .slice(-20)
            .map((e) => "[" + e.kind + "] " + (e.workerId ? e.workerId + ": " : "") + e.message)
            .join("\\n");
          logEl.style.display = "block";
        }
      }

      async function streamSwarmEvents(swarmId, reqSession, reqStreamSeq) {
        if (activeSwarmStreamAbort) {
          try { activeSwarmStreamAbort.abort(); } catch {}
          activeSwarmStreamAbort = null;
        }
        const controller = new AbortController();
        activeSwarmStreamAbort = controller;
        const isCurrent = () => reqSession === sessionSeq && reqStreamSeq === swarmStreamSeq;
        const logEl = document.getElementById("swarm-events-log");
        const cancelBtn = document.getElementById("swarm-cancel-btn");
        const launchBtn = document.getElementById("swarm-launch-btn");

        try {
          const res = await fetch("/api/swarms/" + encodeURIComponent(swarmId) + "/events", {
            headers: authHeaders({ accept: "text/event-stream" }),
            signal: controller.signal,
          });
          if (!isCurrent()) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
          if (!res.ok || !res.body) {
            setSwarmStatusPill(swarmId + " · stream error", "throttled");
            return;
          }

          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          let currentEvent = "";

          const handleFrame = (rawLine) => {
            if (!isCurrent()) return;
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
            const rawPayload = line.slice(5).trim();
            if (!rawPayload) return;
            let parsed;
            try {
              parsed = JSON.parse(rawPayload);
            } catch {
              return;
            }

            if (currentEvent === "swarm_snapshot") {
              const cls =
                parsed.status === "completed"
                  ? "healthy"
                  : parsed.status === "failed" || parsed.status === "cancelled"
                    ? "throttled"
                    : "critical";
              setSwarmStatusPill(swarmId + " · " + parsed.status, cls);
              renderSwarmRecordView(parsed, null);
              return;
            }

            const kind = parsed.kind || currentEvent;
            liveSwarmEvents.push(
              "[" + kind + "] " + (parsed.workerId ? parsed.workerId + ": " : "") + (parsed.message || "")
            );
            if (liveSwarmEvents.length > 40) liveSwarmEvents.shift();
            logEl.textContent = liveSwarmEvents.join("\\n");
            logEl.style.display = "block";

            if (parsed.workerId) {
              const existing = liveSwarmWorkers.get(parsed.workerId) || {
                workerId: parsed.workerId,
                role: parsed.role || "worker",
                title: parsed.workerId,
                status: "pending",
                failovers: 0,
                output: "",
                error: "",
              };
              if (parsed.role) existing.role = parsed.role;
              if (parsed.accountId) existing.accountId = parsed.accountId;
              if (parsed.modelId) existing.modelId = parsed.modelId;
              if (parsed.data && parsed.data.family) existing.family = parsed.data.family;
              if (parsed.data && parsed.data.poolId) existing.poolId = parsed.data.poolId;
              if (parsed.data && typeof parsed.data.round === "number") existing.round = parsed.data.round;
              if (parsed.data && typeof parsed.data.debaterSlot === "number") existing.debaterSlot = parsed.data.debaterSlot;
              if (kind === "worker_started" || kind === "synthesizer_started") existing.status = "running";
              else if (kind === "worker_completed" || kind === "synthesizer_completed") existing.status = "completed";
              else if (kind === "worker_failed") {
                existing.status = "failed";
                existing.error = parsed.message || "failed";
              } else if (kind === "worker_failover") {
                existing.failovers = (existing.failovers || 0) + 1;
              } else if (kind === "worker_output" && parsed.data && typeof parsed.data.delta === "string") {
                existing.output = (existing.output || "") + parsed.data.delta;
              }
              liveSwarmWorkers.set(parsed.workerId, existing);
              renderSwarmWorkerCards();
            }

            if (kind === "swarm_completed") setSwarmStatusPill(swarmId + " · completed", "healthy");
            else if (kind === "swarm_failed") setSwarmStatusPill(swarmId + " · failed", "throttled");
            else if (kind === "swarm_cancelled") setSwarmStatusPill(swarmId + " · cancelled", "throttled");
          };

          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done || !isCurrent()) break;
              buf += decoder.decode(value, { stream: true });
              const lines = buf.split("\\n");
              buf = lines.pop() || "";
              for (const rawLine of lines) handleFrame(rawLine);
            }
            if (isCurrent()) {
              buf += decoder.decode();
              if (buf.trim()) handleFrame(buf);
            }
          } finally {
            try { await reader.cancel(); } catch {}
          }
          if (isCurrent()) {
            await Promise.all([loadRecentSwarms(), loadPool(), loadUsageRadar(false)]);
          }
        } catch (err) {
          if (!isCurrent()) return;
          if (err && err.name === "AbortError") return;
          setSwarmStatusPill(swarmId + " · stream closed", "critical");
        } finally {
          if (activeSwarmStreamAbort === controller) {
            activeSwarmStreamAbort = null;
          }
          if (isCurrent()) {
            activeSwarmId = "";
            if (cancelBtn) {
              cancelBtn.disabled = true;
              cancelBtn.textContent = "Cancel Swarm";
            }
            if (launchBtn) {
              launchBtn.disabled = false;
              launchBtn.textContent = "Launch Swarm";
            }
          }
        }
      }

      async function launchSwarm() {
        const reqSession = sessionSeq;
        const reqStreamSeq = ++swarmStreamSeq;
        const goal = document.getElementById("swarm-goal").value.trim();
        const topology = document.getElementById("swarm-topology").value;
        const preset = document.getElementById("swarm-preset").value;
        const parallelRaw = Number(document.getElementById("swarm-parallel").value || "3");
        const maxParallel = Number.isInteger(parallelRaw) && parallelRaw >= 1 && parallelRaw <= 8 ? parallelRaw : 3;
        const crossFamily = document.getElementById("swarm-cross-family").checked;
        const dryRun = document.getElementById("swarm-dry-run").checked;
        const launchBtn = document.getElementById("swarm-launch-btn");
        const cancelBtn = document.getElementById("swarm-cancel-btn");
        const synthOut = document.getElementById("swarm-synthesis-out");
        const logEl = document.getElementById("swarm-events-log");

        if (!goal) {
          synthOut.textContent = "Enter a Swarm goal first.";
          synthOut.style.display = "block";
          return;
        }

        launchBtn.disabled = true;
        launchBtn.textContent = dryRun ? "Planning..." : "Launching...";
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceReplayUi &&
          typeof globalThis.__headraceReplayUi.setActiveSwarm === "function"
        ) {
          globalThis.__headraceReplayUi.setActiveSwarm("");
        }
        liveSwarmWorkers = new Map();
        liveSwarmEvents = [];
        document.getElementById("swarm-workers-grid").replaceChildren();
        logEl.textContent = "";
        logEl.style.display = "none";
        synthOut.textContent = "";
        synthOut.style.display = "none";

        try {
          const payload = {
            goal,
            topology,
            preset,
            maxParallel,
            crossFamily,
            dryRun,
          };
          if (topology === "fanout" || topology === "debate") payload.fanoutCount = maxParallel;
          if (
            topology === "debate" &&
            typeof globalThis !== "undefined" &&
            globalThis.__headraceDebateUi &&
            typeof globalThis.__headraceDebateUi.getDebateLaunchPatch === "function"
          ) {
            Object.assign(payload, globalThis.__headraceDebateUi.getDebateLaunchPatch(topology));
          }

          const res = await fetchJsonSafe(
            "/api/swarms",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            },
            !dryRun
          );
          if (reqSession !== sessionSeq || reqStreamSeq !== swarmStreamSeq) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
          if (!res.ok) {
            if (
              typeof globalThis !== "undefined" &&
              globalThis.__headraceReplayUi &&
              typeof globalThis.__headraceReplayUi.setActiveSwarm === "function"
            ) {
              globalThis.__headraceReplayUi.setActiveSwarm("");
            }
            setSwarmStatusPill("error", "throttled");
            synthOut.textContent = "Swarm launch error: " + res.error;
            synthOut.style.display = "block";
            launchBtn.disabled = false;
            launchBtn.textContent = "Launch Swarm";
            return;
          }

          if (res.data.dryRun) {
            setSwarmStatusPill(res.data.swarmId + " · dry-run", "memory");
            renderSwarmRecordView(res.data.record, res.data.plan);
            launchBtn.disabled = false;
            launchBtn.textContent = "Launch Swarm";
            return;
          }

          activeSwarmId = res.data.swarmId;
          setSwarmStatusPill(activeSwarmId + " · running", "critical");
          launchBtn.textContent = "Running...";
          renderSwarmRecordView(res.data.record, null);
          if (cancelBtn) {
            cancelBtn.disabled = false;
            cancelBtn.textContent = "Cancel Swarm";
          }
          void loadRecentSwarms();
          void streamSwarmEvents(activeSwarmId, reqSession, reqStreamSeq);
        } catch (err) {
          if (reqSession !== sessionSeq || reqStreamSeq !== swarmStreamSeq) return;
          if (
            typeof globalThis !== "undefined" &&
            globalThis.__headraceReplayUi &&
            typeof globalThis.__headraceReplayUi.setActiveSwarm === "function"
          ) {
            globalThis.__headraceReplayUi.setActiveSwarm("");
          }
          setSwarmStatusPill("error", "throttled");
          synthOut.textContent = "Swarm error: " + (err && err.message ? err.message : String(err));
          synthOut.style.display = "block";
          launchBtn.disabled = false;
          launchBtn.textContent = "Launch Swarm";
        }
      }

      async function cancelActiveSwarm() {
        if (!activeSwarmId) return;
        const reqSession = sessionSeq;
        const targetId = activeSwarmId;
        const cancelBtn = document.getElementById("swarm-cancel-btn");
        cancelBtn.disabled = true;
        cancelBtn.textContent = "Cancelling...";
        try {
          const res = await fetchJsonSafe(
            "/api/swarms/" + encodeURIComponent(targetId) + "/cancel",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({}),
            },
            true
          );
          if (reqSession !== sessionSeq) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
          if (!res.ok) {
            const synthOut = document.getElementById("swarm-synthesis-out");
            synthOut.textContent = "Cancel error: " + res.error;
            synthOut.style.display = "block";
            cancelBtn.disabled = false;
            cancelBtn.textContent = "Cancel Swarm";
          }
        } catch {
          if (reqSession === sessionSeq) {
            cancelBtn.disabled = false;
            cancelBtn.textContent = "Cancel Swarm";
          }
        }
      }

      async function runQuickActionAsk() {
        const modelSel = document.getElementById("qa-ask-model");
        const promptInput = document.getElementById("qa-ask-prompt");
        const btn = document.getElementById("qa-ask-send-btn");
        const provEl = document.getElementById("qa-ask-provenance");
        const outEl = document.getElementById("qa-ask-output");
        const model = (modelSel && modelSel.value) || "auto";
        const prompt = promptInput ? promptInput.value.trim() : "";
        if (!prompt) {
          if (outEl) {
            outEl.textContent = "Enter a prompt first.";
            outEl.style.display = "block";
          }
          return;
        }
        if (activeQaAskAbort) {
          try { activeQaAskAbort.abort(); } catch {}
          activeQaAskAbort = null;
        }
        const controller = new AbortController();
        activeQaAskAbort = controller;
        const reqAskSeq = ++qaAskSeq;
        const reqSession = sessionSeq;
        const isCurrent = () => reqAskSeq === qaAskSeq && reqSession === sessionSeq;

        if (btn) {
          btn.disabled = true;
          btn.textContent = "Asking...";
        }
        if (provEl) provEl.replaceChildren();
        if (outEl) {
          outEl.textContent = "";
          outEl.style.display = "block";
        }
        try {
          const res = await fetch("/v1/chat/completions", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            signal: controller.signal,
            body: JSON.stringify({
              model,
              stream: false,
              messages: [{ role: "user", content: prompt }],
            }),
          });
          if (!isCurrent()) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
          const acc = res.headers && typeof res.headers.get === "function" ? res.headers.get("x-headrace-account") : null;
          const mod = res.headers && typeof res.headers.get === "function" ? res.headers.get("x-headrace-model") : null;
          const scr = res.headers && typeof res.headers.get === "function" ? res.headers.get("x-headrace-score") : null;
          const pre = res.headers && typeof res.headers.get === "function" ? res.headers.get("x-headrace-preset") : null;
          if (provEl) {
            if (acc) provEl.append(el("span", "badge healthy", "account: " + acc));
            if (mod) provEl.append(el("span", "badge family", "model: " + mod));
            if (scr) provEl.append(el("span", "badge memory", "score: " + scr));
            if (pre) provEl.append(el("span", "badge family", "preset: " + pre));
          }
          if (!res.ok) {
            const errBody = await res.json().catch(() => null);
            if (!isCurrent()) return;
            if (outEl) outEl.textContent = extractApiError(errBody, res.status);
            return;
          }
          const data = await res.json().catch(() => null);
          if (!isCurrent()) return;
          const text =
            data && data.choices && data.choices[0] && data.choices[0].message
              ? data.choices[0].message.content
              : "";
          if (outEl) outEl.textContent = text || "(empty response)";
          await loadPool();
        } catch (err) {
          if (!isCurrent()) return;
          if (err && err.name === "AbortError") return;
          if (outEl) outEl.textContent = "Quick Ask failed: " + (err && err.message ? err.message : String(err));
        } finally {
          if (activeQaAskAbort === controller) {
            activeQaAskAbort = null;
          }
          if (isCurrent() && btn) {
            btn.disabled = false;
            btn.textContent = "Run Ask";
          }
        }
      }

      async function runQuickActionRoute() {
        const clsEl = document.getElementById("qa-route-class");
        const presetEl = document.getElementById("qa-route-preset");
        const weightEl = document.getElementById("qa-route-weight");
        const btn = document.getElementById("qa-route-run-btn");
        const outEl = document.getElementById("qa-route-output");
        if (activeQaRouteAbort) {
          try { activeQaRouteAbort.abort(); } catch {}
          activeQaRouteAbort = null;
        }
        const controller = new AbortController();
        activeQaRouteAbort = controller;
        const reqRouteSeq = ++qaRouteSeq;
        const reqSession = sessionSeq;
        const isCurrent = () => reqRouteSeq === qaRouteSeq && reqSession === sessionSeq;

        if (btn) {
          btn.disabled = true;
          btn.textContent = "Explaining...";
        }
        try {
          const activeQaProfileId =
            typeof globalThis !== "undefined" &&
            globalThis.__headraceProfilesUi &&
            typeof globalThis.__headraceProfilesUi.getActiveQaRouteProfileId === "function"
              ? globalThis.__headraceProfilesUi.getActiveQaRouteProfileId()
              : "";
          const res = await fetchJsonSafe("/api/route/explain", {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal: controller.signal,
            body: JSON.stringify({
              promptSummary: "Quick-Action route check",
              taskClass: (clsEl && clsEl.value) || "backend_implementation",
              preset: (presetEl && presetEl.value) || "balanced",
              weight: (weightEl && weightEl.value) || "medium",
              ...(activeQaProfileId ? { profile: activeQaProfileId } : {}),
            }),
          });
          if (!isCurrent()) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
          if (outEl) outEl.style.display = "block";
          if (!res.ok) {
            if (outEl) outEl.textContent = res.error;
            return;
          }
          const d = res.data || {};
          const ranked = Array.isArray(d.rankedCandidates) ? d.rankedCandidates : [];
          const top = d.selected || ranked[0] || null;
          const runnerUp =
            ranked.find(
              (c) =>
                !top ||
                c.accountId !== top.accountId ||
                c.modelId !== top.modelId
            ) || null;
          const lines = [];
          if (top && top.breakdown) {
            lines.push(
              "TOP CHOICE: " +
                top.accountId +
                " / " +
                top.modelId +
                " · score=" +
                Number(top.breakdown.totalScore || 0).toFixed(3) +
                " (eval=" +
                Number(top.breakdown.evalScore || 0).toFixed(2) +
                ", spill=" +
                Number(top.breakdown.spilloverUrgency || 0).toFixed(2) +
                ", burst=" +
                Number(top.breakdown.burstHeadroom || 0).toFixed(2) +
                ")"
            );
          } else {
            lines.push("TOP CHOICE: (none)");
          }
          if (runnerUp && runnerUp.breakdown) {
            lines.push(
              "RUNNER-UP:  " +
                runnerUp.accountId +
                " / " +
                runnerUp.modelId +
                " · score=" +
                Number(runnerUp.breakdown.totalScore || 0).toFixed(3)
            );
          } else {
            lines.push("RUNNER-UP:  (none)");
          }
          if (d.explanation) lines.push("", d.explanation);
          if (outEl) outEl.textContent = lines.join("\\n");
        } catch (err) {
          if (!isCurrent()) return;
          if (err && err.name === "AbortError") return;
          if (outEl) {
            outEl.style.display = "block";
            outEl.textContent = "Quick Route failed: " + (err && err.message ? err.message : String(err));
          }
        } finally {
          if (activeQaRouteAbort === controller) {
            activeQaRouteAbort = null;
          }
          if (isCurrent() && btn) {
            btn.disabled = false;
            btn.textContent = "Explain Route";
          }
        }
      }

      async function runQuickActionSwarm() {
        const goalEl = document.getElementById("qa-swarm-goal");
        const topoEl = document.getElementById("qa-swarm-topology");
        const dryRunEl = document.getElementById("qa-swarm-dry-run");
        const btn = document.getElementById("qa-swarm-launch-btn");
        const outEl = document.getElementById("qa-swarm-output");
        const goal = goalEl ? goalEl.value.trim() : "";
        const topology = (topoEl && topoEl.value) || "fanout";
        const dryRun = Boolean(dryRunEl && dryRunEl.checked);
        if (!goal) {
          if (outEl) {
            outEl.textContent = "Enter a Swarm goal first.";
            outEl.style.display = "block";
          }
          return;
        }
        const reqSession = sessionSeq;
        const reqQaSeq = ++qaSwarmSeq;
        const reqStreamSeq = ++swarmStreamSeq;
        if (btn) {
          btn.disabled = true;
          btn.textContent = dryRun ? "Planning..." : "Launching...";
        }
        if (outEl) {
          outEl.textContent = "";
          outEl.style.display = "block";
        }
        const swarmLaunchBtn = document.getElementById("swarm-launch-btn");
        const swarmCancelBtn = document.getElementById("swarm-cancel-btn");
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceReplayUi &&
          typeof globalThis.__headraceReplayUi.setActiveSwarm === "function"
        ) {
          globalThis.__headraceReplayUi.setActiveSwarm("");
        }
        liveSwarmWorkers = new Map();
        liveSwarmEvents = [];
        const workersGrid = document.getElementById("swarm-workers-grid");
        if (workersGrid) workersGrid.replaceChildren();
        const logEl = document.getElementById("swarm-events-log");
        if (logEl) {
          logEl.textContent = "";
          logEl.style.display = "none";
        }
        const synthOut = document.getElementById("swarm-synthesis-out");
        if (synthOut) {
          synthOut.textContent = "";
          synthOut.style.display = "none";
        }
        try {
          const payload = {
            goal,
            topology,
            preset: "balanced",
            maxParallel: 3,
            crossFamily: true,
            dryRun,
          };
          if (topology === "fanout" || topology === "debate") payload.fanoutCount = 3;
          if (topology === "debate") payload.rounds = 2;
          const res = await fetchJsonSafe(
            "/api/swarms",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            },
            !dryRun
          );
          if (reqSession !== sessionSeq || reqQaSeq !== qaSwarmSeq || reqStreamSeq !== swarmStreamSeq) return;
          if (res.status === 401) {
            handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            return;
          }
          if (!res.ok) {
            if (outEl) outEl.textContent = "Swarm error: " + res.error;
            return;
          }
          if (res.data.dryRun) {
            setSwarmStatusPill(res.data.swarmId + " · dry-run", "memory");
            renderSwarmRecordView(res.data.record, res.data.plan);
            if (outEl) {
              outEl.textContent =
                "Dry-run planned " +
                res.data.swarmId +
                " (" +
                topology +
                ") — details rendered in Swarm Mission Control.";
            }
            return;
          }
          activeSwarmId = res.data.swarmId;
          setSwarmStatusPill(activeSwarmId + " · running", "critical");
          if (swarmLaunchBtn) {
            swarmLaunchBtn.disabled = true;
            swarmLaunchBtn.textContent = "Running...";
          }
          renderSwarmRecordView(res.data.record, null);
          if (swarmCancelBtn) {
            swarmCancelBtn.disabled = false;
            swarmCancelBtn.textContent = "Cancel Swarm";
          }
          if (outEl) {
            outEl.textContent =
              "Launched live swarm " + activeSwarmId + " (" + topology + ") — streaming in Swarm Mission Control.";
          }
          void loadRecentSwarms();
          void streamSwarmEvents(activeSwarmId, reqSession, reqStreamSeq);
          jumpToSection("swarm-card");
        } catch (err) {
          if (reqSession !== sessionSeq || reqQaSeq !== qaSwarmSeq) return;
          if (outEl) outEl.textContent = "Quick Swarm failed: " + (err && err.message ? err.message : String(err));
        } finally {
          if (reqSession === sessionSeq && reqQaSeq === qaSwarmSeq && btn) {
            btn.disabled = false;
            btn.textContent = "Launch Swarm";
          }
        }
      }

      function handleTopSyncNow() {
        if (authRequiredMode && !gatewayAuthToken) {
          showToolbarHint("Gateway locked — paste your Bearer token below to unlock before syncing.");
          const authInput = document.getElementById("auth-token-input");
          safeScrollIntoView(authInput || document.getElementById("auth-banner"));
          safeFocus(authInput);
          return;
        }
        if (canMutateAdmin()) {
          hideToolbarHint();
          void syncLocalSubscriptions();
          return;
        }
        const bar = document.getElementById("pool-admin-bar");
        const adminInput = document.getElementById("admin-token-input");
        if (poolAdminMode === "admin_token") {
          if (bar) bar.style.display = "flex";
          if (adminInput) adminInput.style.display = "";
          showToolbarHint("Pool admin locked — paste X-Headrace-Admin-Token below and click Unlock Pool Admin to sync.");
          safeScrollIntoView(adminInput || bar || document.getElementById("pool-card"));
          safeFocus(adminInput);
        } else {
          showToolbarHint("HTTP sync is disabled in cli_only mode — start gateway with --admin-token-file or run 'headrace telemetry sync'.");
          safeScrollIntoView(bar || document.getElementById("pool-card"));
          safeFocus(adminInput);
        }
      }

      async function refreshAllCockpit() {
        if (authRequiredMode && !gatewayAuthToken) {
          showToolbarHint("Unlock the gateway first to refresh live telemetry.");
          return;
        }
        hideToolbarHint();
        await Promise.all([
          loadPool(),
          loadGatewayHealth(),
          loadInfraHealth(true),
          loadLocalTelemetry(true),
          loadUsageRadar(true),
          typeof loadAlerts === "function" ? loadAlerts() : Promise.resolve(),
          typeof loadHistoryAnalytics === "function" ? loadHistoryAnalytics() : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCostsUi &&
          typeof globalThis.__headraceCostsUi.loadCosts === "function"
            ? globalThis.__headraceCostsUi.loadCosts()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCalibrationUi &&
          typeof globalThis.__headraceCalibrationUi.loadCalibration === "function"
            ? globalThis.__headraceCalibrationUi.loadCalibration()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceRecipesUi &&
          typeof globalThis.__headraceRecipesUi.loadRecipes === "function"
            ? globalThis.__headraceRecipesUi.loadRecipes()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceGuardrailsUi &&
          typeof globalThis.__headraceGuardrailsUi.loadGuardrails === "function"
            ? globalThis.__headraceGuardrailsUi.loadGuardrails()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceProfilesUi &&
          typeof globalThis.__headraceProfilesUi.loadProfiles === "function"
            ? globalThis.__headraceProfilesUi.loadProfiles()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceSchedulerUi &&
          typeof globalThis.__headraceSchedulerUi.loadSchedulerMission === "function"
            ? globalThis.__headraceSchedulerUi.loadSchedulerMission()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCatalogUi &&
          typeof globalThis.__headraceCatalogUi.loadCatalog === "function"
            ? globalThis.__headraceCatalogUi.loadCatalog()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceWorkspacesUi &&
          typeof globalThis.__headraceWorkspacesUi.loadWorkspaces === "function"
            ? globalThis.__headraceWorkspacesUi.loadWorkspaces()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceNotificationsUi &&
          typeof globalThis.__headraceNotificationsUi.loadNotifications === "function"
            ? globalThis.__headraceNotificationsUi.loadNotifications()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceDrillUi &&
          typeof globalThis.__headraceDrillUi.loadDrillScenarios === "function"
            ? globalThis.__headraceDrillUi.loadDrillScenarios()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceReportUi &&
          typeof globalThis.__headraceReportUi.loadReport === "function"
            ? globalThis.__headraceReportUi.loadReport()
            : Promise.resolve(),
          typeof globalThis !== "undefined" && globalThis.__headraceArenaUi
            ? globalThis.__headraceArenaUi.loadRecentArenas()
            : Promise.resolve(),
        ]);
      }

      function handleGlobalKeydown(ev) {
        if (!ev) return;
        const key = typeof ev.key === "string" ? ev.key : "";
        const lowerKey = key.toLowerCase();
        const hasMod = Boolean(ev.metaKey || ev.ctrlKey);
        const target = ev.target || null;
        const targetTag = target ? String(target.tagName || target.tag || "").toUpperCase() : "";
        const isFormControl =
          targetTag === "INPUT" ||
          targetTag === "TEXTAREA" ||
          targetTag === "SELECT" ||
          Boolean(target && target.isContentEditable);

        if (key === "Escape") {
          const closed = closeQuickOverlays();
          if (closed && typeof ev.preventDefault === "function") ev.preventDefault();
          return;
        }
        if (hasMod && lowerKey === "k") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          toggleQuickActionDrawer();
          return;
        }
        if (isFormControl || hasMod || ev.altKey) return;

        if (lowerKey === "k") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          toggleQuickActionDrawer();
        } else if (lowerKey === "r") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          void refreshAllCockpit();
        } else if (lowerKey === "s") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          handleTopSyncNow();
        } else if (key === "?") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          toggleShortcutsHelpBar();
        } else if (key === "1") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          jumpToSection("telemetry-card");
        } else if (key === "2") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          jumpToSection("usage-card");
        } else if (key === "3") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          jumpToSection("swarm-card");
        } else if (key === "4") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          jumpToSection("pool-card");
        } else if (key === "5") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          jumpToSection("hive-card");
        } else if (key === "7") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          jumpToSection("alerts-card");
        } else if (key === "8") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          jumpToSection("history-card");
        } else if (key === "9") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          jumpToSection("calibration-card");
        } else if (key === "0") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          jumpToSection("guardrails-card");
        }
      }

      async function unlockWithToken() {
        const input = document.getElementById("auth-token-input");
        const supplied = input.value.trim();
        if (!supplied) {
          showAuthBanner("Paste a non-empty Bearer token from $HEADRACE_HOME/vault/gateway-auth.token (or vault/gateway.token).", true);
          return;
        }
        gatewayAuthToken = supplied;
        input.value = "";
        const ok = await loadPool();
        if (ok) {
          hideToolbarHint();
          await Promise.all([
            loadGatewayHealth(),
            loadInfraHealth(false),
            loadLocalTelemetry(false),
            loadUsageRadar(false),
            loadRecentSwarms(),
            typeof loadAlerts === "function" ? loadAlerts() : Promise.resolve(),
            typeof loadHistoryAnalytics === "function" ? loadHistoryAnalytics() : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCostsUi &&
          typeof globalThis.__headraceCostsUi.loadCosts === "function"
            ? globalThis.__headraceCostsUi.loadCosts()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCalibrationUi &&
          typeof globalThis.__headraceCalibrationUi.loadCalibration === "function"
            ? globalThis.__headraceCalibrationUi.loadCalibration()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceRecipesUi &&
          typeof globalThis.__headraceRecipesUi.loadRecipes === "function"
            ? globalThis.__headraceRecipesUi.loadRecipes()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceGuardrailsUi &&
          typeof globalThis.__headraceGuardrailsUi.loadGuardrails === "function"
            ? globalThis.__headraceGuardrailsUi.loadGuardrails()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceProfilesUi &&
          typeof globalThis.__headraceProfilesUi.loadProfiles === "function"
            ? globalThis.__headraceProfilesUi.loadProfiles()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceSchedulerUi &&
          typeof globalThis.__headraceSchedulerUi.loadSchedulerMission === "function"
            ? globalThis.__headraceSchedulerUi.loadSchedulerMission()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCatalogUi &&
          typeof globalThis.__headraceCatalogUi.loadCatalog === "function"
            ? globalThis.__headraceCatalogUi.loadCatalog()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceWorkspacesUi &&
          typeof globalThis.__headraceWorkspacesUi.loadWorkspaces === "function"
            ? globalThis.__headraceWorkspacesUi.loadWorkspaces()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceNotificationsUi &&
          typeof globalThis.__headraceNotificationsUi.loadNotifications === "function"
            ? globalThis.__headraceNotificationsUi.loadNotifications()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceDrillUi &&
          typeof globalThis.__headraceDrillUi.loadDrillScenarios === "function"
            ? globalThis.__headraceDrillUi.loadDrillScenarios()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceReportUi &&
          typeof globalThis.__headraceReportUi.loadReport === "function"
            ? globalThis.__headraceReportUi.loadReport()
            : Promise.resolve(),
            typeof globalThis !== "undefined" && globalThis.__headraceArenaUi
              ? globalThis.__headraceArenaUi.loadRecentArenas()
              : Promise.resolve(),
            runRoute(),
            runCompose(),
            runHiveQuery(),
          ]);
          if (typeof connectAlertsStream === "function") {
            void connectAlertsStream();
          }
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
        hideToolbarHint();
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
        healthLoadSeq += 1;
        telemetryLoadSeq += 1;
        usageLoadSeq += 1;
        infraLoadSeq += 1;
        syncActionSeq += 1;
        swarmsLoadSeq += 1;
        swarmStreamSeq += 1;
        routeSeq += 1;
        composeSeq += 1;
        chatSeq += 1;
        qaAskSeq += 1;
        qaRouteSeq += 1;
        qaSwarmSeq += 1;
        hiveQuerySeq += 1;
        hiveCoordSeq += 1;
        if (activeChatAbort) {
          try { activeChatAbort.abort(); } catch {}
          activeChatAbort = null;
        }
        if (activeQaAskAbort) {
          try { activeQaAskAbort.abort(); } catch {}
          activeQaAskAbort = null;
        }
        if (activeQaRouteAbort) {
          try { activeQaRouteAbort.abort(); } catch {}
          activeQaRouteAbort = null;
        }
        if (activeSwarmStreamAbort) {
          try { activeSwarmStreamAbort.abort(); } catch {}
          activeSwarmStreamAbort = null;
        }
        activeSwarmId = "";
        liveSwarmWorkers = new Map();
        liveSwarmEvents = [];
        latestRunwayByKey = new Map();
        latestAutoSync = null;
        latestAgswitchProfile = "";
        latestTelemetryProviders = [];
        latestPoolData = null;
        latestPoolReservations = null;
        latestTelemetrySnapshot = null;
        poolAdminMode = "cli_only";
        updatePoolAdminControls();
        const exportLink = document.getElementById("export-csv-link");
        if (exportLink) exportLink.style.display = "none";
        document.getElementById("lock-gateway-btn").style.display = "none";
        clearDashboardDataViews();
        showAuthBanner("Dashboard locked. Paste your Bearer token to unlock again.", true);
      }

      document.getElementById("top-sync-now-btn").addEventListener("click", handleTopSyncNow);
      document.getElementById("quick-action-open-btn").addEventListener("click", toggleQuickActionDrawer);
      document.getElementById("shortcuts-help-btn").addEventListener("click", toggleShortcutsHelpBar);
      document.getElementById("jump-telemetry-btn").addEventListener("click", () => { jumpToSection("telemetry-card"); });
      document.getElementById("jump-usage-btn").addEventListener("click", () => { jumpToSection("usage-card"); });
      document.getElementById("jump-swarm-btn").addEventListener("click", () => { jumpToSection("swarm-card"); });
      document.getElementById("jump-pool-btn").addEventListener("click", () => { jumpToSection("pool-card"); });
      document.getElementById("jump-hive-btn").addEventListener("click", () => { jumpToSection("hive-card"); });
      const jumpArenaBtn = document.getElementById("jump-arena-btn");
      if (jumpArenaBtn && typeof jumpArenaBtn.addEventListener === "function") {
        jumpArenaBtn.addEventListener("click", () => { jumpToSection("arena-card"); });
      }
      const jumpAlertsBtn = document.getElementById("jump-alerts-btn");
      if (jumpAlertsBtn && typeof jumpAlertsBtn.addEventListener === "function") {
        jumpAlertsBtn.addEventListener("click", () => { jumpToSection("alerts-card"); });
      }
      const jumpHistoryBtn = document.getElementById("jump-history-btn");
      if (jumpHistoryBtn && typeof jumpHistoryBtn.addEventListener === "function") {
        jumpHistoryBtn.addEventListener("click", () => { jumpToSection("history-card"); });
      }
      const jumpCalBtn = document.getElementById("jump-calibration-btn");
      if (jumpCalBtn && typeof jumpCalBtn.addEventListener === "function") {
        jumpCalBtn.addEventListener("click", () => { jumpToSection("calibration-card"); });
      }
      const jumpGuardrailsBtn = document.getElementById("jump-guardrails-btn");
      if (jumpGuardrailsBtn && typeof jumpGuardrailsBtn.addEventListener === "function") {
        jumpGuardrailsBtn.addEventListener("click", () => { jumpToSection("guardrails-card"); });
      }
      document.getElementById("qa-close-btn").addEventListener("click", () => { setQuickDrawerOpen(false); });
      document.getElementById("qa-tab-ask").addEventListener("click", () => { setQuickActionTab("ask"); });
      document.getElementById("qa-tab-route").addEventListener("click", () => { setQuickActionTab("route"); });
      document.getElementById("qa-tab-swarm").addEventListener("click", () => { setQuickActionTab("swarm"); });
      const qaTabArenaBtn = document.getElementById("qa-tab-arena");
      if (qaTabArenaBtn && typeof qaTabArenaBtn.addEventListener === "function") {
        qaTabArenaBtn.addEventListener("click", () => { setQuickActionTab("arena"); });
      }
      document.getElementById("qa-ask-send-btn").addEventListener("click", () => { void runQuickActionAsk(); });
      document.getElementById("qa-ask-prompt").addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          void runQuickActionAsk();
        }
      });
      document.getElementById("qa-route-run-btn").addEventListener("click", () => { void runQuickActionRoute(); });
      document.getElementById("qa-swarm-launch-btn").addEventListener("click", () => { void runQuickActionSwarm(); });
      document.getElementById("qa-swarm-goal").addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          void runQuickActionSwarm();
        }
      });
      document.getElementById("usage-window-select").addEventListener("change", () => { void loadUsageRadar(false); });
      if (typeof document.addEventListener === "function") {
        document.addEventListener("keydown", handleGlobalKeydown);
      }

      document.getElementById("add-acc-provider").addEventListener("change", (ev) => {
        const p = ev.target.value;
        const adapterSel = document.getElementById("add-acc-adapter");
        const billingSel = document.getElementById("add-acc-billing");
        adapterSel.value =
          p === "antigravity"
            ? "agy_cli"
            : p === "local"
              ? "ollama"
              : p === "anthropic"
                ? "claude_cli"
                : p === "google"
                  ? "gemini_cli"
                  : p === "openai"
                    ? "codex_cli"
                    : "mock";
        if (billingSel) {
          billingSel.value = p === "local" ? "local_free" : "subscription";
        }
      });

      document.getElementById("refresh-infra-btn").addEventListener("click", () => { void loadInfraHealth(true); });
      document.getElementById("refresh-telemetry-btn").addEventListener("click", () => { void loadLocalTelemetry(true); });
      document.getElementById("sync-telemetry-btn").addEventListener("click", () => { void syncLocalSubscriptions(); });
      document.getElementById("refresh-usage-btn").addEventListener("click", () => { void loadUsageRadar(true); });
      document.getElementById("swarm-launch-btn").addEventListener("click", () => { void launchSwarm(); });
      document.getElementById("swarm-cancel-btn").addEventListener("click", () => { void cancelActiveSwarm(); });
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

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceSwarmHost = {
          applyRecipeToForm(recipe) {
            if (!recipe || typeof recipe !== "object") return;
            const topoEl = document.getElementById("swarm-topology");
            const presetEl = document.getElementById("swarm-preset");
            const parEl = document.getElementById("swarm-parallel");
            const cfEl = document.getElementById("swarm-cross-family");
            const roundsEl = document.getElementById("swarm-rounds");
            if (topoEl && recipe.topology) {
              topoEl.value = recipe.topology;
              if (
                globalThis.__headraceDebateUi &&
                typeof globalThis.__headraceDebateUi.syncDebateControls === "function"
              ) {
                globalThis.__headraceDebateUi.syncDebateControls();
              }
            }
            if (presetEl && recipe.preset) presetEl.value = recipe.preset;
            if (parEl && recipe.maxParallel) parEl.value = String(recipe.maxParallel);
            if (cfEl && typeof recipe.crossFamily === "boolean") cfEl.checked = recipe.crossFamily;
            if (roundsEl && recipe.debateRounds) roundsEl.value = String(recipe.debateRounds);
          },
          adoptLaunchedSwarmResult(data) {
            if (!data || typeof data !== "object") return;
            const reqSession = sessionSeq;
            const reqStreamSeq = ++swarmStreamSeq;
            if (activeSwarmStreamAbort) {
              try { activeSwarmStreamAbort.abort(); } catch {}
              activeSwarmStreamAbort = null;
            }
            const launchBtn = document.getElementById("swarm-launch-btn");
            const cancelBtn = document.getElementById("swarm-cancel-btn");
            liveSwarmWorkers = new Map();
            liveSwarmEvents = [];
            const workersGrid = document.getElementById("swarm-workers-grid");
            if (workersGrid) workersGrid.replaceChildren();
            const logEl = document.getElementById("swarm-events-log");
            if (logEl) {
              logEl.textContent = "";
              logEl.style.display = "none";
            }
            const synthOut = document.getElementById("swarm-synthesis-out");
            if (synthOut) {
              synthOut.textContent = "";
              synthOut.style.display = "none";
            }
            if (data.dryRun) {
              activeSwarmId = "";
              if (launchBtn) {
                launchBtn.disabled = false;
                launchBtn.textContent = "Launch Swarm";
              }
              if (cancelBtn) {
                cancelBtn.disabled = true;
                cancelBtn.textContent = "Cancel Swarm";
              }
              setSwarmStatusPill(data.swarmId + " · dry-run", "memory");
              renderSwarmRecordView(data.record, data.plan);
              return;
            }
            activeSwarmId = data.swarmId;
            setSwarmStatusPill(activeSwarmId + " · running", "critical");
            if (launchBtn) {
              launchBtn.disabled = true;
              launchBtn.textContent = "Running...";
            }
            renderSwarmRecordView(data.record, null);
            if (cancelBtn) {
              cancelBtn.disabled = false;
              cancelBtn.textContent = "Cancel Swarm";
            }
            void loadRecentSwarms();
            void streamSwarmEvents(activeSwarmId, reqSession, reqStreamSeq);
          },
          triggerRouteRefresh() {
            void runRoute();
          },
          triggerHiveRefresh() {
            void runHiveQuery();
          },
        };
      }

      ${renderAlertsScriptJs()}
      ${renderArenaScriptJs()}
      ${renderHistoryScriptJs()}
      ${renderHandoffScriptJs()}
      ${renderCostsScriptJs()}
      ${renderDebateScriptJs()}
      ${renderUsageReposScriptJs()}
      ${renderCalibrationScriptJs()}
      ${renderRecipesScriptJs()}
      ${renderGuardrailsScriptJs()}
      ${renderReplayScriptJs()}
      ${renderSessionsScriptJs()}
      ${renderEfficiencyScriptJs()}
      ${renderProfilesScriptJs()}
      ${renderForecastScriptJs()}
      ${renderSchedulerScriptJs()}
      ${renderCatalogScriptJs()}
      ${renderWorkspacesScriptJs()}
      ${renderBatchScriptJs()}
      ${renderNotificationsScriptJs()}
      ${renderDrillScriptJs()}
      ${renderReportScriptJs()}

      renderConnectSnippet();
      loadPool()
        .then((ok) => {
          if (ok) {
            if (typeof connectAlertsStream === "function") {
              void connectAlertsStream();
            }
            return Promise.all([
              loadGatewayHealth(),
              loadInfraHealth(false),
              loadLocalTelemetry(false),
              loadUsageRadar(false),
              loadRecentSwarms(),
              typeof loadAlerts === "function" ? loadAlerts() : Promise.resolve(),
              typeof loadHistoryAnalytics === "function" ? loadHistoryAnalytics() : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCostsUi &&
          typeof globalThis.__headraceCostsUi.loadCosts === "function"
            ? globalThis.__headraceCostsUi.loadCosts()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCalibrationUi &&
          typeof globalThis.__headraceCalibrationUi.loadCalibration === "function"
            ? globalThis.__headraceCalibrationUi.loadCalibration()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceRecipesUi &&
          typeof globalThis.__headraceRecipesUi.loadRecipes === "function"
            ? globalThis.__headraceRecipesUi.loadRecipes()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceGuardrailsUi &&
          typeof globalThis.__headraceGuardrailsUi.loadGuardrails === "function"
            ? globalThis.__headraceGuardrailsUi.loadGuardrails()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceProfilesUi &&
          typeof globalThis.__headraceProfilesUi.loadProfiles === "function"
            ? globalThis.__headraceProfilesUi.loadProfiles()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceSchedulerUi &&
          typeof globalThis.__headraceSchedulerUi.loadSchedulerMission === "function"
            ? globalThis.__headraceSchedulerUi.loadSchedulerMission()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceCatalogUi &&
          typeof globalThis.__headraceCatalogUi.loadCatalog === "function"
            ? globalThis.__headraceCatalogUi.loadCatalog()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceWorkspacesUi &&
          typeof globalThis.__headraceWorkspacesUi.loadWorkspaces === "function"
            ? globalThis.__headraceWorkspacesUi.loadWorkspaces()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceNotificationsUi &&
          typeof globalThis.__headraceNotificationsUi.loadNotifications === "function"
            ? globalThis.__headraceNotificationsUi.loadNotifications()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceDrillUi &&
          typeof globalThis.__headraceDrillUi.loadDrillScenarios === "function"
            ? globalThis.__headraceDrillUi.loadDrillScenarios()
            : Promise.resolve(),
          typeof globalThis !== "undefined" &&
          globalThis.__headraceReportUi &&
          typeof globalThis.__headraceReportUi.loadReport === "function"
            ? globalThis.__headraceReportUi.loadReport()
            : Promise.resolve(),
              typeof globalThis !== "undefined" && globalThis.__headraceArenaUi
                ? globalThis.__headraceArenaUi.loadRecentArenas()
                : Promise.resolve(),
              runRoute(),
              runCompose(),
              runHiveQuery(),
            ]);
          }
        })
        .catch((err) => {
          showAuthBanner("Dashboard initialization failed: " + (err && err.message ? err.message : String(err)), false);
        });
    })();
  </script>
</body>
</html>`;
}
