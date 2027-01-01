import {
  ALLOWED_DRILL_COMMAND_HINTS,
  BUILTIN_ROUTING_PROFILES,
  CANONICAL_TASK_CLASSES,
  DRILL_BUILTIN_SCENARIOS,
  DRILL_SCENARIO_IDS,
  listDrillScenarios,
} from "@headrace/core";

/**
 * Safe HTML, responsive dark-mode CSS, and pure-DOM inline JS fragments for the
 * Cockpit Failover Chaos & Readiness Drill Studio (`#drill-studio-section`).
 *
 * Security & auth posture:
 * - Strictly read-only simulation under standard Cockpit Bearer auth ONLY
 *   (`GET /api/drill/scenarios` and `POST /api/drill` require zero admin token,
 *   perform zero live pool mutations, and make zero upstream model calls).
 * - Uses strictly safe DOM creation APIs compatible with browsers and minimal node:vm harnesses.
 */

function escapeHtmlAttr(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlText(raw: string): string {
  return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function renderDrillStylesCss(): string {
  return `
    .drill-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 10px;
    }
    .drill-head-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .drill-readonly-note {
      padding: 7px 10px;
      border-radius: 8px;
      background: rgba(56, 189, 248, 0.08);
      border: 1px solid rgba(56, 189, 248, 0.3);
      color: var(--accent);
      margin-bottom: 12px;
      overflow-wrap: anywhere;
    }
    .drill-controls {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: flex-end;
      margin-bottom: 8px;
    }
    .drill-field {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 4px;
      min-width: 0;
      flex: 1 1 155px;
    }
    .drill-field-wide {
      flex: 1 1 220px;
    }
    .drill-label {
      display: block;
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
    }
    .drill-field select,
    .drill-field input {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 6px 9px;
      font-size: 12px;
      font-family: var(--mono);
      min-width: 0;
      width: 100%;
    }
    .drill-checks {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 12px;
      padding: 6px 2px;
    }
    .drill-scenario-desc {
      margin-bottom: 8px;
      overflow-wrap: anywhere;
    }
    .drill-scenario-desc:empty,
    .drill-summary-wrap:empty,
    .drill-scenarios-wrap:empty,
    .drill-matrix-wrap:empty,
    .drill-insights-grid:empty {
      display: none;
    }
    .drill-summary-wrap,
    .drill-scenarios-wrap,
    .drill-matrix-wrap {
      margin-top: 12px;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-width: 0;
      gap: 10px;
    }
    .drill-hero {
      display: grid;
      grid-template-columns: minmax(0, 220px) minmax(0, 1fr);
      gap: 12px;
      min-width: 0;
    }
    .drill-score-card {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-width: 0;
      gap: 6px;
      align-content: center;
    }
    .drill-score-row {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .drill-score-num {
      font-size: 30px;
      font-weight: 800;
      font-family: var(--mono);
      line-height: 1.1;
    }
    .drill-score-num.good { color: var(--green); }
    .drill-score-num.warn { color: var(--amber); }
    .drill-score-num.bad { color: var(--red); }
    .drill-grade {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 34px;
      padding: 3px 10px;
      border-radius: 8px;
      font-size: 16px;
      font-weight: 800;
      font-family: var(--mono);
      border: 1px solid var(--border);
    }
    .drill-grade.grade-a,
    .drill-grade.grade-b {
      color: var(--green);
      border-color: rgba(52, 211, 153, 0.45);
      background: rgba(52, 211, 153, 0.12);
    }
    .drill-grade.grade-c {
      color: var(--amber);
      border-color: rgba(251, 191, 36, 0.45);
      background: rgba(251, 191, 36, 0.12);
    }
    .drill-grade.grade-d,
    .drill-grade.grade-f {
      color: var(--red);
      border-color: rgba(248, 113, 113, 0.45);
      background: rgba(248, 113, 113, 0.12);
    }
    .drill-breakdown-card {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-width: 0;
      gap: 8px;
    }
    .drill-breakdown-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 10px;
      min-width: 0;
    }
    .drill-breakdown-item {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-width: 0;
      gap: 4px;
    }
    .drill-breakdown-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      font-family: var(--mono);
      font-size: 11px;
    }
    .drill-kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 10px;
      min-width: 0;
    }
    .drill-kpi {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      min-width: 0;
    }
    .drill-kpi-label {
      font-size: 11px;
      color: var(--muted);
    }
    .drill-kpi-val {
      font-size: 18px;
      font-weight: 700;
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .drill-kpi-val.good { color: var(--green); }
    .drill-kpi-val.warn { color: var(--amber); }
    .drill-kpi-val.bad { color: var(--red); }
    .drill-kpi-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .drill-section-title {
      font-size: 11px;
      font-family: var(--mono);
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .drill-tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: stretch;
    }
    button.drill-tab-btn {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 10px;
      font-size: 11px;
      font-family: var(--mono);
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 100%;
    }
    button.drill-tab-btn.drill-tab-active {
      border-color: var(--accent);
      background: rgba(56, 189, 248, 0.14);
      color: var(--text);
    }
    .drill-scenario-bar {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-width: 0;
      gap: 8px;
    }
    .drill-pill-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    .drill-findings {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-width: 0;
      gap: 4px;
      font-family: var(--mono);
      font-size: 11px;
      color: var(--muted);
      overflow-wrap: anywhere;
    }
    .drill-table-scroll {
      width: 100%;
      max-width: 100%;
      min-width: 0;
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
    }
    .drill-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      font-family: var(--mono);
      min-width: 680px;
    }
    .drill-table th,
    .drill-table td {
      text-align: left;
      padding: 8px 8px;
      border-bottom: 1px solid rgba(38, 49, 71, 0.7);
      vertical-align: top;
    }
    .drill-table th {
      color: var(--muted);
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .drill-table th.num,
    .drill-table td.num {
      text-align: right;
    }
    .drill-main {
      font-weight: 700;
      color: var(--text);
      overflow-wrap: anywhere;
    }
    .drill-sub {
      font-size: 11px;
      color: var(--muted);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .drill-detail-cell {
      overflow-wrap: anywhere;
      max-width: 300px;
    }
    .drill-insights-grid {
      margin-top: 12px;
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 12px;
      min-width: 0;
    }
    .drill-panel {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-width: 0;
      gap: 8px;
      align-content: start;
    }
    .drill-list {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-width: 0;
      gap: 8px;
    }
    .drill-item {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-width: 0;
      gap: 4px;
      font-size: 12px;
      overflow-wrap: anywhere;
    }
    .drill-item-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .drill-cmd {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--accent);
      overflow-wrap: anywhere;
    }
    @media (max-width: 720px) {
      .drill-head,
      .drill-head-group,
      .drill-controls,
      .drill-checks,
      .drill-tabs {
        width: 100%;
        flex-direction: column;
        align-items: stretch;
        min-width: 0;
      }
      .drill-field,
      .drill-field-wide,
      #drill-scenario-select,
      #drill-target-provider,
      #drill-target-account,
      #drill-profile,
      #drill-preset,
      #drill-weight,
      #drill-trust-tier,
      #drill-traffic-class,
      #drill-refresh-scenarios-btn,
      #drill-run-btn,
      button.drill-tab-btn {
        min-width: 0;
        width: 100%;
        flex: 0 0 auto;
      }
      .drill-hero,
      .drill-breakdown-grid,
      .drill-kpis,
      .drill-insights-grid {
        grid-template-columns: minmax(0, 1fr);
        min-width: 0;
      }
      .drill-table {
        min-width: 540px;
      }
    }
  `;
}

export function renderDrillSectionHtml(): string {
  const canonicalScenarios = listDrillScenarios();
  const orderedScenarios = [
    ...canonicalScenarios.filter((s) => s.id === "all"),
    ...canonicalScenarios.filter((s) => s.id !== "all"),
  ];

  const scenarioOptionsHtml = orderedScenarios
    .map((sc) => {
      const selAttr = sc.id === "all" ? " selected" : "";
      return `<option value="${escapeHtmlAttr(sc.id)}"${selAttr}>${escapeHtmlText(sc.id)} — ${escapeHtmlText(sc.name)}</option>`;
    })
    .join("\n            ");

  const profileOptionsHtml = BUILTIN_ROUTING_PROFILES.map(
    (p) =>
      `<option value="${escapeHtmlAttr(p.id)}">${escapeHtmlText(p.id)} (${escapeHtmlText(p.preset)})</option>`,
  ).join("\n            ");

  const defaultDesc =
    orderedScenarios.find((s) => s.id === "all")?.description ??
    "Runs all 6 built-in failover chaos scenarios across all 11 canonical task classes.";

  return `<section class="card" id="drill-studio-section">
      <div class="drill-head">
        <div class="drill-head-group">
          <h2 style="margin:0;">Failover Chaos &amp; Readiness Drill Studio</h2>
          <span class="badge muted-badge" id="drill-status-badge">ready</span>
        </div>
        <div class="drill-head-group">
          <button class="secondary small" id="drill-refresh-scenarios-btn" type="button">Refresh Scenarios</button>
          <button class="small" id="drill-run-btn" type="button">Run Drill</button>
        </div>
      </div>
      <div class="acc-sub drill-readonly-note" id="drill-readonly-note">Read-only chaos simulation under standard Bearer auth: zero admin token required, zero live pool mutations, zero upstream model calls.</div>
      <div class="drill-controls" id="drill-controls">
        <div class="drill-field drill-field-wide">
          <label class="acc-sub drill-label" for="drill-scenario-select">Scenario</label>
          <select id="drill-scenario-select" aria-label="Drill Scenario">
            ${scenarioOptionsHtml}
          </select>
        </div>
        <div class="drill-field">
          <label class="acc-sub drill-label" for="drill-target-provider">Target Provider</label>
          <select id="drill-target-provider" aria-label="Drill Target Provider">
            <option value="" selected>Auto (primary)</option>
            <option value="openai">openai</option>
            <option value="anthropic">anthropic</option>
            <option value="google">google</option>
            <option value="antigravity">antigravity</option>
            <option value="openrouter">openrouter</option>
            <option value="local">local</option>
            <option value="custom">custom</option>
          </select>
        </div>
        <div class="drill-field">
          <label class="acc-sub drill-label" for="drill-target-account">Target Account</label>
          <input id="drill-target-account" type="text" autocomplete="off" placeholder="Optional account slug" aria-label="Drill Target Account ID" />
        </div>
        <div class="drill-field">
          <label class="acc-sub drill-label" for="drill-profile">Profile</label>
          <select id="drill-profile" aria-label="Drill Routing Profile">
            <option value="" selected>None (manual)</option>
            ${profileOptionsHtml}
          </select>
        </div>
        <div class="drill-field">
          <label class="acc-sub drill-label" for="drill-preset">Preset</label>
          <select id="drill-preset" aria-label="Drill Routing Preset">
            <option value="" selected>Auto (balanced)</option>
            <option value="balanced">balanced</option>
            <option value="drain_first">drain_first</option>
            <option value="quality_first">quality_first</option>
            <option value="conserve_cost">conserve_cost</option>
          </select>
        </div>
        <div class="drill-field">
          <label class="acc-sub drill-label" for="drill-weight">Weight</label>
          <select id="drill-weight" aria-label="Drill Task Weight">
            <option value="" selected>Auto (medium)</option>
            <option value="light">light</option>
            <option value="medium">medium</option>
            <option value="heavy">heavy</option>
          </select>
        </div>
        <div class="drill-field">
          <label class="acc-sub drill-label" for="drill-trust-tier">Trust Tier</label>
          <select id="drill-trust-tier" aria-label="Drill Trust Tier">
            <option value="" selected>Auto (private)</option>
            <option value="public">public</option>
            <option value="private">private</option>
            <option value="regulated">regulated</option>
          </select>
        </div>
        <div class="drill-field">
          <label class="acc-sub drill-label" for="drill-traffic-class">Traffic Class</label>
          <select id="drill-traffic-class" aria-label="Drill Traffic Class">
            <option value="" selected>Auto (interactive)</option>
            <option value="interactive">interactive</option>
            <option value="background">background</option>
            <option value="swarm">swarm</option>
            <option value="arena">arena</option>
          </select>
        </div>
        <div class="drill-checks">
          <label class="check"><input type="checkbox" id="drill-respect-plan-limits" checked /> Respect Plan Limits</label>
        </div>
      </div>
      <div class="acc-sub drill-scenario-desc" id="drill-scenario-desc">${escapeHtmlText(defaultDesc)}</div>
      <div class="out" id="drill-action-out" style="display:none; margin-top:10px;"></div>
      <div class="drill-summary-wrap" id="drill-summary-wrap"></div>
      <div class="drill-scenarios-wrap" id="drill-scenarios-wrap"></div>
      <div class="drill-matrix-wrap" id="drill-matrix-wrap"></div>
      <div class="drill-insights-grid" id="drill-insights-grid"></div>
    </section>`;
}

export function renderDrillScriptJs(): string {
  const canonicalScenarios = listDrillScenarios();
  const orderedScenarios = [
    ...canonicalScenarios.filter((s) => s.id === "all"),
    ...canonicalScenarios.filter((s) => s.id !== "all"),
  ];
  const scenariosJson = JSON.stringify(orderedScenarios);
  const scenarioIdsJson = JSON.stringify([...DRILL_SCENARIO_IDS]);
  const builtinIdsJson = JSON.stringify([...DRILL_BUILTIN_SCENARIOS]);
  const taskClassesJson = JSON.stringify([...CANONICAL_TASK_CLASSES]);
  const allowedCommandsJson = JSON.stringify([...ALLOWED_DRILL_COMMAND_HINTS]);

  return `(function () {
      const DRILL_CANONICAL_SCENARIOS = ${scenariosJson};
      const DRILL_VALID_SCENARIOS = new Set(${scenarioIdsJson});
      const DRILL_BUILTIN_SCENARIO_SET = new Set(${builtinIdsJson});
      const DRILL_CANONICAL_TASK_CLASSES = ${taskClassesJson};
      const DRILL_VALID_TASK_CLASSES = new Set(DRILL_CANONICAL_TASK_CLASSES);
      const DRILL_ALLOWED_COMMANDS = new Set(${allowedCommandsJson});
      const DRILL_VALID_PROVIDERS = new Set([
        "openai",
        "anthropic",
        "google",
        "antigravity",
        "openrouter",
        "local",
        "custom",
      ]);
      const DRILL_VALID_PRESETS = new Set([
        "balanced",
        "drain_first",
        "quality_first",
        "conserve_cost",
      ]);
      const DRILL_VALID_WEIGHTS = new Set(["light", "medium", "heavy"]);
      const DRILL_VALID_TRUST_TIERS = new Set(["public", "private", "regulated"]);
      const DRILL_VALID_TRAFFIC_CLASSES = new Set([
        "interactive",
        "background",
        "swarm",
        "arena",
      ]);
      const DRILL_VALID_GRADES = new Set(["A", "B", "C", "D", "F"]);
      const DRILL_VALID_OUTCOMES = new Set([
        "unaffected",
        "failed_over",
        "degraded_floor",
        "downgraded_local",
        "blocked",
      ]);
      const DRILL_VALID_SPOF_SEVERITIES = new Set(["critical", "high", "medium", "low"]);
      const DRILL_SAFE_ACCOUNT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;
      const DRILL_SAFE_PROFILE_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;

      let drillSessionSeq = 0;
      let scenariosLoadSeq = 0;
      let drillRunSeq = 0;
      let isLoadingScenarios = false;
      let isRunningDrill = false;
      let activeScenariosAbort = null;
      let activeRunAbort = null;
      let scenariosList = DRILL_CANONICAL_SCENARIOS.slice();
      let latestReport = null;
      let selectedScenarioTabId = "";

      function drillEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function drillIsUnsafeKey(raw) {
        if (typeof raw !== "string") return false;
        const lower = raw.toLowerCase();
        return (
          raw === "__proto__" ||
          raw === "constructor" ||
          raw === "prototype" ||
          lower === "__proto__" ||
          lower === "constructor" ||
          lower === "prototype"
        );
      }

      function drillHasUnsafeKeyDeep(root) {
        if (!root || typeof root !== "object") return false;
        const stack = [root];
        const seen = new Set();
        while (stack.length > 0) {
          const cur = stack.pop();
          if (!cur || typeof cur !== "object") continue;
          if (seen.has(cur)) continue;
          seen.add(cur);
          const keys = Object.getOwnPropertyNames(cur);
          for (let i = 0; i < keys.length; i += 1) {
            const key = keys[i];
            if (drillIsUnsafeKey(key)) return true;
            const child = cur[key];
            if (child && typeof child === "object") {
              stack.push(child);
            }
          }
        }
        return false;
      }

      function drillTrimTrailingChars(raw, predicate) {
        let end = raw.length;
        while (end > 0) {
          if (!predicate(raw.charCodeAt(end - 1))) break;
          end -= 1;
        }
        return end === raw.length ? raw : raw.slice(0, end);
      }

      function drillIsUrlTailPunctCode(code) {
        return (
          code === 0x2e ||
          code === 0x2c ||
          code === 0x3b ||
          code === 0x3a ||
          code === 0x21 ||
          code === 0x3f ||
          code === 0x29
        );
      }

      function drillNormalizeLinearWhitespace(raw) {
        let out = "";
        let prevSpace = true;
        for (let i = 0; i < raw.length; i += 1) {
          const code = raw.charCodeAt(i);
          if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
            if (!prevSpace) {
              out += " ";
              prevSpace = true;
            }
          } else {
            out += raw.charAt(i);
            prevSpace = false;
          }
        }
        return drillTrimTrailingChars(out, (c) => c === 0x20);
      }

      function drillIsPemLabelChar(code) {
        return (
          (code >= 0x41 && code <= 0x5a) ||
          (code >= 0x30 && code <= 0x39) ||
          code === 0x20
        );
      }

      function drillIsValidPemLabel(label) {
        if (label.length === 0 || label.length > 40) return false;
        for (let i = 0; i < label.length; i += 1) {
          if (!drillIsPemLabelChar(label.charCodeAt(i))) return false;
        }
        return true;
      }

      function drillStripPemBlocks(text) {
        const beginMark = "-----" + "BEGIN ";
        const endMark = "-----" + "END ";
        const tailMark = "-----";
        if (text.indexOf(beginMark) === -1) return text;
        const parts = [];
        let cursor = 0;
        let endSearchCursor = 0;
        while (cursor < text.length) {
          const bIdx = text.indexOf(beginMark, cursor);
          if (bIdx === -1) {
            parts.push(text.slice(cursor));
            break;
          }
          const labelStart = bIdx + beginMark.length;
          const headerWindow = text.slice(
            labelStart,
            Math.min(text.length, labelStart + 40 + tailMark.length),
          );
          const relClose = headerWindow.indexOf(tailMark);
          if (relClose < 0 || !drillIsValidPemLabel(headerWindow.slice(0, relClose))) {
            parts.push(text.slice(cursor, labelStart));
            cursor = labelStart;
            continue;
          }
          parts.push(text.slice(cursor, bIdx), "[REDACTED]");
          const bodyStart = labelStart + relClose + tailMark.length;
          endSearchCursor = Math.max(endSearchCursor, bodyStart);

          let closedAt = -1;
          while (endSearchCursor < text.length) {
            const eIdx = text.indexOf(endMark, endSearchCursor);
            if (eIdx === -1) {
              endSearchCursor = text.length;
              break;
            }
            const endLabelStart = eIdx + endMark.length;
            const endWindow = text.slice(
              endLabelStart,
              Math.min(text.length, endLabelStart + 40 + tailMark.length),
            );
            const relEndClose = endWindow.indexOf(tailMark);
            if (relEndClose >= 0 && drillIsValidPemLabel(endWindow.slice(0, relEndClose))) {
              closedAt = endLabelStart + relEndClose + tailMark.length;
              endSearchCursor = closedAt;
              break;
            }
            endSearchCursor = endLabelStart;
          }

          cursor = closedAt >= 0 ? closedAt : text.length;
        }
        return parts.join("");
      }

      function drillMaskHttpUrl(matched) {
        let openBrackets = 0;
        let closeBrackets = 0;
        for (let i = 0; i < matched.length; i += 1) {
          const c = matched.charCodeAt(i);
          if (c === 0x5b) openBrackets += 1;
          else if (c === 0x5d) closeBrackets += 1;
        }
        let end = matched.length;
        while (end > 0) {
          const code = matched.charCodeAt(end - 1);
          if (code === 0x5d) {
            if (closeBrackets > openBrackets) {
              closeBrackets -= 1;
              end -= 1;
              continue;
            }
            break;
          }
          if (!drillIsUrlTailPunctCode(code)) break;
          end -= 1;
        }
        const core = end === matched.length ? matched : matched.slice(0, end);
        const suffix = end === matched.length ? "" : matched.slice(end);
        if (typeof URL === "function") {
          try {
            const parsed = new URL(core);
            if (parsed.protocol === "http:" || parsed.protocol === "https:") {
              const hasTail =
                Boolean(parsed.username) ||
                Boolean(parsed.password) ||
                parsed.pathname !== "/" ||
                parsed.search.length > 0 ||
                parsed.hash.length > 0;
              return (hasTail ? parsed.origin + "/[REDACTED_PATH]" : parsed.origin) + suffix;
            }
          } catch {}
        }
        const sepIdx = core.indexOf("://");
        if (sepIdx !== -1) {
          const proto = core.slice(0, sepIdx + 3);
          const rest = core.slice(sepIdx + 3);
          let stopIdx = rest.length;
          for (let i = 0; i < rest.length; i += 1) {
            const ch = rest.charCodeAt(i);
            if (ch === 0x2f || ch === 0x5c || ch === 0x3f || ch === 0x23) {
              stopIdx = i;
              break;
            }
          }
          let authority = rest.slice(0, stopIdx);
          const atIdx = authority.lastIndexOf("@");
          if (atIdx !== -1) authority = authority.slice(atIdx + 1);
          if (authority) {
            const hasTail = atIdx !== -1 || stopIdx < rest.length;
            return (hasTail ? proto + authority + "/[REDACTED_PATH]" : proto + authority) + suffix;
          }
        }
        return "[REDACTED_URL]" + suffix;
      }

      function drillStripAnsiAndControl(raw) {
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
            if (nxt === 0x5d || nxt === 0x50 || nxt === 0x58 || nxt === 0x5e || nxt === 0x5f) {
              i += 2;
              while (i < len) {
                const sc = raw.charCodeAt(i);
                if (sc === 0x07 || sc === 0x9c) {
                  i += 1;
                  break;
                }
                if (sc === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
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
          if (c === 0x9d || c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f) {
            i += 1;
            while (i < len) {
              const sc = raw.charCodeAt(i);
              if (sc === 0x07 || sc === 0x9c) {
                i += 1;
                break;
              }
              if (sc === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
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
        return out;
      }

      function drillScrubText(raw) {
        if (typeof raw !== "string" || !raw) return "";
        let out = drillStripPemBlocks(drillStripAnsiAndControl(raw));
        out = out
          .replace(/https?:\\/\\/[^\\s"'\`<>\\){}]+/gi, drillMaskHttpUrl)
          .replace(
            /((?:postgres(?:ql)?|redis(?:s)?|mongodb(?:\\+srv)?|mysql|amqp(?:s)?|wss?):\\/\\/)[^/\\s@]+@/gi,
            "$1[REDACTED]@",
          )
          .replace(/file:\\/\\/[^\\s"'<>|;:,)]+/gi, "<redacted-path>")
          .replace(/(?:\\/private)?(?:\\/Users|\\/home)\\/[^\\s"'<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/[A-Za-z]:[\\\\/]Users[\\\\/][^\\s"'<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/(?:\\/private)?\\/(?:var\\/folders|tmp)\\/[^\\s"'<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/\\/private\\/[^\\s"'<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/~\\/[^\\s"'\`<>|;:,)\\]}!?]+/g, "<redacted-path>")
          .replace(/\\bBearer[ \\t]+\\S{4,}/gi, "Bearer [REDACTED]")
          .replace(
            /\\b((?:Proxy-)?Authorization[ \\t]*:[ \\t]*(?:Basic|Digest|Token))[ \\t]+\\S{3,}/gi,
            "$1 [REDACTED]",
          )
          .replace(/(?:AIza|AKIA|ASIA|eyJ)[A-Za-z0-9._-]{3,}/g, "[REDACTED]")
          .replace(/(?:hrgw_|github_pat_|glpat-|xox[baprs]-|ya29\\.|xai-|gsk_)[A-Za-z0-9._-]{3,}/gi, "[REDACTED]")
          .replace(
            /(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)[A-Za-z0-9._-]{3,}/gi,
            "[REDACTED]",
          )
          .replace(
            /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\\.)+[A-Za-z]{2,}/g,
            "[redacted-email]",
          )
          .replace(
            /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi,
            "[redacted-uuid]",
          )
          .replace(/(?<![0-9a-f])[0-9a-f]{32,}/gi, "[REDACTED]");
        return drillNormalizeLinearWhitespace(out);
      }

      function drillSanitizeCommandHint(raw) {
        if (typeof raw !== "string") return "";
        const clean = drillScrubText(raw);
        return DRILL_ALLOWED_COMMANDS.has(clean) ? clean : "";
      }

      function drillValidateSlug(raw, re, label) {
        if (typeof raw !== "string") return { ok: true, value: "" };
        const trimmed = drillNormalizeLinearWhitespace(raw);
        if (!trimmed) return { ok: true, value: "" };
        if (
          drillIsUnsafeKey(trimmed) ||
          trimmed === "." ||
          trimmed === ".." ||
          trimmed.indexOf("..") !== -1 ||
          trimmed.indexOf("/") !== -1 ||
          trimmed.indexOf("\\\\") !== -1 ||
          trimmed.indexOf("@") !== -1 ||
          !re.test(trimmed) ||
          drillScrubText(trimmed) !== trimmed
        ) {
          return {
            ok: false,
            error: "Invalid " + label + ": expected a safe identifier without paths, secrets, or prototype keys.",
          };
        }
        return { ok: true, value: trimmed };
      }

      function drillAbortSafe(ctrl) {
        if (ctrl) {
          try {
            ctrl.abort();
          } catch {}
        }
      }

      function drillSetStatusBadge(text, tone) {
        const badge = document.getElementById("drill-status-badge");
        if (!badge) return;
        const cls =
          tone === "healthy" ||
          tone === "critical" ||
          tone === "throttled" ||
          tone === "family" ||
          tone === "memory"
            ? "badge " + tone
            : "badge muted-badge";
        badge.className = cls;
        badge.textContent = drillScrubText(String(text || "ready")) || "ready";
      }

      function drillSetActionOut(msg) {
        const out = document.getElementById("drill-action-out");
        if (!out) return;
        const clean = drillScrubText(msg);
        if (!clean) {
          out.textContent = "";
          out.style.display = "none";
          return;
        }
        out.textContent = clean;
        out.style.display = "block";
      }

      function syncDrillButtons() {
        const runBtn = document.getElementById("drill-run-btn");
        const refreshBtn = document.getElementById("drill-refresh-scenarios-btn");
        if (runBtn) {
          runBtn.disabled = isRunningDrill;
          runBtn.textContent = isRunningDrill ? "Running..." : "Run Drill";
        }
        if (refreshBtn) {
          refreshBtn.disabled = isLoadingScenarios || isRunningDrill;
          refreshBtn.textContent = isLoadingScenarios ? "Refreshing..." : "Refresh Scenarios";
        }
      }

      function syncAdminState() {
        const badge = document.getElementById("drill-status-badge");
        if (badge && badge.textContent === "locked" && !isRunningDrill && !isLoadingScenarios) {
          drillSetStatusBadge("ready", "muted-badge");
        }
        syncDrillButtons();
      }

      async function drillFetchJson(url, init) {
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
          if (data === null) {
            return {
              ok: false,
              status: raw.status,
              data: null,
              error: "Invalid JSON response (HTTP " + String(raw.status) + ")",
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

      function findScenarioDescriptor(id) {
        for (let i = 0; i < scenariosList.length; i += 1) {
          if (scenariosList[i].id === id) return scenariosList[i];
        }
        return null;
      }

      function updateSelectedScenarioDescription() {
        const sel = document.getElementById("drill-scenario-select");
        const descEl = document.getElementById("drill-scenario-desc");
        if (!descEl) return;
        const val = sel && typeof sel.value === "string" ? sel.value : "all";
        const meta = findScenarioDescriptor(val);
        descEl.textContent = meta ? drillScrubText(meta.description) : "";
      }

      function populateScenarioSelect(list) {
        const sel = document.getElementById("drill-scenario-select");
        const prev = sel && typeof sel.value === "string" ? sel.value : "all";
        scenariosList = list.length > 0 ? list : DRILL_CANONICAL_SCENARIOS.slice();
        if (!sel || typeof sel.replaceChildren !== "function") {
          updateSelectedScenarioDescription();
          return;
        }
        sel.replaceChildren();
        let hasPrev = false;
        let hasAll = false;
        for (let i = 0; i < scenariosList.length; i += 1) {
          const sc = scenariosList[i];
          const opt = document.createElement("option");
          opt.value = sc.id;
          opt.textContent = sc.id + " — " + sc.name;
          sel.append(opt);
          if (sc.id === prev) hasPrev = true;
          if (sc.id === "all") hasAll = true;
        }
        sel.value = hasPrev ? prev : hasAll ? "all" : scenariosList[0].id;
        updateSelectedScenarioDescription();
      }

      function sanitizeScenarioList(rawList) {
        if (!Array.isArray(rawList)) return [];
        const seen = new Set();
        const items = [];
        for (let i = 0; i < rawList.length; i += 1) {
          const entry = rawList[i];
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
          const id = typeof entry.id === "string" ? entry.id.trim() : "";
          if (!id || drillIsUnsafeKey(id) || !DRILL_VALID_SCENARIOS.has(id) || seen.has(id)) {
            continue;
          }
          seen.add(id);
          const name = drillScrubText(String(entry.name || id)) || id;
          const desc = drillScrubText(String(entry.description || ""));
          items.push({
            id,
            name,
            description: desc,
            builtin: Boolean(entry.builtin),
            supportsTargetProvider: entry.supportsTargetProvider !== false,
            supportsTargetAccount: entry.supportsTargetAccount !== false,
          });
        }
        const ordered = [];
        for (let i = 0; i < items.length; i += 1) {
          if (items[i].id === "all") ordered.push(items[i]);
        }
        for (let i = 0; i < items.length; i += 1) {
          if (items[i].id !== "all") ordered.push(items[i]);
        }
        return ordered;
      }

      async function loadDrillScenarios(opts) {
        const reqSeq = (scenariosLoadSeq += 1);
        const reqDrillSession = drillSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const isCurrent = () =>
          reqSeq === scenariosLoadSeq &&
          reqDrillSession === drillSessionSeq &&
          (typeof sessionSeq !== "number" || reqSession === sessionSeq);

        drillAbortSafe(activeScenariosAbort);
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeScenariosAbort = controller;
        isLoadingScenarios = true;
        syncDrillButtons();

        try {
          const res = await drillFetchJson("/api/drill/scenarios", {
            method: "GET",
            ...(controller ? { signal: controller.signal } : {}),
          });

          if (!isCurrent()) return null;

          if (res.status === 401) {
            isLoadingScenarios = false;
            syncDrillButtons();
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return null;
          }

          if (!res.ok || !res.data || typeof res.data !== "object") {
            populateScenarioSelect(DRILL_CANONICAL_SCENARIOS.slice());
            if (!(opts && opts.silent)) {
              drillSetActionOut(
                "Using built-in drill scenario catalog (GET /api/drill/scenarios: " +
                  String(res.error || "HTTP " + String(res.status || 0)) +
                  ").",
              );
            }
            return scenariosList.slice();
          }

          if (drillHasUnsafeKeyDeep(res.data)) {
            populateScenarioSelect(DRILL_CANONICAL_SCENARIOS.slice());
            drillSetActionOut("Rejected unsafe prototype key in drill scenarios payload; using canonical catalog.");
            return null;
          }

          const parsedList = sanitizeScenarioList(res.data.scenarios);
          if (parsedList.length === 0) {
            populateScenarioSelect(DRILL_CANONICAL_SCENARIOS.slice());
          } else {
            populateScenarioSelect(parsedList);
          }

          if (!latestReport && !isRunningDrill) {
            drillSetStatusBadge("ready", "muted-badge");
          }
          if (!(opts && opts.preserveActionOut)) {
            drillSetActionOut("");
          }
          return scenariosList.slice();
        } finally {
          if (activeScenariosAbort === controller) {
            activeScenariosAbort = null;
          }
          if (isCurrent()) {
            isLoadingScenarios = false;
            syncDrillButtons();
          }
        }
      }

      function drillGradeTone(grade) {
        if (grade === "A" || grade === "B") return { textCls: "good", badgeTone: "healthy" };
        if (grade === "C") return { textCls: "warn", badgeTone: "critical" };
        return { textCls: "bad", badgeTone: "throttled" };
      }

      function drillBarTone(pct) {
        if (pct >= 80) return "healthy";
        if (pct >= 50) return "critical";
        return "exhausted";
      }

      function drillOutcomeBadge(status) {
        if (status === "unaffected") return { cls: "badge healthy", label: "UNAFFECTED" };
        if (status === "failed_over") return { cls: "badge family", label: "FAILED OVER" };
        if (status === "degraded_floor") return { cls: "badge critical", label: "DEGRADED FLOOR" };
        if (status === "downgraded_local") return { cls: "badge memory", label: "DOWNGRADED LOCAL" };
        return { cls: "badge throttled", label: "BLOCKED" };
      }

      function drillSpofBadgeClass(sev) {
        if (sev === "critical") return "badge throttled";
        if (sev === "high") return "badge critical";
        if (sev === "medium") return "badge memory";
        return "badge family";
      }

      function drillFormatTimestamp(raw) {
        if (typeof raw !== "string" || !raw.trim()) return "—";
        const trimmed = raw.trim();
        if (trimmed.length >= 19 && trimmed.charAt(10) === "T") {
          return trimmed.slice(0, 10) + " " + trimmed.slice(11, 19) + "Z";
        }
        return drillScrubText(trimmed) || "—";
      }

      function drillFmtNum(val, digits) {
        const n = Number(val);
        if (!Number.isFinite(n)) return "0";
        return digits > 0 ? n.toFixed(digits) : String(Math.round(n));
      }

      function renderDrillSummary(report) {
        const wrap = document.getElementById("drill-summary-wrap");
        if (!wrap || typeof wrap.replaceChildren !== "function") return;
        wrap.replaceChildren();

        const score = Math.max(0, Math.min(100, Math.round(Number(report.overallScore || 0))));
        const rawGrade = typeof report.grade === "string" ? report.grade.trim().toUpperCase() : "F";
        const grade = DRILL_VALID_GRADES.has(rawGrade) ? rawGrade : "F";
        const tone = drillGradeTone(grade);

        const hero = drillEl("div", "drill-hero");

        const scoreCard = drillEl("div", "drill-score-card");
        scoreCard.append(drillEl("div", "drill-section-title", "Resilience Score"));
        const scoreRow = drillEl("div", "drill-score-row");
        scoreRow.append(
          drillEl("div", "drill-score-num " + tone.textCls, String(score) + " / 100"),
          drillEl("span", "drill-grade grade-" + grade.toLowerCase(), "Grade " + grade),
        );
        scoreCard.append(scoreRow);
        const scopeParts = [
          "scenario: " + drillScrubText(String(report.scenario || "all")),
          "preset: " + drillScrubText(String(report.preset || "balanced")),
          "trust: " + drillScrubText(String(report.trustTier || "private")),
        ];
        if (typeof report.profile === "string" && report.profile.trim()) {
          scopeParts.push("profile: " + drillScrubText(report.profile.trim()));
        }
        scoreCard.append(
          drillEl("div", "drill-sub", scopeParts.join(" · ")),
          drillEl("div", "drill-sub", "executed: " + drillFormatTimestamp(report.executedAt)),
        );
        hero.append(scoreCard);

        const bd =
          report.scoreBreakdown && typeof report.scoreBreakdown === "object"
            ? report.scoreBreakdown
            : {};
        const bdCard = drillEl("div", "drill-breakdown-card");
        bdCard.append(drillEl("div", "drill-section-title", "Score Breakdown (4 Pillars)"));
        const bdGrid = drillEl("div", "drill-breakdown-grid");
        const parts = [
          ["Survival", Number(bd.survival || 0), Number(bd.maxSurvival || 50)],
          ["Redundancy", Number(bd.redundancy || 0), Number(bd.maxRedundancy || 20)],
          ["SPOF Freedom", Number(bd.spofFreedom || 0), Number(bd.maxSpofFreedom || 15)],
          ["Readiness", Number(bd.readiness || 0), Number(bd.maxReadiness || 15)],
        ];
        for (let i = 0; i < parts.length; i += 1) {
          const label = parts[i][0];
          const maxPts = Math.max(1, Math.round(parts[i][2]));
          const pts = Math.max(0, Math.min(maxPts, Math.round(parts[i][1])));
          const pct = Math.round((pts / maxPts) * 100);
          const item = drillEl("div", "drill-breakdown-item");
          const head = drillEl("div", "drill-breakdown-head");
          head.append(
            drillEl("span", "", label),
            drillEl("span", "", String(pts) + " / " + String(maxPts)),
          );
          const track = drillEl("div", "bar-track");
          const fill = drillEl("div", "bar-fill " + drillBarTone(pct));
          fill.style.width = String(pct) + "%";
          track.append(fill);
          item.append(head, track);
          bdGrid.append(item);
        }
        bdCard.append(bdGrid);
        hero.append(bdCard);
        wrap.append(hero);

        const pool =
          report.poolSummary && typeof report.poolSummary === "object" ? report.poolSummary : {};
        const notif =
          report.notificationCoverage && typeof report.notificationCoverage === "object"
            ? report.notificationCoverage
            : {};
        const spofs = Array.isArray(report.spofs) ? report.spofs : [];
        const sharedGroups = Array.isArray(pool.sharedPlanGroups) ? pool.sharedPlanGroups.length : 0;
        const validScenarios = drillGetValidScenarios(report);
        let passedCount = 0;
        for (let i = 0; i < validScenarios.length; i += 1) {
          if (validScenarios[i].passed === true) passedCount += 1;
        }
        let critSpofs = 0;
        for (let i = 0; i < spofs.length; i += 1) {
          if (spofs[i] && spofs[i].severity === "critical") critSpofs += 1;
        }

        const activeAcc = Math.max(0, Math.floor(Number(pool.activeAccounts || 0)));
        const totalAcc = Math.max(0, Math.floor(Number(pool.totalAccounts || 0)));
        const fdCount = Math.max(0, Math.floor(Number(pool.faultDomainCount || 0)));
        const provCount = Math.max(0, Math.floor(Number(pool.providerCount || 0)));
        const famCount = Math.max(0, Math.floor(Number(pool.familyCount || 0)));
        const zdrFd = Math.max(0, Math.floor(Number(pool.zdrFaultDomainCount || 0)));
        const localAcc = Math.max(0, Math.floor(Number(pool.localAccountCount || 0)));
        const cloudAcc = Math.max(0, Math.floor(Number(pool.cloudAccountCount || 0)));
        const alertPct = Math.max(0, Math.min(100, Number(notif.coveragePct || 0)));

        const kpis = drillEl("div", "drill-kpis");
        const cards = [
          [
            "Scenarios Passed",
            String(passedCount) + " / " + String(validScenarios.length),
            validScenarios.length > 0 && passedCount === validScenarios.length
              ? "good"
              : passedCount > 0
                ? "warn"
                : "bad",
            "plan limits: " + (report.respectPlanLimits === false ? "off" : "on"),
          ],
          [
            "Fault Domains",
            String(fdCount),
            fdCount >= 3 ? "good" : fdCount >= 2 ? "warn" : "bad",
            String(activeAcc) +
              "/" +
              String(totalAcc) +
              " active" +
              (sharedGroups > 0 ? " · " + String(sharedGroups) + " shared plan(s)" : ""),
          ],
          [
            "Providers & Families",
            String(provCount) + " / " + String(famCount),
            provCount >= 2 && famCount >= 2 ? "good" : "warn",
            String(cloudAcc) + " cloud · " + String(localAcc) + " local",
          ],
          [
            "ZDR Domains",
            String(zdrFd),
            zdrFd >= 2 ? "good" : zdrFd === 1 ? "warn" : "bad",
            "guardrails: " + (pool.guardrailsEnabled ? "on" : "off"),
          ],
          [
            "SPOFs Detected",
            String(spofs.length),
            spofs.length === 0 ? "good" : critSpofs > 0 ? "bad" : "warn",
            String(critSpofs) + " critical",
          ],
          [
            "Alert Coverage",
            drillFmtNum(alertPct, 0) + "%",
            alertPct >= 100 && notif.enabled && !notif.quietHoursSuppressCritical
              ? "good"
              : alertPct > 0
                ? "warn"
                : "bad",
            notif.enabled ? "notifications enabled" : "notifications disabled",
          ],
        ];
        for (let i = 0; i < cards.length; i += 1) {
          const box = drillEl("div", "drill-kpi");
          box.append(
            drillEl("div", "drill-kpi-label", cards[i][0]),
            drillEl(
              "div",
              cards[i][2] ? "drill-kpi-val " + cards[i][2] : "drill-kpi-val",
              cards[i][1],
            ),
            drillEl("div", "drill-kpi-sub", cards[i][3]),
          );
          kpis.append(box);
        }
        wrap.append(kpis);
      }

      function drillGetValidScenarios(report) {
        if (!report || !Array.isArray(report.scenarios)) return [];
        const out = [];
        const seen = new Set();
        for (let i = 0; i < report.scenarios.length; i += 1) {
          const sc = report.scenarios[i];
          if (!sc || typeof sc !== "object" || Array.isArray(sc)) continue;
          const scId = typeof sc.id === "string" ? sc.id.trim() : "";
          if (!scId || drillIsUnsafeKey(scId) || !DRILL_BUILTIN_SCENARIO_SET.has(scId) || seen.has(scId)) {
            continue;
          }
          seen.add(scId);
          out.push(sc);
        }
        return out;
      }

      function getActiveScenarioResult(report) {
        const valid = drillGetValidScenarios(report);
        if (valid.length === 0) return null;
        for (let i = 0; i < valid.length; i += 1) {
          if (valid[i].id === selectedScenarioTabId) return valid[i];
        }
        return valid[0] || null;
      }

      function renderTaskClassMatrix(scenario) {
        const wrap = document.getElementById("drill-matrix-wrap");
        if (!wrap || typeof wrap.replaceChildren !== "function") return;
        wrap.replaceChildren();

        if (!scenario) return;

        const scName = drillScrubText(String(scenario.name || scenario.id || "Scenario"));
        wrap.append(
          drillEl("div", "drill-section-title", "11-TaskClass Survival Matrix — " + scName),
        );

        const rawMatrix = Array.isArray(scenario.taskMatrix) ? scenario.taskMatrix : [];
        const byTask = new Map();
        for (let i = 0; i < rawMatrix.length; i += 1) {
          const entry = rawMatrix[i];
          if (!entry || typeof entry !== "object") continue;
          const tc = typeof entry.taskClass === "string" ? entry.taskClass.trim() : "";
          if (!tc || drillIsUnsafeKey(tc) || !DRILL_VALID_TASK_CLASSES.has(tc)) continue;
          byTask.set(tc, entry);
        }

        const scroll = drillEl("div", "table-scroll drill-table-scroll");
        const table = drillEl("table", "drill-table");
        const thead = document.createElement("thead");
        const headRow = document.createElement("tr");
        const cols = [
          ["Task Class", ""],
          ["Status", ""],
          ["Baseline Route", ""],
          ["Failover Route", ""],
          ["Delta / Flags", "num"],
          ["Detail", ""],
        ];
        for (let i = 0; i < cols.length; i += 1) {
          headRow.append(drillEl("th", cols[i][1], cols[i][0]));
        }
        thead.append(headRow);
        table.append(thead);

        const tbody = document.createElement("tbody");
        for (let i = 0; i < DRILL_CANONICAL_TASK_CLASSES.length; i += 1) {
          const tc = DRILL_CANONICAL_TASK_CLASSES[i];
          const entry = byTask.get(tc) || null;
          const tr = document.createElement("tr");

          const tdTc = document.createElement("td");
          tdTc.append(drillEl("div", "drill-main", tc));
          tr.append(tdTc);

          const tdStatus = document.createElement("td");
          const rawStatus =
            entry && typeof entry.status === "string" && DRILL_VALID_OUTCOMES.has(entry.status)
              ? entry.status
              : "blocked";
          const spec = drillOutcomeBadge(rawStatus);
          tdStatus.append(drillEl("span", spec.cls, spec.label));
          tr.append(tdStatus);

          const tdBase = document.createElement("td");
          if (entry && (entry.baselineModelId || entry.baselineAccountId)) {
            tdBase.append(
              drillEl(
                "div",
                "drill-main",
                drillScrubText(String(entry.baselineModelId || "unknown-model")),
              ),
            );
            const subParts = [];
            if (entry.baselineProvider) {
              subParts.push(drillScrubText(String(entry.baselineProvider)));
            }
            if (entry.baselineAccountLabel || entry.baselineAccountId) {
              subParts.push(
                drillScrubText(String(entry.baselineAccountLabel || entry.baselineAccountId)),
              );
            }
            if (subParts.length > 0) {
              tdBase.append(drillEl("div", "drill-sub", subParts.join(" · ")));
            }
          } else {
            tdBase.append(drillEl("span", "drill-sub", "—"));
          }
          tr.append(tdBase);

          const tdFail = document.createElement("td");
          if (entry && (entry.failoverModelId || entry.failoverAccountId)) {
            tdFail.append(
              drillEl(
                "div",
                "drill-main",
                drillScrubText(String(entry.failoverModelId || "unknown-model")),
              ),
            );
            const subParts = [];
            if (entry.failoverProvider) {
              subParts.push(drillScrubText(String(entry.failoverProvider)));
            }
            if (entry.failoverAccountLabel || entry.failoverAccountId) {
              subParts.push(
                drillScrubText(String(entry.failoverAccountLabel || entry.failoverAccountId)),
              );
            }
            if (subParts.length > 0) {
              tdFail.append(drillEl("div", "drill-sub", subParts.join(" · ")));
            }
          } else {
            tdFail.append(drillEl("span", "drill-sub", "blocked"));
          }
          tr.append(tdFail);

          const tdDelta = document.createElement("td");
          tdDelta.className = "num";
          if (entry && typeof entry.scoreDelta === "number" && Number.isFinite(entry.scoreDelta)) {
            const sign = entry.scoreDelta > 0 ? "+" : "";
            tdDelta.append(drillEl("div", "", sign + entry.scoreDelta.toFixed(3)));
          } else {
            tdDelta.append(drillEl("div", "drill-sub", "—"));
          }
          const flags = [];
          if (entry && entry.crossProviderFailover) flags.push("x-prov");
          if (entry && entry.crossFamilyFailover) flags.push("x-fam");
          if (entry && entry.usedQualityFloorFallback) flags.push("floor");
          if (flags.length > 0) {
            tdDelta.append(drillEl("div", "drill-sub", flags.join(" · ")));
          }
          tr.append(tdDelta);

          const tdDetail = document.createElement("td");
          tdDetail.className = "drill-detail-cell";
          const detailText =
            entry && typeof entry.detail === "string" && entry.detail.trim()
              ? drillScrubText(entry.detail)
              : entry && typeof entry.primaryReasonCode === "string" && entry.primaryReasonCode.trim()
                ? drillScrubText(entry.primaryReasonCode)
                : "—";
          tdDetail.textContent = detailText || "—";
          tr.append(tdDetail);

          tbody.append(tr);
        }

        table.append(tbody);
        scroll.append(table);
        wrap.append(scroll);
      }

      function renderScenarioTabsAndDetail(report) {
        const wrap = document.getElementById("drill-scenarios-wrap");
        if (!wrap || typeof wrap.replaceChildren !== "function") return;
        wrap.replaceChildren();

        const scenarios = drillGetValidScenarios(report);
        if (scenarios.length === 0) {
          wrap.append(drillEl("div", "acc-sub", "No drill scenario results returned."));
          const matrixWrap = document.getElementById("drill-matrix-wrap");
          if (matrixWrap && typeof matrixWrap.replaceChildren === "function") {
            matrixWrap.replaceChildren();
          }
          return;
        }

        const active = getActiveScenarioResult(report);
        if (active && typeof active.id === "string") {
          selectedScenarioTabId = active.id;
        }

        wrap.append(drillEl("div", "drill-section-title", "Scenario Results"));
        const tabs = drillEl("div", "drill-tabs");

        for (let i = 0; i < scenarios.length; i += 1) {
          const sc = scenarios[i];
          const scId = sc.id.trim();

          const isSelected = scId === selectedScenarioTabId;
          const btn = drillEl(
            "button",
            isSelected ? "drill-tab-btn drill-tab-active" : "drill-tab-btn",
          );
          btn.type = "button";
          btn.setAttribute("data-drill-scenario-tab", scId);
          btn.setAttribute("aria-pressed", isSelected ? "true" : "false");

          const rate = Math.max(0, Math.min(100, Number(sc.survivalRatePct || 0)));
          const survived = Math.max(0, Math.floor(Number(sc.survivedTaskClasses || 0)));
          const total = Math.max(1, Math.floor(Number(sc.totalTaskClasses || 11)));
          const passBadge = drillEl(
            "span",
            sc.passed ? "badge healthy" : "badge throttled",
            sc.passed ? "PASS" : "FAIL",
          );
          const labelSpan = drillEl(
            "span",
            "",
            drillScrubText(String(sc.name || scId)) +
              " · " +
              drillFmtNum(rate, 0) +
              "% (" +
              String(survived) +
              "/" +
              String(total) +
              ")",
          );
          btn.append(passBadge, labelSpan);
          btn.addEventListener("click", () => {
            selectScenarioTab(scId);
          });
          tabs.append(btn);
        }
        wrap.append(tabs);

        if (active) {
          const bar = drillEl("div", "drill-scenario-bar");
          const pills = drillEl("div", "drill-pill-row");
          const activeRate = Math.max(0, Math.min(100, Number(active.survivalRatePct || 0)));
          pills.append(
            drillEl(
              "span",
              active.passed ? "badge healthy" : "badge throttled",
              active.passed ? "PASSED" : "FAILED",
            ),
            drillEl("span", "badge family", "survival: " + drillFmtNum(activeRate, 1) + "%"),
            drillEl(
              "span",
              "badge muted-badge",
              "unaffected: " + String(Math.max(0, Math.floor(Number(active.unaffectedCount || 0)))),
            ),
            drillEl(
              "span",
              "badge family",
              "failed over: " + String(Math.max(0, Math.floor(Number(active.failedOverCount || 0)))),
            ),
            drillEl(
              "span",
              "badge critical",
              "degraded: " + String(Math.max(0, Math.floor(Number(active.degradedFloorCount || 0)))),
            ),
            drillEl(
              "span",
              "badge memory",
              "local: " + String(Math.max(0, Math.floor(Number(active.downgradedLocalCount || 0)))),
            ),
            drillEl(
              "span",
              Number(active.blockedCount || 0) > 0 ? "badge throttled" : "badge muted-badge",
              "blocked: " + String(Math.max(0, Math.floor(Number(active.blockedCount || 0)))),
            ),
          );
          if (Array.isArray(active.affectedAccountIds) && active.affectedAccountIds.length > 0) {
            const safeIds = [];
            for (let i = 0; i < active.affectedAccountIds.length; i += 1) {
              const id = drillScrubText(String(active.affectedAccountIds[i] || ""));
              if (id && !drillIsUnsafeKey(id)) safeIds.push(id);
            }
            if (safeIds.length > 0) {
              pills.append(drillEl("span", "badge muted-badge", "affected: " + safeIds.join(", ")));
            }
          }
          if (Array.isArray(active.planLimitedAccountIds) && active.planLimitedAccountIds.length > 0) {
            const safeLim = [];
            for (let i = 0; i < active.planLimitedAccountIds.length; i += 1) {
              const id = drillScrubText(String(active.planLimitedAccountIds[i] || ""));
              if (id && !drillIsUnsafeKey(id)) safeLim.push(id);
            }
            if (safeLim.length > 0) {
              pills.append(
                drillEl("span", "badge critical", "plan-limited: " + safeLim.join(", ")),
              );
            }
          }
          bar.append(pills);

          if (typeof active.description === "string" && active.description.trim()) {
            bar.append(drillEl("div", "drill-sub", drillScrubText(active.description)));
          }

          if (Array.isArray(active.findings) && active.findings.length > 0) {
            const findingsEl = drillEl("div", "drill-findings");
            for (let i = 0; i < active.findings.length; i += 1) {
              const cleanFinding = drillScrubText(String(active.findings[i] || ""));
              if (cleanFinding) {
                findingsEl.append(drillEl("div", "", "• " + cleanFinding));
              }
            }
            if (findingsEl.children && findingsEl.children.length > 0) {
              bar.append(findingsEl);
            }
          }
          wrap.append(bar);
        }

        renderTaskClassMatrix(active);
      }

      function renderInsightsPanels(report) {
        const grid = document.getElementById("drill-insights-grid");
        if (!grid || typeof grid.replaceChildren !== "function") return;
        grid.replaceChildren();

        // 1. Single Points of Failure (SPOFs)
        const spofPanel = drillEl("div", "drill-panel");
        spofPanel.id = "drill-spofs-wrap";
        const spofs = Array.isArray(report.spofs) ? report.spofs : [];
        spofPanel.append(
          drillEl(
            "div",
            "drill-section-title",
            "Single Points of Failure (" + String(spofs.length) + ")",
          ),
        );
        const spofList = drillEl("div", "drill-list");
        if (spofs.length === 0) {
          spofList.append(
            drillEl("div", "acc-sub", "No single points of failure detected across this drill scope."),
          );
        } else {
          for (let i = 0; i < spofs.length; i += 1) {
            const sp = spofs[i];
            if (!sp || typeof sp !== "object") continue;
            const sev =
              typeof sp.severity === "string" && DRILL_VALID_SPOF_SEVERITIES.has(sp.severity)
                ? sp.severity
                : "medium";
            const item = drillEl("div", "drill-item");
            const head = drillEl("div", "drill-item-head");
            head.append(
              drillEl("span", drillSpofBadgeClass(sev), sev.toUpperCase()),
              drillEl("span", "drill-sub", drillScrubText(String(sp.kind || "spof"))),
            );
            item.append(
              head,
              drillEl("div", "drill-main", drillScrubText(String(sp.title || "SPOF"))),
            );
            const cleanDetail = drillScrubText(String(sp.detail || ""));
            if (cleanDetail) {
              item.append(drillEl("div", "drill-sub", cleanDetail));
            }
            const metaParts = [];
            if (Array.isArray(sp.affectedAccountIds) && sp.affectedAccountIds.length > 0) {
              const safeIds = [];
              for (let j = 0; j < sp.affectedAccountIds.length; j += 1) {
                const aid = drillScrubText(String(sp.affectedAccountIds[j] || ""));
                if (aid && !drillIsUnsafeKey(aid)) safeIds.push(aid);
              }
              if (safeIds.length > 0) metaParts.push("accounts: " + safeIds.join(", "));
            }
            if (Array.isArray(sp.affectedTaskClasses) && sp.affectedTaskClasses.length > 0) {
              const safeTcs = [];
              for (let j = 0; j < sp.affectedTaskClasses.length; j += 1) {
                const tc = String(sp.affectedTaskClasses[j] || "").trim();
                if (tc && DRILL_VALID_TASK_CLASSES.has(tc)) safeTcs.push(tc);
              }
              if (safeTcs.length > 0) metaParts.push("tasks: " + safeTcs.join(", "));
            }
            if (metaParts.length > 0) {
              item.append(drillEl("div", "drill-sub", metaParts.join(" · ")));
            }
            const safeCmd = drillSanitizeCommandHint(sp.recommendedCommand);
            if (safeCmd) {
              item.append(drillEl("div", "drill-cmd", "$ " + safeCmd));
            }
            spofList.append(item);
          }
        }
        spofPanel.append(spofList);
        grid.append(spofPanel);

        // 2. Notification Alert Coverage Summary
        const alertPanel = drillEl("div", "drill-panel");
        alertPanel.id = "drill-alerts-wrap";
        alertPanel.append(drillEl("div", "drill-section-title", "Notification Alert Coverage"));
        const notif =
          report.notificationCoverage && typeof report.notificationCoverage === "object"
            ? report.notificationCoverage
            : {};
        const alertPct = Math.max(0, Math.min(100, Number(notif.coveragePct || 0)));
        const readPts = Math.max(0, Math.floor(Number(notif.readinessPoints || 0)));
        const maxPts = Math.max(1, Math.floor(Number(notif.maxReadinessPoints || 8)));
        const channels = Array.isArray(notif.activeChannels)
          ? notif.activeChannels.filter((c) => c === "macos" || c === "webhook")
          : [];
        const covered = Array.isArray(notif.coveredCriticalEvents)
          ? notif.coveredCriticalEvents.map((e) => drillScrubText(String(e || ""))).filter(Boolean)
          : [];
        const missing = Array.isArray(notif.missingCriticalEvents)
          ? notif.missingCriticalEvents.map((e) => drillScrubText(String(e || ""))).filter(Boolean)
          : [];

        const alertItem = drillEl("div", "drill-item");
        const alertHead = drillEl("div", "drill-pill-row");
        alertHead.append(
          drillEl(
            "span",
            notif.enabled ? "badge healthy" : "badge throttled",
            notif.enabled ? "ENABLED" : "DISABLED",
          ),
          drillEl("span", "badge family", drillFmtNum(alertPct, 0) + "% critical coverage"),
          drillEl("span", "badge muted-badge", String(readPts) + "/" + String(maxPts) + " pts"),
        );
        alertItem.append(alertHead);
        alertItem.append(
          drillEl(
            "div",
            "drill-sub",
            "Rules: " +
              String(Math.max(0, Math.floor(Number(notif.enabledRules || 0)))) +
              "/" +
              String(Math.max(0, Math.floor(Number(notif.totalRules || 0)))) +
              " enabled · channels: " +
              (channels.length > 0 ? channels.join(", ") : "none"),
          ),
        );
        if (notif.quietHoursSuppressCritical === true) {
          alertItem.append(
            drillEl(
              "div",
              "drill-sub",
              "Warning: UTC quiet hours suppress critical alerts (enable bypassCritical).",
            ),
          );
        }
        alertItem.append(
          drillEl(
            "div",
            "drill-sub",
            "Covered critical events: " + (covered.length > 0 ? covered.join(", ") : "none"),
          ),
        );
        if (missing.length > 0) {
          alertItem.append(
            drillEl("div", "drill-sub", "Missing critical events: " + missing.join(", ")),
          );
        }
        alertItem.append(
          drillEl(
            "div",
            "drill-sub",
            "Proactive warnings: " + (notif.hasProactiveWarningCoverage ? "covered" : "not covered"),
          ),
        );
        alertPanel.append(alertItem);
        grid.append(alertPanel);

        // 3. Recommended Actions (strictly allowlisted) & Advisories
        const actionsPanel = drillEl("div", "drill-panel");
        actionsPanel.id = "drill-actions-wrap";
        actionsPanel.append(
          drillEl("div", "drill-section-title", "Recommended Actions & Advisories"),
        );
        const actionsList = drillEl("div", "drill-list");

        const rawCmds = Array.isArray(report.recommendedCommands) ? report.recommendedCommands : [];
        const seenCmds = new Set();
        const safeCmds = [];
        for (let i = 0; i < rawCmds.length; i += 1) {
          const safeCmd = drillSanitizeCommandHint(rawCmds[i]);
          if (safeCmd && !seenCmds.has(safeCmd)) {
            seenCmds.add(safeCmd);
            safeCmds.push(safeCmd);
          }
        }

        if (safeCmds.length > 0) {
          const cmdBox = drillEl("div", "drill-item");
          cmdBox.append(drillEl("div", "drill-main", "Allowlisted CLI Commands"));
          for (let i = 0; i < safeCmds.length; i += 1) {
            cmdBox.append(drillEl("div", "drill-cmd", "$ " + safeCmds[i]));
          }
          actionsList.append(cmdBox);
        } else {
          actionsList.append(
            drillEl("div", "acc-sub", "No remediation commands recommended for this drill."),
          );
        }

        const rawAdvisories = Array.isArray(report.advisories) ? report.advisories : [];
        const cleanAdvisories = [];
        for (let i = 0; i < rawAdvisories.length; i += 1) {
          const clean = drillScrubText(String(rawAdvisories[i] || ""));
          if (clean) cleanAdvisories.push(clean);
        }
        if (cleanAdvisories.length > 0) {
          const advBox = drillEl("div", "drill-item");
          advBox.append(drillEl("div", "drill-main", "Advisories"));
          for (let i = 0; i < cleanAdvisories.length; i += 1) {
            advBox.append(drillEl("div", "drill-sub", "• " + cleanAdvisories[i]));
          }
          actionsList.append(advBox);
        }

        actionsPanel.append(actionsList);
        grid.append(actionsPanel);
      }

      function renderDrillReport(report) {
        renderDrillSummary(report);
        renderScenarioTabsAndDetail(report);
        renderInsightsPanels(report);
      }

      function selectScenarioTab(scenarioId) {
        if (!latestReport || typeof scenarioId !== "string") return false;
        const cleanId = scenarioId.trim();
        if (!cleanId || drillIsUnsafeKey(cleanId) || !DRILL_BUILTIN_SCENARIO_SET.has(cleanId)) {
          return false;
        }
        const scenarios = drillGetValidScenarios(latestReport);
        let found = false;
        for (let i = 0; i < scenarios.length; i += 1) {
          if (scenarios[i].id === cleanId) {
            found = true;
            break;
          }
        }
        if (!found) return false;
        selectedScenarioTabId = cleanId;
        renderScenarioTabsAndDetail(latestReport);
        return true;
      }

      function readDrillRequestPayload(opts) {
        const scenarioEl = document.getElementById("drill-scenario-select");
        const providerEl = document.getElementById("drill-target-provider");
        const accountEl = document.getElementById("drill-target-account");
        const profileEl = document.getElementById("drill-profile");
        const presetEl = document.getElementById("drill-preset");
        const weightEl = document.getElementById("drill-weight");
        const trustEl = document.getElementById("drill-trust-tier");
        const trafficEl = document.getElementById("drill-traffic-class");
        const planLimitsEl = document.getElementById("drill-respect-plan-limits");

        const rawScenario =
          opts && opts.scenario !== undefined
            ? String(opts.scenario).trim()
            : scenarioEl && typeof scenarioEl.value === "string"
              ? scenarioEl.value.trim()
              : "all";
        const scenario = rawScenario || "all";
        if (drillIsUnsafeKey(scenario) || !DRILL_VALID_SCENARIOS.has(scenario)) {
          return { ok: false, error: "Invalid drill scenario selection." };
        }

        const payload = { scenario };

        const rawProvider =
          opts && opts.targetProvider !== undefined
            ? String(opts.targetProvider).trim()
            : providerEl && typeof providerEl.value === "string"
              ? providerEl.value.trim()
              : "";
        if (rawProvider) {
          if (drillIsUnsafeKey(rawProvider) || !DRILL_VALID_PROVIDERS.has(rawProvider)) {
            return { ok: false, error: "Invalid target provider selection." };
          }
          payload.targetProvider = rawProvider;
        }

        const rawAccount =
          opts && opts.targetAccountId !== undefined
            ? String(opts.targetAccountId)
            : accountEl && typeof accountEl.value === "string"
              ? accountEl.value
              : "";
        const checkedAcc = drillValidateSlug(rawAccount, DRILL_SAFE_ACCOUNT_RE, "target account ID");
        if (!checkedAcc.ok) return checkedAcc;
        if (checkedAcc.value) {
          payload.targetAccountId = checkedAcc.value;
        }

        const rawProfile =
          opts && opts.profile !== undefined
            ? String(opts.profile)
            : profileEl && typeof profileEl.value === "string"
              ? profileEl.value
              : "";
        const checkedProfile = drillValidateSlug(rawProfile, DRILL_SAFE_PROFILE_RE, "profile ID");
        if (!checkedProfile.ok) return checkedProfile;
        if (checkedProfile.value) {
          payload.profile = checkedProfile.value;
        }

        const rawPreset =
          opts && opts.preset !== undefined
            ? String(opts.preset).trim()
            : presetEl && typeof presetEl.value === "string"
              ? presetEl.value.trim()
              : "";
        if (rawPreset) {
          if (drillIsUnsafeKey(rawPreset) || !DRILL_VALID_PRESETS.has(rawPreset)) {
            return { ok: false, error: "Invalid routing preset selection." };
          }
          payload.preset = rawPreset;
        }

        const rawWeight =
          opts && opts.weight !== undefined
            ? String(opts.weight).trim()
            : weightEl && typeof weightEl.value === "string"
              ? weightEl.value.trim()
              : "";
        if (rawWeight) {
          if (drillIsUnsafeKey(rawWeight) || !DRILL_VALID_WEIGHTS.has(rawWeight)) {
            return { ok: false, error: "Invalid task weight selection." };
          }
          payload.weight = rawWeight;
        }

        const rawTrust =
          opts && opts.trustTier !== undefined
            ? String(opts.trustTier).trim()
            : trustEl && typeof trustEl.value === "string"
              ? trustEl.value.trim()
              : "";
        if (rawTrust) {
          if (drillIsUnsafeKey(rawTrust) || !DRILL_VALID_TRUST_TIERS.has(rawTrust)) {
            return { ok: false, error: "Invalid trust tier selection." };
          }
          payload.trustTier = rawTrust;
        }

        const rawTraffic =
          opts && opts.trafficClass !== undefined
            ? String(opts.trafficClass).trim()
            : trafficEl && typeof trafficEl.value === "string"
              ? trafficEl.value.trim()
              : "";
        if (rawTraffic) {
          if (drillIsUnsafeKey(rawTraffic) || !DRILL_VALID_TRAFFIC_CLASSES.has(rawTraffic)) {
            return { ok: false, error: "Invalid traffic class selection." };
          }
          payload.trafficClass = rawTraffic;
        }

        const respectPlanLimits =
          opts && typeof opts.respectPlanLimits === "boolean"
            ? opts.respectPlanLimits
            : planLimitsEl
              ? Boolean(planLimitsEl.checked)
              : true;
        payload.respectPlanLimits = respectPlanLimits;

        return { ok: true, payload };
      }

      async function runDrill(opts) {
        const built = readDrillRequestPayload(opts);
        if (!built.ok) {
          drillSetActionOut(built.error);
          drillSetStatusBadge("invalid input", "critical");
          return null;
        }

        const reqSeq = (drillRunSeq += 1);
        const reqDrillSession = drillSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const isCurrentRun = () =>
          reqSeq === drillRunSeq &&
          reqDrillSession === drillSessionSeq &&
          (typeof sessionSeq !== "number" || reqSession === sessionSeq);

        drillAbortSafe(activeRunAbort);
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeRunAbort = controller;
        isRunningDrill = true;
        drillSetActionOut("");
        drillSetStatusBadge("running...", "family");
        syncDrillButtons();

        try {
          const res = await drillFetchJson("/api/drill", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(built.payload),
            ...(controller ? { signal: controller.signal } : {}),
          });

          if (!isCurrentRun()) return null;

          if (res.status === 401) {
            isRunningDrill = false;
            syncDrillButtons();
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return null;
          }

          if (!res.ok || !res.data || typeof res.data !== "object" || Array.isArray(res.data)) {
            const errMsg = drillScrubText(
              String(res.error || "Drill execution failed (HTTP " + String(res.status || 0) + ")."),
            );
            drillSetActionOut(errMsg || "Drill execution failed.");
            drillSetStatusBadge("drill error", "throttled");
            return null;
          }

          if (drillHasUnsafeKeyDeep(res.data)) {
            drillSetActionOut("Rejected unsafe prototype key in drill response payload.");
            drillSetStatusBadge("invalid response", "throttled");
            return null;
          }

          latestReport = res.data;
          const scenarios = drillGetValidScenarios(latestReport);
          let keepTab = false;
          for (let i = 0; i < scenarios.length; i += 1) {
            if (scenarios[i].id === selectedScenarioTabId) {
              keepTab = true;
              break;
            }
          }
          if (!keepTab) {
            selectedScenarioTabId = scenarios[0] ? scenarios[0].id : "";
          }

          renderDrillReport(latestReport);

          const score = Math.max(0, Math.min(100, Math.round(Number(latestReport.overallScore || 0))));
          const rawGrade =
            typeof latestReport.grade === "string" ? latestReport.grade.trim().toUpperCase() : "F";
          const grade = DRILL_VALID_GRADES.has(rawGrade) ? rawGrade : "F";
          const tone = drillGradeTone(grade);
          drillSetStatusBadge("score " + String(score) + "/100 (" + grade + ")", tone.badgeTone);

          return latestReport;
        } finally {
          if (activeRunAbort === controller) {
            activeRunAbort = null;
          }
          if (isCurrentRun()) {
            isRunningDrill = false;
            syncDrillButtons();
          }
        }
      }

      function clearDrillView() {
        drillSessionSeq += 1;
        scenariosLoadSeq += 1;
        drillRunSeq += 1;
        drillAbortSafe(activeScenariosAbort);
        drillAbortSafe(activeRunAbort);
        activeScenariosAbort = null;
        activeRunAbort = null;
        isLoadingScenarios = false;
        isRunningDrill = false;
        latestReport = null;
        selectedScenarioTabId = "";

        populateScenarioSelect(DRILL_CANONICAL_SCENARIOS.slice());
        const scenarioEl = document.getElementById("drill-scenario-select");
        if (scenarioEl) scenarioEl.value = "all";
        updateSelectedScenarioDescription();

        const resetBlankIds = [
          "drill-target-provider",
          "drill-target-account",
          "drill-profile",
          "drill-preset",
          "drill-weight",
          "drill-trust-tier",
          "drill-traffic-class",
        ];
        for (let i = 0; i < resetBlankIds.length; i += 1) {
          const el = document.getElementById(resetBlankIds[i]);
          if (el) el.value = "";
        }
        const planLimitsEl = document.getElementById("drill-respect-plan-limits");
        if (planLimitsEl) planLimitsEl.checked = true;

        const clearWrapIds = [
          "drill-summary-wrap",
          "drill-scenarios-wrap",
          "drill-matrix-wrap",
          "drill-insights-grid",
        ];
        for (let i = 0; i < clearWrapIds.length; i += 1) {
          const wrap = document.getElementById(clearWrapIds[i]);
          if (wrap && typeof wrap.replaceChildren === "function") {
            wrap.replaceChildren();
          }
        }

        drillSetActionOut("");
        drillSetStatusBadge("locked", "muted-badge");
        syncDrillButtons();
      }

      const runBtn = document.getElementById("drill-run-btn");
      if (runBtn && typeof runBtn.addEventListener === "function") {
        runBtn.addEventListener("click", () => {
          void runDrill();
        });
      }

      const refreshBtn = document.getElementById("drill-refresh-scenarios-btn");
      if (refreshBtn && typeof refreshBtn.addEventListener === "function") {
        refreshBtn.addEventListener("click", () => {
          void loadDrillScenarios();
        });
      }

      const scenarioSelect = document.getElementById("drill-scenario-select");
      if (scenarioSelect && typeof scenarioSelect.addEventListener === "function") {
        scenarioSelect.addEventListener("change", () => {
          updateSelectedScenarioDescription();
        });
      }

      syncDrillButtons();

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceDrillUi = {
          loadDrillScenarios,
          runDrill,
          selectScenarioTab,
          syncAdminState,
          clearDrillView,
          scrubText: drillScrubText,
        };
      }
    })();`;
}
