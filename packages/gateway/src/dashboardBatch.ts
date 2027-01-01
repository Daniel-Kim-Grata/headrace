/**
 * Safe HTML, responsive dark-mode CSS, and pure-DOM inline JS fragments for the
 * Cockpit Quota-Aware Batch Launcher (`#batch-launcher-section`).
 *
 * Uses strictly safe DOM creation APIs compatible with browsers and minimal node:vm harnesses.
 */

export function renderBatchStylesCss(): string {
  return `
    .batch-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }
    .batch-head-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .batch-admin-note {
      padding: 7px 10px;
      border-radius: 8px;
      background: rgba(251, 191, 36, 0.1);
      border: 1px solid rgba(251, 191, 36, 0.35);
      color: var(--amber);
      margin-bottom: 12px;
    }
    .batch-input-wrap {
      display: grid;
      gap: 6px;
      margin-bottom: 12px;
      min-width: 0;
    }
    .batch-label {
      display: block;
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
    }
    .batch-textarea {
      width: 100%;
      min-width: 0;
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 9px 11px;
      font-size: 12px;
      font-family: var(--mono);
      line-height: 1.45;
      resize: vertical;
    }
    .batch-controls {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: flex-end;
      margin-bottom: 4px;
    }
    .batch-field {
      display: grid;
      gap: 4px;
      min-width: 0;
      flex: 1 1 155px;
    }
    .batch-field-num {
      flex: 0 1 130px;
    }
    .batch-field select,
    .batch-field input {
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
    .batch-checks {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 12px;
      padding: 6px 2px;
    }
    .batch-progress-wrap {
      margin-top: 12px;
      padding: 12px;
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-width: 0;
      gap: 10px;
    }
    .batch-progress-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      font-family: var(--mono);
      font-size: 12px;
    }
    .batch-progress-wrap:empty,
    .batch-plan-wrap:empty,
    .batch-results-wrap:empty {
      display: none;
    }
    .batch-plan-wrap,
    .batch-results-wrap {
      margin-top: 12px;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-width: 0;
      gap: 10px;
    }
    .batch-section-title {
      font-size: 11px;
      font-family: var(--mono);
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .batch-kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(165px, 1fr));
      gap: 10px;
    }
    .batch-kpi {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      min-width: 0;
    }
    .batch-kpi-label {
      font-size: 11px;
      color: var(--muted);
    }
    .batch-kpi-val {
      font-size: 18px;
      font-weight: 700;
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .batch-kpi-val.good { color: var(--green); }
    .batch-kpi-val.warn { color: var(--amber); }
    .batch-kpi-val.bad { color: var(--red); }
    .batch-kpi-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .batch-advisories {
      display: grid;
      gap: 4px;
      padding: 8px 10px;
      border-radius: 8px;
      background: rgba(251, 191, 36, 0.08);
      border: 1px solid rgba(251, 191, 36, 0.35);
      color: var(--amber);
      font-family: var(--mono);
      font-size: 11px;
      overflow-wrap: anywhere;
    }
    .batch-pill-row {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      align-items: center;
    }
    .batch-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      font-family: var(--mono);
      min-width: 680px;
    }
    .batch-table th,
    .batch-table td {
      text-align: left;
      padding: 8px 8px;
      border-bottom: 1px solid rgba(38, 49, 71, 0.7);
      vertical-align: top;
    }
    .batch-table th {
      color: var(--muted);
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .batch-table th.num,
    .batch-table td.num {
      text-align: right;
    }
    .batch-main {
      font-weight: 700;
      color: var(--text);
      overflow-wrap: anywhere;
    }
    .batch-sub {
      font-size: 11px;
      color: var(--muted);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .batch-out-cell {
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      max-width: 340px;
    }
    @media (max-width: 720px) {
      .batch-head-group,
      .batch-controls,
      .batch-checks {
        width: 100%;
        flex-direction: column;
        align-items: stretch;
      }
      .batch-field,
      .batch-field-num,
      #batch-prompts-input,
      #batch-task-class,
      #batch-preset,
      #batch-weight,
      #batch-traffic-class,
      #batch-concurrency,
      #batch-timeout-sec,
      #batch-plan-btn,
      #batch-run-btn,
      #batch-cancel-btn {
        min-width: 0;
        width: 100%;
        flex: 0 0 auto;
      }
      .batch-kpis {
        grid-template-columns: 1fr;
      }
      .batch-table {
        min-width: 560px;
      }
    }
  `;
}

export function renderBatchSectionHtml(): string {
  return `<section class="card" id="batch-launcher-section">
      <div class="batch-head">
        <div class="batch-head-group">
          <h2 style="margin:0;">Quota-Aware Batch Launcher</h2>
          <span class="badge muted-badge" id="batch-status-badge">idle</span>
        </div>
        <div class="batch-head-group">
          <button class="secondary small" id="batch-plan-btn" type="button">Plan Batch</button>
          <button class="small" id="batch-run-btn" type="button" disabled>Run Batch</button>
          <button class="danger small" id="batch-cancel-btn" type="button" disabled>Cancel Batch</button>
        </div>
      </div>
      <div class="acc-sub batch-admin-note" id="batch-admin-note" style="display:none;"></div>
      <div class="batch-input-wrap">
        <label class="acc-sub batch-label" for="batch-prompts-input">Batch Prompts (one prompt per line, JSON array, or JSONL objects · up to 100 items)</label>
        <textarea class="batch-textarea" id="batch-prompts-input" rows="5" aria-label="Batch Prompts" placeholder="One prompt per line, JSON array, or JSONL objects (e.g. {&quot;id&quot;:&quot;item-001&quot;,&quot;prompt&quot;:&quot;Review error handling&quot;})..."></textarea>
      </div>
      <div class="batch-controls" id="batch-controls">
        <div class="batch-field">
          <label class="acc-sub batch-label" for="batch-task-class">Task Class</label>
          <select id="batch-task-class" aria-label="Batch Task Class">
            <option value="architecture_planning">architecture_planning</option>
            <option value="backend_implementation" selected>backend_implementation</option>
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
        </div>
        <div class="batch-field">
          <label class="acc-sub batch-label" for="batch-preset">Preset</label>
          <select id="batch-preset" aria-label="Batch Routing Preset">
            <option value="balanced" selected>balanced</option>
            <option value="drain_first">drain_first</option>
            <option value="quality_first">quality_first</option>
            <option value="conserve_cost">conserve_cost</option>
          </select>
        </div>
        <div class="batch-field">
          <label class="acc-sub batch-label" for="batch-weight">Weight</label>
          <select id="batch-weight" aria-label="Batch Task Weight">
            <option value="light">light</option>
            <option value="medium" selected>medium</option>
            <option value="heavy">heavy</option>
          </select>
        </div>
        <div class="batch-field">
          <label class="acc-sub batch-label" for="batch-traffic-class">Traffic Class</label>
          <select id="batch-traffic-class" aria-label="Batch Traffic Class">
            <option value="background" selected>background</option>
            <option value="swarm">swarm</option>
          </select>
        </div>
        <div class="batch-field batch-field-num">
          <label class="acc-sub batch-label" for="batch-concurrency">Concurrency (1-16)</label>
          <input id="batch-concurrency" type="number" min="1" max="16" value="4" aria-label="Batch Concurrency" />
        </div>
        <div class="batch-field batch-field-num">
          <label class="acc-sub batch-label" for="batch-timeout-sec">Timeout sec (5-600)</label>
          <input id="batch-timeout-sec" type="number" min="5" max="600" value="120" aria-label="Batch Timeout Seconds" />
        </div>
        <div class="batch-checks">
          <label class="check"><input type="checkbox" id="batch-fail-fast" /> Fail Fast</label>
          <label class="check"><input type="checkbox" id="batch-dry-run" checked /> Dry Run</label>
        </div>
      </div>
      <div class="out" id="batch-action-out" style="display:none; margin-top:10px;"></div>
      <div class="batch-progress-wrap" id="batch-progress-wrap" style="display:none;"></div>
      <div class="batch-plan-wrap" id="batch-plan-wrap"></div>
      <div class="batch-results-wrap" id="batch-results-wrap"></div>
    </section>`;
}

export function renderBatchScriptJs(): string {
  return `(function () {
      const MAX_BATCH_ITEMS = 100;
      const MAX_BATCH_PROMPT_CHARS = 16000;
      const MAX_BATCH_SYSTEM_PROMPT_CHARS = 4000;
      const MAX_BATCH_INPUT_CHARS = 512 * 1024;
      const MAX_NDJSON_LINE_CHARS = 128000;
      const MAX_STREAM_LINES = 256;
      const MAX_OUTPUT_PREVIEW_CHARS = 280;

      const SAFE_ITEM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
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
      const VALID_PRESETS = new Set([
        "balanced",
        "drain_first",
        "quality_first",
        "conserve_cost",
      ]);
      const VALID_WEIGHTS = new Set(["light", "medium", "heavy"]);
      const VALID_TRAFFIC_CLASSES = new Set(["background", "swarm"]);
      const VALID_TRUST_TIERS = new Set(["public", "private", "regulated"]);
      const DOC_OPTION_KEYS = new Set([
        "defaults",
        "maxConcurrency",
        "trafficClass",
        "timeoutSec",
        "failFast",
        "dryRun",
        "stream",
      ]);
      const DOC_OPTIONS_UNSUPPORTED_ERR =
        "Pasted JSON objects only support the 'items' field. Document-level defaults and batch options (including trustTier, requireZeroDataRetention, profile) are not applied by pasted JSON input; run via 'headrace batch --input ...' CLI or configure per-item fields / UI controls.";
      const ALLOWED_ITEM_KEYS = new Set([
        "id",
        "prompt",
        "systemPrompt",
        "taskClass",
        "preset",
        "weight",
        "profile",
        "model",
        "trustTier",
        "requireZeroDataRetention",
        "maxTokens",
      ]);

      let batchSessionSeq = 0;
      let planSeq = 0;
      let runSeq = 0;
      let isPlanning = false;
      let isRunning = false;
      let activePlanAbort = null;
      let activeRunAbort = null;
      let activeRunReader = null;
      let latestPlan = null;
      let latestRunStart = null;
      let latestRunSummary = null;
      let latestRunEndState = "";
      let latestRunItems = [];
      let latestRunItemMap = new Map();

      function batchEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function batchIsUnsafeKey(raw) {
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

      function batchHasUnsafeOwnKey(obj) {
        if (!obj || typeof obj !== "object") return false;
        const keys = Object.getOwnPropertyNames(obj);
        for (let k = 0; k < keys.length; k += 1) {
          if (batchIsUnsafeKey(keys[k])) return true;
        }
        return false;
      }

      function batchHasUnsafeKeyDeep(root) {
        const stack = [root];
        const seen = new Set();
        while (stack.length > 0) {
          const cur = stack.pop();
          if (!cur || typeof cur !== "object") continue;
          if (seen.has(cur)) continue;
          seen.add(cur);
          if (Array.isArray(cur)) {
            for (let i = 0; i < cur.length; i += 1) {
              const item = cur[i];
              if (item && typeof item === "object") stack.push(item);
            }
            continue;
          }
          const keys = Object.getOwnPropertyNames(cur);
          for (let i = 0; i < keys.length; i += 1) {
            const key = keys[i];
            if (batchIsUnsafeKey(key)) return true;
            const child = cur[key];
            if (child && typeof child === "object") stack.push(child);
          }
        }
        return false;
      }

      function batchPad3(num) {
        if (num < 10) return "00" + String(num);
        if (num < 100) return "0" + String(num);
        return String(num);
      }

      function batchCanMutate() {
        return typeof canMutateAdmin === "function" ? Boolean(canMutateAdmin()) : false;
      }

      function batchStripPemBlocks(text) {
        const beginMark = "-----" + "BEGIN ";
        const endMark = "-----" + "END ";
        const tailMark = "-----";
        if (text.indexOf(beginMark) === -1 && text.indexOf(endMark) === -1) return text;
        let out = "";
        let cursor = 0;
        while (cursor < text.length) {
          const bIdx = text.indexOf(beginMark, cursor);
          if (bIdx === -1) {
            out += text.slice(cursor);
            break;
          }
          out += text.slice(cursor, bIdx);
          const hClose = text.indexOf(tailMark, bIdx + beginMark.length);
          if (hClose === -1) {
            out += "[REDACTED]";
            break;
          }
          const eIdx = text.indexOf(endMark, hClose + tailMark.length);
          if (eIdx !== -1) {
            const eClose = text.indexOf(tailMark, eIdx + endMark.length);
            if (eClose !== -1) {
              out += "[REDACTED]";
              cursor = eClose + tailMark.length;
              continue;
            }
          }
          out += "[REDACTED]";
          cursor = hClose + tailMark.length;
        }
        return out;
      }

      function batchScrubString(raw, preserveNewlines) {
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
          if (c === 0x0a) {
            out += preserveNewlines ? "\\n" : " ";
          } else if (c === 0x0d) {
            if (!preserveNewlines) out += " ";
          } else if (c === 0x09) {
            out += " ";
          } else if (c >= 0x20 && c !== 0x7f && (c < 0x80 || c > 0x9f)) {
            out += raw.charAt(i);
          }
          i += 1;
        }
        out = batchStripPemBlocks(out)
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
          .replace(
            /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\\.)+[A-Za-z]{2,}/g,
            "[redacted-email]",
          )
          .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "[redacted-uuid]")
          .replace(/[0-9a-f]{32,}/gi, "[REDACTED]");
        return preserveNewlines ? out.trim() : out.replace(/\\s+/g, " ").trim();
      }

      function batchScrubText(raw) {
        return batchScrubString(raw, false);
      }

      function batchScrubOutput(raw) {
        const clean = batchScrubString(raw, true);
        if (clean.length <= MAX_OUTPUT_PREVIEW_CHARS) return clean;
        return clean.slice(0, MAX_OUTPUT_PREVIEW_CHARS).trimEnd() + "...";
      }

      function batchFmtUsd(n) {
        const v = Number(n || 0);
        if (!Number.isFinite(v) || v < 0) return "$0.0000";
        return "$" + (v >= 1 ? v.toFixed(2) : v.toFixed(4));
      }

      function batchFmtTokens(n) {
        const v = Number(n || 0);
        if (!Number.isFinite(v) || v <= 0) return "0";
        if (v >= 1000000) return (v / 1000000).toFixed(2) + "M";
        if (v >= 1000) return (v / 1000).toFixed(1) + "k";
        return String(Math.round(v));
      }

      function batchFmtDurationMs(ms) {
        const v = Number(ms || 0);
        if (!Number.isFinite(v) || v <= 0) return "0ms";
        if (v >= 60000) return (v / 60000).toFixed(1) + "m";
        if (v >= 1000) return (v / 1000).toFixed(2) + "s";
        return String(Math.round(v)) + "ms";
      }

      function batchSetStatusBadge(text, tone) {
        const badge = document.getElementById("batch-status-badge");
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
        badge.textContent = batchScrubText(String(text || "idle")) || "idle";
      }

      function batchSetActionOut(msg) {
        const out = document.getElementById("batch-action-out");
        if (!out) return;
        const clean = batchScrubText(msg);
        if (!clean) {
          out.textContent = "";
          out.style.display = "none";
          return;
        }
        out.textContent = clean;
        out.style.display = "block";
      }

      function abortControllerSafe(ctrl) {
        if (ctrl) {
          try {
            ctrl.abort();
          } catch {}
        }
      }

      function cancelReaderSafe(reader) {
        if (reader && typeof reader.cancel === "function") {
          try {
            const p = reader.cancel();
            if (p && typeof p.catch === "function") {
              p.catch(() => {});
            }
          } catch {}
        }
      }

      function syncControlButtons() {
        const busy = isPlanning || isRunning;
        const editable = batchCanMutate();
        const planBtn = document.getElementById("batch-plan-btn");
        const runBtn = document.getElementById("batch-run-btn");
        const cancelBtn = document.getElementById("batch-cancel-btn");

        if (planBtn) {
          planBtn.disabled = busy;
          planBtn.textContent = isPlanning ? "Planning..." : "Plan Batch";
        }
        if (runBtn) {
          runBtn.disabled = !editable || busy;
          runBtn.textContent = isRunning ? "Running..." : "Run Batch";
        }
        if (cancelBtn) {
          cancelBtn.disabled = !isRunning;
          cancelBtn.textContent = "Cancel Batch";
        }
      }

      function syncAdminState() {
        const editable = batchCanMutate();
        const note = document.getElementById("batch-admin-note");
        if (note) {
          if (!editable) {
            const mode = typeof poolAdminMode === "string" ? poolAdminMode : "cli_only";
            note.textContent =
              mode === "cli_only"
                ? "Plan Batch works under standard auth. Run Batch is read-only (cli_only): start gateway with --admin-token-file or run 'headrace batch run' in CLI."
                : "Plan Batch works under standard auth. Unlock X-Headrace-Admin-Token in Reservoir Pool controls above to enable Run Batch.";
            note.style.display = "block";
          } else {
            note.textContent = "";
            note.style.display = "none";
          }
        }
        const badge = document.getElementById("batch-status-badge");
        if (badge && badge.textContent === "locked" && !isPlanning && !isRunning) {
          batchSetStatusBadge("idle", "muted-badge");
        }
        syncControlButtons();
      }

      function batchValidateItemId(rawId) {
        if (typeof rawId !== "string") return "";
        if (rawId !== rawId.trim() || !rawId) return "";
        if (batchIsUnsafeKey(rawId)) return "";
        if (rawId === "." || rawId === ".." || rawId.indexOf("..") !== -1) return "";
        if (!SAFE_ITEM_ID_RE.test(rawId)) return "";
        return rawId;
      }

      function parseBatchItems(rawText, rawItemsOverride) {
        let rawEntries = null;

        if (Array.isArray(rawItemsOverride)) {
          if (batchHasUnsafeKeyDeep(rawItemsOverride)) {
            return { ok: false, error: "Forbidden prototype key in batch JSON object." };
          }
          rawEntries = rawItemsOverride;
        } else {
          if (typeof rawText !== "string") {
            return { ok: false, error: "Batch prompts input must be a string." };
          }
          if (rawText.length > MAX_BATCH_INPUT_CHARS) {
            return {
              ok: false,
              error: "Batch prompts input exceeds the 512 KiB size limit.",
            };
          }
          const stripped = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
          const trimmed = stripped.trim();
          if (!trimmed) {
            return {
              ok: false,
              error: "Enter at least one prompt (one per line, JSON array, or JSONL objects).",
            };
          }

          if (trimmed.charAt(0) === "[" || trimmed.charAt(0) === "{") {
            let parsedWhole = null;
            let wholeOk = false;
            try {
              parsedWhole = JSON.parse(trimmed);
              wholeOk = true;
            } catch {
              if (trimmed.charAt(0) === "[") {
                return { ok: false, error: "Invalid JSON array in batch prompts input." };
              }
            }

            if (wholeOk) {
              if (batchHasUnsafeKeyDeep(parsedWhole)) {
                return { ok: false, error: "Forbidden prototype key in batch JSON object." };
              }
              if (Array.isArray(parsedWhole)) {
                rawEntries = parsedWhole;
              } else if (parsedWhole && typeof parsedWhole === "object") {
                const topKeys = Object.getOwnPropertyNames(parsedWhole);
                const hasItems = Object.prototype.hasOwnProperty.call(parsedWhole, "items");
                let hasDocOptionKey = false;
                for (let k = 0; k < topKeys.length; k += 1) {
                  if (DOC_OPTION_KEYS.has(topKeys[k])) {
                    hasDocOptionKey = true;
                    break;
                  }
                }
                if (hasItems) {
                  for (let k = 0; k < topKeys.length; k += 1) {
                    if (topKeys[k] !== "items") {
                      return {
                        ok: false,
                        error: DOC_OPTIONS_UNSUPPORTED_ERR,
                      };
                    }
                  }
                  if (!Array.isArray(parsedWhole.items)) {
                    return { ok: false, error: "Batch JSON 'items' field must be an array." };
                  }
                  rawEntries = parsedWhole.items;
                } else if (hasDocOptionKey) {
                  return {
                    ok: false,
                    error: DOC_OPTIONS_UNSUPPORTED_ERR,
                  };
                } else {
                  rawEntries = [parsedWhole];
                }
              } else {
                return {
                  ok: false,
                  error: "Batch JSON input must be an array of items, an object, or JSONL lines.",
                };
              }
            }
          }

          if (!rawEntries) {
            rawEntries = [];
            const lines = stripped.split(/\\r?\\n/);
            for (let i = 0; i < lines.length; i += 1) {
              const line = (lines[i] || "").trim();
              if (!line) continue;
              if (rawEntries.length >= MAX_BATCH_ITEMS) {
                return {
                  ok: false,
                  error: "Batch input exceeds maximum of " + String(MAX_BATCH_ITEMS) + " items.",
                };
              }
              if (line.charAt(0) === "{") {
                let parsedLine;
                try {
                  parsedLine = JSON.parse(line);
                } catch {
                  return {
                    ok: false,
                    error: "Malformed JSON object on line " + String(i + 1) + ".",
                  };
                }
                if (batchHasUnsafeKeyDeep(parsedLine)) {
                  return { ok: false, error: "Forbidden prototype key in batch JSON object." };
                }
                if (parsedLine && typeof parsedLine === "object" && !Array.isArray(parsedLine)) {
                  const lineKeys = Object.getOwnPropertyNames(parsedLine);
                  for (let k = 0; k < lineKeys.length; k += 1) {
                    if (lineKeys[k] === "items" || DOC_OPTION_KEYS.has(lineKeys[k])) {
                      return {
                        ok: false,
                        error: DOC_OPTIONS_UNSUPPORTED_ERR,
                      };
                    }
                  }
                }
                rawEntries.push(parsedLine);
              } else if (line.charAt(0) === "[") {
                return {
                  ok: false,
                  error:
                    "Line " + String(i + 1) + ": JSONL line must be a JSON object or plain prompt.",
                };
              } else if (line.charAt(0) === '"') {
                let parsedStr = null;
                try {
                  const candidate = JSON.parse(line);
                  if (typeof candidate === "string") parsedStr = candidate;
                } catch {
                  parsedStr = null;
                }
                rawEntries.push(parsedStr !== null ? parsedStr : line);
              } else {
                rawEntries.push(line);
              }
            }
          }
        }

        if (!rawEntries || rawEntries.length === 0) {
          return {
            ok: false,
            error: "Enter at least one prompt before planning or running a batch.",
          };
        }
        if (rawEntries.length > MAX_BATCH_ITEMS) {
          return {
            ok: false,
            error:
              "Batch input exceeds maximum of " +
              String(MAX_BATCH_ITEMS) +
              " items (got " +
              String(rawEntries.length) +
              ").",
          };
        }

        const explicitIds = new Set();
        const normalized = [];

        for (let i = 0; i < rawEntries.length; i += 1) {
          const entry = rawEntries[i];
          const itemNum = i + 1;
          if (typeof entry === "string") {
            const p = entry.trim();
            if (!p) {
              return { ok: false, error: "Item " + String(itemNum) + " has an empty prompt." };
            }
            if (p.length > MAX_BATCH_PROMPT_CHARS) {
              return {
                ok: false,
                error:
                  "Item " +
                  String(itemNum) +
                  " prompt exceeds " +
                  String(MAX_BATCH_PROMPT_CHARS) +
                  " characters.",
              };
            }
            normalized.push({ explicitId: "", payload: { prompt: p } });
            continue;
          }

          if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            return {
              ok: false,
              error: "Item " + String(itemNum) + " must be a string prompt or plain JSON object.",
            };
          }

          const keys = Object.getOwnPropertyNames(entry);
          for (let k = 0; k < keys.length; k += 1) {
            const key = keys[k];
            if (batchIsUnsafeKey(key)) {
              return {
                ok: false,
                error: "Forbidden prototype key in item " + String(itemNum) + ".",
              };
            }
            if (!ALLOWED_ITEM_KEYS.has(key)) {
              return {
                ok: false,
                error: "Unsupported field in item " + String(itemNum) + ".",
              };
            }
          }

          let explicitId = "";
          if (entry.id !== undefined) {
            explicitId = batchValidateItemId(entry.id);
            if (!explicitId) {
              return {
                ok: false,
                error:
                  "Item " +
                  String(itemNum) +
                  " has an invalid id (use safe slugs without prototype keys or paths).",
              };
            }
            if (explicitIds.has(explicitId)) {
              return {
                ok: false,
                error: "Duplicate batch item id at item " + String(itemNum) + ".",
              };
            }
            explicitIds.add(explicitId);
          }

          if (typeof entry.prompt !== "string" || !entry.prompt.trim()) {
            return {
              ok: false,
              error: "Item " + String(itemNum) + " requires a non-empty string 'prompt'.",
            };
          }
          if (entry.prompt.length > MAX_BATCH_PROMPT_CHARS) {
            return {
              ok: false,
              error:
                "Item " +
                String(itemNum) +
                " prompt exceeds " +
                String(MAX_BATCH_PROMPT_CHARS) +
                " characters.",
            };
          }

          const itemObj = { prompt: entry.prompt.trim() };
          if (entry.systemPrompt !== undefined) {
            if (
              typeof entry.systemPrompt !== "string" ||
              !entry.systemPrompt.trim() ||
              entry.systemPrompt.length > MAX_BATCH_SYSTEM_PROMPT_CHARS
            ) {
              return {
                ok: false,
                error: "Item " + String(itemNum) + " has an invalid 'systemPrompt'.",
              };
            }
            itemObj.systemPrompt = entry.systemPrompt.trim();
          }
          if (entry.taskClass !== undefined) {
            if (typeof entry.taskClass !== "string" || !VALID_TASK_CLASSES.has(entry.taskClass)) {
              return {
                ok: false,
                error: "Item " + String(itemNum) + " has an invalid 'taskClass'.",
              };
            }
            itemObj.taskClass = entry.taskClass;
          }
          if (entry.preset !== undefined) {
            if (typeof entry.preset !== "string" || !VALID_PRESETS.has(entry.preset)) {
              return {
                ok: false,
                error: "Item " + String(itemNum) + " has an invalid 'preset'.",
              };
            }
            itemObj.preset = entry.preset;
          }
          if (entry.weight !== undefined) {
            if (typeof entry.weight !== "string" || !VALID_WEIGHTS.has(entry.weight)) {
              return {
                ok: false,
                error: "Item " + String(itemNum) + " has an invalid 'weight'.",
              };
            }
            itemObj.weight = entry.weight;
          }
          if (entry.profile !== undefined) {
            if (
              typeof entry.profile !== "string" ||
              !entry.profile.trim() ||
              batchIsUnsafeKey(entry.profile.trim())
            ) {
              return {
                ok: false,
                error: "Item " + String(itemNum) + " has an invalid 'profile'.",
              };
            }
            itemObj.profile = entry.profile.trim();
          }
          if (entry.model !== undefined) {
            if (
              typeof entry.model !== "string" ||
              !entry.model.trim() ||
              batchIsUnsafeKey(entry.model.trim())
            ) {
              return {
                ok: false,
                error: "Item " + String(itemNum) + " has an invalid 'model'.",
              };
            }
            itemObj.model = entry.model.trim();
          }
          if (entry.trustTier !== undefined) {
            if (typeof entry.trustTier !== "string" || !VALID_TRUST_TIERS.has(entry.trustTier)) {
              return {
                ok: false,
                error: "Item " + String(itemNum) + " has an invalid 'trustTier'.",
              };
            }
            itemObj.trustTier = entry.trustTier;
          }
          if (entry.requireZeroDataRetention !== undefined) {
            if (typeof entry.requireZeroDataRetention !== "boolean") {
              return {
                ok: false,
                error: "Item " + String(itemNum) + " field 'requireZeroDataRetention' must be boolean.",
              };
            }
            itemObj.requireZeroDataRetention = entry.requireZeroDataRetention;
          }
          if (entry.maxTokens !== undefined) {
            if (
              typeof entry.maxTokens !== "number" ||
              !Number.isInteger(entry.maxTokens) ||
              entry.maxTokens < 1 ||
              entry.maxTokens > 128000
            ) {
              return {
                ok: false,
                error: "Item " + String(itemNum) + " field 'maxTokens' must be an integer 1..128000.",
              };
            }
            itemObj.maxTokens = entry.maxTokens;
          }

          normalized.push({ explicitId, payload: itemObj });
        }

        const usedIds = new Set(explicitIds);
        let autoSeq = 1;
        const items = [];
        for (let i = 0; i < normalized.length; i += 1) {
          let finalId = normalized[i].explicitId;
          if (!finalId) {
            while (true) {
              const candidate = "item-" + batchPad3(autoSeq);
              autoSeq += 1;
              if (!usedIds.has(candidate)) {
                finalId = candidate;
                usedIds.add(candidate);
                break;
              }
            }
          }
          items.push(Object.assign({ id: finalId }, normalized[i].payload));
        }

        return { ok: true, items };
      }

      function readBatchFormPayload(opts, forRun) {
        const promptsEl = document.getElementById("batch-prompts-input");
        const tcEl = document.getElementById("batch-task-class");
        const presetEl = document.getElementById("batch-preset");
        const weightEl = document.getElementById("batch-weight");
        const trafficEl = document.getElementById("batch-traffic-class");
        const concEl = document.getElementById("batch-concurrency");
        const timeoutEl = document.getElementById("batch-timeout-sec");
        const failFastEl = document.getElementById("batch-fail-fast");
        const dryRunEl = document.getElementById("batch-dry-run");

        const rawPrompts =
          opts && typeof opts.promptsText === "string"
            ? opts.promptsText
            : promptsEl && typeof promptsEl.value === "string"
              ? promptsEl.value
              : "";
        const parsed = parseBatchItems(rawPrompts, opts && Array.isArray(opts.items) ? opts.items : null);
        if (!parsed.ok) return parsed;

        const rawTaskClass =
          opts && typeof opts.taskClass === "string"
            ? opts.taskClass.trim()
            : tcEl && typeof tcEl.value === "string"
              ? tcEl.value.trim()
              : "";
        const taskClass = VALID_TASK_CLASSES.has(rawTaskClass)
          ? rawTaskClass
          : "backend_implementation";

        const rawPreset =
          opts && typeof opts.preset === "string"
            ? opts.preset.trim()
            : presetEl && typeof presetEl.value === "string"
              ? presetEl.value.trim()
              : "";
        const preset = VALID_PRESETS.has(rawPreset) ? rawPreset : "balanced";

        const rawWeight =
          opts && typeof opts.weight === "string"
            ? opts.weight.trim()
            : weightEl && typeof weightEl.value === "string"
              ? weightEl.value.trim()
              : "";
        const weight = VALID_WEIGHTS.has(rawWeight) ? rawWeight : "medium";

        const rawTraffic =
          opts && typeof opts.trafficClass === "string"
            ? opts.trafficClass.trim()
            : trafficEl && typeof trafficEl.value === "string"
              ? trafficEl.value.trim()
              : "";
        const trafficClass = VALID_TRAFFIC_CLASSES.has(rawTraffic) ? rawTraffic : "background";

        const concRawStr =
          opts && opts.maxConcurrency !== undefined
            ? String(opts.maxConcurrency)
            : concEl && concEl.value !== undefined && String(concEl.value).trim() !== ""
              ? String(concEl.value).trim()
              : "4";
        const concParsed = Number(concRawStr);
        const maxConcurrency =
          Number.isFinite(concParsed)
            ? Math.max(1, Math.min(16, Math.round(concParsed)))
            : 4;

        const timeoutRawStr =
          opts && opts.timeoutSec !== undefined
            ? String(opts.timeoutSec)
            : timeoutEl && timeoutEl.value !== undefined && String(timeoutEl.value).trim() !== ""
              ? String(timeoutEl.value).trim()
              : "120";
        const timeoutParsed = Number(timeoutRawStr);
        const timeoutSec =
          Number.isFinite(timeoutParsed)
            ? Math.max(5, Math.min(600, Math.round(timeoutParsed)))
            : 120;

        const failFast =
          opts && typeof opts.failFast === "boolean"
            ? opts.failFast
            : Boolean(failFastEl && failFastEl.checked);

        const dryRun =
          opts && typeof opts.dryRun === "boolean"
            ? opts.dryRun
            : Boolean(dryRunEl && dryRunEl.checked);

        const payload = {
          items: parsed.items,
          defaults: {
            taskClass,
            preset,
            weight,
          },
          maxConcurrency,
          trafficClass,
          timeoutSec,
          failFast,
        };
        if (forRun) {
          payload.dryRun = dryRun;
          payload.stream = true;
        }
        return { ok: true, payload };
      }

      async function batchFetchJson(url, init, includeAdmin) {
        if (typeof fetchJsonSafe === "function") {
          return fetchJsonSafe(url, init || {}, Boolean(includeAdmin));
        }
        try {
          const opts = Object.assign({}, init || {});
          if (typeof authHeaders === "function") {
            opts.headers = authHeaders(opts.headers || {}, Boolean(includeAdmin));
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

      function planStatusBadge(status) {
        if (status === "planned") return { cls: "badge healthy", label: "PLANNED" };
        if (status === "blocked_guardrail") return { cls: "badge critical", label: "GUARDRAIL" };
        if (status === "blocked_headroom") return { cls: "badge critical", label: "HEADROOM" };
        return { cls: "badge throttled", label: "UNROUTABLE" };
      }

      function itemStatusBadge(status) {
        if (status === "completed") return { cls: "badge healthy", label: "COMPLETED" };
        if (status === "dry_run") return { cls: "badge memory", label: "DRY RUN" };
        if (status === "failed") return { cls: "badge throttled", label: "FAILED" };
        if (status === "timed_out") return { cls: "badge throttled", label: "TIMED OUT" };
        if (status === "cancelled") return { cls: "badge throttled", label: "CANCELLED" };
        if (status === "skipped_guardrail") return { cls: "badge critical", label: "GUARDRAIL" };
        if (status === "skipped_headroom") return { cls: "badge critical", label: "HEADROOM" };
        if (status === "skipped_fail_fast") return { cls: "badge muted-badge", label: "FAIL-FAST" };
        return { cls: "badge throttled", label: "UNROUTABLE" };
      }

      function summaryStatusTone(status) {
        if (status === "completed") return "healthy";
        if (status === "dry_run") return "memory";
        if (status === "partial" || status === "blocked_headroom" || status === "blocked_guardrail") {
          return "critical";
        }
        return "throttled";
      }

      function renderBatchPlan(plan) {
        const wrap = document.getElementById("batch-plan-wrap");
        if (!wrap || typeof wrap.replaceChildren !== "function") return;
        wrap.replaceChildren();
        if (!plan || typeof plan !== "object") return;

        wrap.append(batchEl("div", "batch-section-title", "Batch Plan Preview (Zero Mutations)"));

        const total = Math.max(0, Math.floor(Number(plan.totalItems || 0)));
        const plannedCount = Math.max(0, Math.floor(Number(plan.plannedCount || 0)));
        const unroutable = Math.max(0, Math.floor(Number(plan.unroutableCount || 0)));
        const blockedGuard = Math.max(0, Math.floor(Number(plan.blockedGuardrailCount || 0)));
        const blockedHead = Math.max(0, Math.floor(Number(plan.blockedHeadroomCount || 0)));
        const reqConc = Math.max(1, Math.floor(Number(plan.requestedConcurrency || 1)));
        const effConc = Math.max(0, Math.floor(Number(plan.effectiveConcurrency || 0)));
        const traffic = batchScrubText(String(plan.trafficClass || "background")) || "background";

        const kpis = batchEl("div", "batch-kpis");
        const kpiSpecs = [
          [
            "Planned Items",
            String(plannedCount) + " / " + String(total),
            plannedCount === total && total > 0 ? "good" : plannedCount > 0 ? "warn" : "bad",
            unroutable + blockedGuard + blockedHead > 0
              ? String(unroutable) +
                " unroutable · " +
                String(blockedGuard) +
                " guardrail · " +
                String(blockedHead) +
                " headroom"
              : "all items routable",
          ],
          [
            "Effective Concurrency",
            String(effConc) + " / " + String(reqConc),
            plan.headroomBlocked ? "bad" : plan.headroomThrottled ? "warn" : "good",
            plan.headroomBlocked
              ? "headroom blocked · " + traffic
              : plan.headroomThrottled
                ? "headroom throttled · " + traffic
                : "traffic: " + traffic,
          ],
          [
            "Est. Direct Cost",
            batchFmtUsd(plan.totalEstimatedUsd),
            "",
            "estimated batch spend",
          ],
          [
            "Est. Avoided PAYG",
            batchFmtUsd(plan.totalEstimatedAvoidedPaygUsd),
            Number(plan.totalEstimatedAvoidedPaygUsd || 0) > 0 ? "good" : "",
            "subscription / local savings",
          ],
        ];
        for (let i = 0; i < kpiSpecs.length; i += 1) {
          const box = batchEl("div", "batch-kpi");
          box.append(
            batchEl("div", "batch-kpi-label", kpiSpecs[i][0]),
            batchEl(
              "div",
              kpiSpecs[i][2] ? "batch-kpi-val " + kpiSpecs[i][2] : "batch-kpi-val",
              kpiSpecs[i][1],
            ),
            batchEl("div", "batch-kpi-sub", kpiSpecs[i][3]),
          );
          kpis.append(box);
        }
        wrap.append(kpis);

        const notices = [];
        if (plan.guardrailSummary) {
          const cleanGuard = batchScrubText(String(plan.guardrailSummary));
          if (cleanGuard) notices.push("Guardrail: " + cleanGuard);
        }
        const headroomReasons = Array.isArray(plan.headroomReasons) ? plan.headroomReasons : [];
        for (let i = 0; i < headroomReasons.length; i += 1) {
          const cleanReason = batchScrubText(String(headroomReasons[i] || ""));
          if (cleanReason) notices.push("Headroom: " + cleanReason);
        }
        const advisories = Array.isArray(plan.advisories) ? plan.advisories : [];
        for (let i = 0; i < advisories.length; i += 1) {
          const cleanAdv = batchScrubText(String(advisories[i] || ""));
          if (cleanAdv) notices.push(cleanAdv);
        }
        if (notices.length > 0) {
          const advBox = batchEl("div", "batch-advisories");
          for (let i = 0; i < notices.length; i += 1) {
            advBox.append(batchEl("div", "", notices[i]));
          }
          wrap.append(advBox);
        }

        const groups = Array.isArray(plan.planGroups) ? plan.planGroups : [];
        if (groups.length > 0) {
          const groupRow = batchEl("div", "batch-pill-row");
          for (let i = 0; i < groups.length; i += 1) {
            const g = groups[i];
            if (!g || typeof g !== "object") continue;
            const gName = batchScrubText(String(g.planGroup || ""));
            if (!gName || batchIsUnsafeKey(gName)) continue;
            groupRow.append(
              batchEl(
                "span",
                "badge family",
                gName +
                  " · cap " +
                  String(Math.max(1, Math.floor(Number(g.concurrencyCap || 1)))) +
                  " · " +
                  String(Math.max(0, Math.floor(Number(g.plannedItems || 0)))) +
                  " planned",
              ),
            );
          }
          if (groupRow.children && groupRow.children.length > 0) {
            wrap.append(groupRow);
          }
        }

        const rawItems = Array.isArray(plan.planItems) ? plan.planItems : [];
        if (rawItems.length === 0) return;

        const scroll = batchEl("div", "table-scroll");
        const table = batchEl("table", "batch-table");
        const thead = document.createElement("thead");
        const headRow = document.createElement("tr");
        const cols = [
          ["Item", ""],
          ["Status", ""],
          ["Task / Weight", ""],
          ["Planned Route", ""],
          ["Score", "num"],
          ["Est. Cost / Saved", "num"],
          ["Notes", ""],
        ];
        for (let i = 0; i < cols.length; i += 1) {
          headRow.append(batchEl("th", cols[i][1], cols[i][0]));
        }
        thead.append(headRow);
        table.append(thead);

        const tbody = document.createElement("tbody");
        for (let i = 0; i < rawItems.length; i += 1) {
          const item = rawItems[i];
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const rawId = typeof item.id === "string" ? item.id.trim() : "";
          if (!rawId || batchIsUnsafeKey(rawId)) continue;
          const itemId = batchScrubText(rawId) || "item-" + batchPad3(i + 1);

          const tr = document.createElement("tr");

          const tdItem = document.createElement("td");
          tdItem.append(batchEl("div", "batch-main", itemId));
          tdItem.append(batchEl("div", "batch-sub", "#" + String(Number(item.index || i) + 1)));
          tr.append(tdItem);

          const tdStatus = document.createElement("td");
          const badge = planStatusBadge(item.status);
          tdStatus.append(batchEl("span", badge.cls, badge.label));
          tr.append(tdStatus);

          const tdTask = document.createElement("td");
          tdTask.append(
            batchEl("div", "", batchScrubText(String(item.taskClass || "backend_implementation"))),
          );
          tdTask.append(
            batchEl(
              "div",
              "batch-sub",
              batchScrubText(String(item.preset || "balanced")) +
                " · " +
                batchScrubText(String(item.weight || "medium")),
            ),
          );
          tr.append(tdTask);

          const tdRoute = document.createElement("td");
          if (item.modelId || item.accountId) {
            const label = batchScrubText(String(item.accountLabel || item.accountId || ""));
            const poolTag =
              typeof item.poolId === "string" &&
              item.poolId.trim() &&
              !batchIsUnsafeKey(item.poolId.trim())
                ? " [" + batchScrubText(item.poolId.trim()) + "]"
                : "";
            tdRoute.append(batchEl("div", "batch-main", batchScrubText(String(item.modelId || "n/a"))));
            const subParts = [];
            if (label) subParts.push(label + poolTag);
            if (item.provider) subParts.push(batchScrubText(String(item.provider)));
            if (item.billingKind) subParts.push(batchScrubText(String(item.billingKind)));
            if (subParts.length > 0) {
              tdRoute.append(batchEl("div", "batch-sub", subParts.join(" · ")));
            }
          } else {
            tdRoute.append(batchEl("span", "batch-sub", "—"));
          }
          tr.append(tdRoute);

          const tdScore = document.createElement("td");
          tdScore.className = "num";
          tdScore.textContent =
            typeof item.score === "number" && Number.isFinite(item.score)
              ? item.score.toFixed(3)
              : "—";
          tr.append(tdScore);

          const tdCost = document.createElement("td");
          tdCost.className = "num";
          tdCost.append(batchEl("div", "", batchFmtUsd(item.estimatedUsd)));
          tdCost.append(batchEl("div", "batch-sub", "saved " + batchFmtUsd(item.estimatedAvoidedPaygUsd)));
          tr.append(tdCost);

          const tdNotes = document.createElement("td");
          tdNotes.className = "batch-out-cell";
          tdNotes.textContent = item.reason ? batchScrubText(String(item.reason)) || "—" : "—";
          tr.append(tdNotes);

          tbody.append(tr);
        }

        table.append(tbody);
        scroll.append(table);
        wrap.append(scroll);
      }

      function renderBatchProgressAndResults() {
        const progWrap = document.getElementById("batch-progress-wrap");
        const resWrap = document.getElementById("batch-results-wrap");

        if (progWrap && typeof progWrap.replaceChildren === "function") {
          progWrap.replaceChildren();
        }
        if (resWrap && typeof resWrap.replaceChildren === "function") {
          resWrap.replaceChildren();
        }

        const hasData =
          latestRunStart !== null || latestRunSummary !== null || latestRunItems.length > 0;
        if (!hasData) {
          if (progWrap) progWrap.style.display = "none";
          return;
        }

        const totalItems = Math.max(
          latestRunItems.length,
          latestRunSummary ? Math.floor(Number(latestRunSummary.totalItems || 0)) : 0,
          latestRunStart ? Math.floor(Number(latestRunStart.totalItems || 0)) : 0,
        );
        const doneCount = latestRunItems.length;
        const pct =
          totalItems > 0 ? Math.min(100, Math.round((doneCount / totalItems) * 100)) : 0;

        let okCount = 0;
        let dryCount = 0;
        let failCount = 0;
        let skippedCount = 0;
        let estUsdSum = 0;
        let savedUsdSum = 0;
        let tokensSum = 0;

        for (let i = 0; i < latestRunItems.length; i += 1) {
          const it = latestRunItems[i];
          if (!it) continue;
          if (it.status === "completed") okCount += 1;
          else if (it.status === "dry_run") dryCount += 1;
          else if (it.status === "failed" || it.status === "timed_out" || it.status === "cancelled") {
            failCount += 1;
          } else {
            skippedCount += 1;
          }
          estUsdSum += Number(it.estimatedUsd || 0);
          savedUsdSum += Number(it.estimatedAvoidedPaygUsd || 0);
          if (it.usage && typeof it.usage === "object") {
            tokensSum += Math.max(0, Math.floor(Number(it.usage.totalTokens || 0)));
          }
        }

        const finalEstUsd =
          latestRunSummary && typeof latestRunSummary.totalEstimatedUsd === "number"
            ? latestRunSummary.totalEstimatedUsd
            : estUsdSum;
        const finalSavedUsd =
          latestRunSummary && typeof latestRunSummary.totalEstimatedAvoidedPaygUsd === "number"
            ? latestRunSummary.totalEstimatedAvoidedPaygUsd
            : savedUsdSum;
        const finalTokens =
          latestRunSummary && typeof latestRunSummary.totalTokens === "number"
            ? latestRunSummary.totalTokens
            : tokensSum;

        const batchId = batchScrubText(
          String(
            (latestRunSummary && latestRunSummary.batchId) ||
              (latestRunStart && latestRunStart.batchId) ||
              "batch-run",
          ),
        );
        const isDry = Boolean(
          (latestRunSummary && latestRunSummary.dryRun) ||
            (latestRunStart && latestRunStart.dryRun),
        );
        const effConc = Math.max(
          0,
          Math.floor(
            Number(
              (latestRunSummary && latestRunSummary.effectiveConcurrency) ??
                (latestRunStart && latestRunStart.effectiveConcurrency) ??
                0,
            ),
          ),
        );
        const reqConc = Math.max(
          1,
          Math.floor(
            Number(
              (latestRunSummary && latestRunSummary.requestedConcurrency) ??
                (latestRunStart && latestRunStart.requestedConcurrency) ??
                1,
            ),
          ),
        );
        const traffic = batchScrubText(
          String(
            (latestRunSummary && latestRunSummary.trafficClass) ||
              (latestRunStart && latestRunStart.trafficClass) ||
              "background",
          ),
        );

        if (progWrap) {
          progWrap.style.display = "grid";

          const head = batchEl("div", "batch-progress-head");
          const left = batchEl("div", "batch-pill-row");
          left.append(batchEl("strong", "", batchId || "batch-run"));
          left.append(
            batchEl(
              "span",
              isDry ? "badge memory" : "badge family",
              isDry ? "DRY RUN" : "LIVE",
            ),
          );
          if (latestRunSummary && latestRunSummary.status) {
            const st = String(latestRunSummary.status);
            left.append(batchEl("span", "badge " + summaryStatusTone(st), st.toUpperCase()));
          } else if (isRunning) {
            left.append(batchEl("span", "badge critical", "STREAMING"));
          } else if (latestRunEndState === "cancelled") {
            left.append(batchEl("span", "badge throttled", "CANCELLED"));
          } else if (latestRunEndState === "error") {
            left.append(batchEl("span", "badge throttled", "ERROR"));
          } else {
            left.append(batchEl("span", "badge critical", "INCOMPLETE"));
          }
          head.append(left);
          head.append(
            batchEl(
              "span",
              "acc-sub",
              String(doneCount) + " / " + String(totalItems) + " items (" + String(pct) + "%)",
            ),
          );
          progWrap.append(head);

          const track = batchEl("div", "bar-track");
          let fillTone = "healthy";
          if (latestRunSummary && latestRunSummary.status) {
            const st = latestRunSummary.status;
            if (st === "failed" || st === "cancelled") fillTone = "exhausted";
            else if (st === "partial" || st === "blocked_headroom" || st === "blocked_guardrail") {
              fillTone = "critical";
            }
          } else if (latestRunEndState === "cancelled" || latestRunEndState === "error") {
            fillTone = "exhausted";
          } else if (!isRunning || failCount > 0) {
            fillTone = "critical";
          }
          const fill = batchEl("div", "bar-fill " + fillTone);
          fill.style.width = String(pct) + "%";
          track.append(fill);
          progWrap.append(track);

          const kpis = batchEl("div", "batch-kpis");
          const kpiCards = [
            [
              "Completed",
              String(okCount + dryCount) + " / " + String(totalItems),
              failCount > 0 ? "warn" : okCount + dryCount > 0 ? "good" : "",
              String(okCount) +
                " ok · " +
                String(dryCount) +
                " dry · " +
                String(failCount) +
                " failed · " +
                String(skippedCount) +
                " skipped",
            ],
            [
              "Concurrency",
              String(effConc) + " / " + String(reqConc),
              "",
              "traffic: " + (traffic || "background"),
            ],
            [
              "Tokens & Duration",
              batchFmtTokens(finalTokens),
              "",
              latestRunSummary
                ? "elapsed " + batchFmtDurationMs(latestRunSummary.durationMs)
                : isRunning
                  ? "streaming..."
                  : latestRunEndState === "cancelled"
                    ? "cancelled"
                    : latestRunEndState === "error"
                      ? "stream error"
                      : "incomplete (no summary)",
            ],
            [
              "Cost / Avoided PAYG",
              batchFmtUsd(finalEstUsd),
              finalSavedUsd > 0 ? "good" : "",
              "saved " + batchFmtUsd(finalSavedUsd),
            ],
          ];
          for (let i = 0; i < kpiCards.length; i += 1) {
            const box = batchEl("div", "batch-kpi");
            box.append(
              batchEl("div", "batch-kpi-label", kpiCards[i][0]),
              batchEl(
                "div",
                kpiCards[i][2] ? "batch-kpi-val " + kpiCards[i][2] : "batch-kpi-val",
                kpiCards[i][1],
              ),
              batchEl("div", "batch-kpi-sub", kpiCards[i][3]),
            );
            kpis.append(box);
          }
          progWrap.append(kpis);
        }

        if (!resWrap) return;
        resWrap.append(batchEl("div", "batch-section-title", "Batch Execution Results"));

        if (
          latestRunSummary &&
          Array.isArray(latestRunSummary.advisories) &&
          latestRunSummary.advisories.length > 0
        ) {
          const advBox = batchEl("div", "batch-advisories");
          for (let i = 0; i < latestRunSummary.advisories.length; i += 1) {
            const cleanAdv = batchScrubText(String(latestRunSummary.advisories[i] || ""));
            if (cleanAdv) advBox.append(batchEl("div", "", cleanAdv));
          }
          if (advBox.children && advBox.children.length > 0) {
            resWrap.append(advBox);
          }
        }

        if (latestRunItems.length === 0) {
          resWrap.append(
            batchEl(
              "div",
              "acc-sub",
              isRunning ? "Waiting for first item result from NDJSON stream..." : "No item results recorded.",
            ),
          );
          return;
        }

        const sortedItems = latestRunItems
          .slice()
          .sort((a, b) => Number(a.index || 0) - Number(b.index || 0));

        const scroll = batchEl("div", "table-scroll");
        const table = batchEl("table", "batch-table");
        const thead = document.createElement("thead");
        const headRow = document.createElement("tr");
        const cols = [
          ["Item", ""],
          ["Status", ""],
          ["Route", ""],
          ["Latency / Tokens", "num"],
          ["Cost / Saved", "num"],
          ["Output / Error", ""],
        ];
        for (let i = 0; i < cols.length; i += 1) {
          headRow.append(batchEl("th", cols[i][1], cols[i][0]));
        }
        thead.append(headRow);
        table.append(thead);

        const tbody = document.createElement("tbody");
        for (let i = 0; i < sortedItems.length; i += 1) {
          const item = sortedItems[i];
          if (!item || typeof item !== "object") continue;
          const rawId = typeof item.id === "string" ? item.id.trim() : "";
          if (!rawId || batchIsUnsafeKey(rawId)) continue;
          const itemId = batchScrubText(rawId) || "item-" + batchPad3(i + 1);

          const tr = document.createElement("tr");

          const tdItem = document.createElement("td");
          tdItem.append(batchEl("div", "batch-main", itemId));
          tdItem.append(
            batchEl(
              "div",
              "batch-sub",
              batchScrubText(String(item.taskClass || "")) +
                (item.weight ? " · " + batchScrubText(String(item.weight)) : ""),
            ),
          );
          tr.append(tdItem);

          const tdStatus = document.createElement("td");
          const spec = itemStatusBadge(item.status);
          tdStatus.append(batchEl("span", spec.cls, spec.label));
          tr.append(tdStatus);

          const tdRoute = document.createElement("td");
          if (item.modelId || item.accountId) {
            const label = batchScrubText(String(item.accountLabel || item.accountId || ""));
            const poolTag =
              typeof item.poolId === "string" &&
              item.poolId.trim() &&
              !batchIsUnsafeKey(item.poolId.trim())
                ? " [" + batchScrubText(item.poolId.trim()) + "]"
                : "";
            tdRoute.append(batchEl("div", "batch-main", batchScrubText(String(item.modelId || "n/a"))));
            const subParts = [];
            if (label) subParts.push(label + poolTag);
            if (item.provider) subParts.push(batchScrubText(String(item.provider)));
            if (subParts.length > 0) {
              tdRoute.append(batchEl("div", "batch-sub", subParts.join(" · ")));
            }
          } else {
            tdRoute.append(batchEl("span", "batch-sub", "—"));
          }
          tr.append(tdRoute);

          const tdPerf = document.createElement("td");
          tdPerf.className = "num";
          const totalTok =
            item.usage && typeof item.usage === "object"
              ? Math.max(0, Math.floor(Number(item.usage.totalTokens || 0)))
              : 0;
          tdPerf.append(batchEl("div", "", batchFmtDurationMs(item.latencyMs)));
          tdPerf.append(batchEl("div", "batch-sub", batchFmtTokens(totalTok) + " tok"));
          tr.append(tdPerf);

          const tdCost = document.createElement("td");
          tdCost.className = "num";
          tdCost.append(batchEl("div", "", batchFmtUsd(item.estimatedUsd)));
          tdCost.append(batchEl("div", "batch-sub", "saved " + batchFmtUsd(item.estimatedAvoidedPaygUsd)));
          tr.append(tdCost);

          const tdOut = document.createElement("td");
          tdOut.className = "batch-out-cell";
          if (typeof item.error === "string" && item.error.trim()) {
            tdOut.textContent = batchScrubText(item.error) || "Error";
          } else if (typeof item.output === "string" && item.output.trim()) {
            const preview = batchScrubOutput(item.output);
            tdOut.textContent =
              preview + (item.outputTruncated === true ? " (truncated)" : "");
          } else if (item.status === "dry_run") {
            tdOut.textContent = "Dry-run planned (zero upstream calls)";
          } else {
            tdOut.textContent = "—";
          }
          tr.append(tdOut);

          tbody.append(tr);
        }

        table.append(tbody);
        scroll.append(table);
        resWrap.append(scroll);
      }

      function ingestBatchStreamObject(obj) {
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
        if (batchHasUnsafeOwnKey(obj)) return false;

        if (obj.type === "start") {
          latestRunStart = obj;
          const total = Math.max(0, Math.floor(Number(obj.totalItems || 0)));
          batchSetStatusBadge(
            (obj.dryRun ? "dry-run " : "running ") + "0/" + String(total),
            obj.dryRun ? "memory" : "critical",
          );
          renderBatchProgressAndResults();
          return true;
        }

        if (obj.type === "item") {
          const rawId = typeof obj.id === "string" ? obj.id.trim() : "";
          if (!rawId || batchIsUnsafeKey(rawId)) return false;
          const key = rawId + "::" + String(Number(obj.index || 0));
          if (latestRunItemMap.has(key)) {
            const pos = latestRunItemMap.get(key);
            latestRunItems[pos] = obj;
          } else {
            latestRunItemMap.set(key, latestRunItems.length);
            latestRunItems.push(obj);
          }
          const total = Math.max(
            latestRunItems.length,
            latestRunStart ? Math.floor(Number(latestRunStart.totalItems || 0)) : 0,
          );
          const isDry = Boolean(latestRunStart && latestRunStart.dryRun);
          batchSetStatusBadge(
            (isDry ? "dry-run " : "running ") +
              String(latestRunItems.length) +
              "/" +
              String(total),
            isDry ? "memory" : "critical",
          );
          renderBatchProgressAndResults();
          return true;
        }

        if (obj.type === "summary") {
          latestRunSummary = obj;
          latestRunEndState = "";
          const st = String(obj.status || "completed");
          batchSetStatusBadge(
            st + " (" + String(Math.floor(Number(obj.totalItems || latestRunItems.length))) + ")",
            summaryStatusTone(st),
          );
          renderBatchProgressAndResults();
          return true;
        }

        // Graceful handling if server returns a single non-streaming BatchRunResponse JSON payload.
        if (
          Array.isArray(obj.results) &&
          obj.summary &&
          typeof obj.summary === "object" &&
          !Array.isArray(obj.summary)
        ) {
          if (
            obj.plan &&
            typeof obj.plan === "object" &&
            !Array.isArray(obj.plan) &&
            !batchHasUnsafeOwnKey(obj.plan)
          ) {
            latestPlan = obj.plan;
            renderBatchPlan(latestPlan);
          }
          for (let i = 0; i < obj.results.length; i += 1) {
            const item = obj.results[i];
            if (
              item &&
              typeof item === "object" &&
              !Array.isArray(item) &&
              !batchHasUnsafeOwnKey(item)
            ) {
              ingestBatchStreamObject(Object.assign({ type: "item" }, item));
            }
          }
          if (!batchHasUnsafeOwnKey(obj.summary)) {
            ingestBatchStreamObject(Object.assign({ type: "summary" }, obj.summary));
          }
          return true;
        }

        return false;
      }

      async function planBatch(opts) {
        if (isRunning) {
          batchSetActionOut("Wait for or cancel the active batch run before planning.");
          return null;
        }

        const built = readBatchFormPayload(opts, false);
        if (!built.ok) {
          batchSetActionOut(built.error);
          batchSetStatusBadge("invalid input", "critical");
          return null;
        }

        const reqPlanSeq = (planSeq += 1);
        const reqBatchSession = batchSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const isCurrentPlan = () =>
          reqPlanSeq === planSeq &&
          reqBatchSession === batchSessionSeq &&
          (typeof sessionSeq !== "number" || reqSession === sessionSeq);

        abortControllerSafe(activePlanAbort);
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activePlanAbort = controller;
        isPlanning = true;
        batchSetActionOut("");
        batchSetStatusBadge("planning...", "family");
        syncControlButtons();

        try {
          const res = await batchFetchJson(
            "/api/batch/plan",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(built.payload),
              ...(controller ? { signal: controller.signal } : {}),
            },
            false,
          );

          if (!isCurrentPlan()) return null;

          if (res.status === 401) {
            isPlanning = false;
            syncControlButtons();
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return null;
          }

          if (!res.ok || !res.data || typeof res.data !== "object") {
            const errMsg = batchScrubText(
              String(res.error || "Batch plan failed (HTTP " + String(res.status || 0) + ")."),
            );
            batchSetActionOut(errMsg || "Batch plan failed.");
            batchSetStatusBadge("plan error", "throttled");
            return null;
          }

          latestPlan = res.data;
          renderBatchPlan(latestPlan);
          const planned = Math.max(0, Math.floor(Number(latestPlan.plannedCount || 0)));
          const total = Math.max(0, Math.floor(Number(latestPlan.totalItems || 0)));
          batchSetStatusBadge(
            "planned " + String(planned) + "/" + String(total),
            latestPlan.headroomBlocked || latestPlan.guardrailBlocked
              ? "critical"
              : planned > 0
                ? "healthy"
                : "throttled",
          );
          return latestPlan;
        } finally {
          if (activePlanAbort === controller) {
            activePlanAbort = null;
          }
          if (isCurrentPlan()) {
            isPlanning = false;
            syncControlButtons();
          }
        }
      }

      async function readResponseErrorText(res, fallback) {
        try {
          if (res && typeof res.text === "function") {
            const rawErr = await res.text();
            if (rawErr) {
              try {
                const parsedErr = JSON.parse(rawErr);
                if (parsedErr && typeof parsedErr === "object") {
                  if (typeof parsedErr.error === "string") return parsedErr.error;
                  if (parsedErr.error && typeof parsedErr.error.message === "string") {
                    return parsedErr.error.message;
                  }
                }
              } catch {}
              return rawErr;
            }
          } else if (res && typeof res.json === "function") {
            const parsedErr = await res.json();
            if (parsedErr && typeof parsedErr === "object") {
              if (typeof parsedErr.error === "string") return parsedErr.error;
              if (parsedErr.error && typeof parsedErr.error.message === "string") {
                return parsedErr.error.message;
              }
            }
          }
        } catch {}
        return fallback;
      }

      async function runBatch(opts) {
        if (isRunning) {
          return null;
        }
        if (!batchCanMutate()) {
          syncAdminState();
          batchSetActionOut(
            "Admin authorization required for Run Batch. Use Plan Batch under standard auth or unlock X-Headrace-Admin-Token above.",
          );
          return null;
        }

        const built = readBatchFormPayload(opts, true);
        if (!built.ok) {
          batchSetActionOut(built.error);
          batchSetStatusBadge("invalid input", "critical");
          return null;
        }

        // Abort any pending plan request before launching a run.
        if (isPlanning || activePlanAbort) {
          planSeq += 1;
          abortControllerSafe(activePlanAbort);
          activePlanAbort = null;
          isPlanning = false;
        }

        const reqRunSeq = (runSeq += 1);
        const reqBatchSession = batchSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const isCurrentRun = () =>
          reqRunSeq === runSeq &&
          reqBatchSession === batchSessionSeq &&
          (typeof sessionSeq !== "number" || reqSession === sessionSeq);

        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeRunAbort = controller;
        activeRunReader = null;
        isRunning = true;
        latestRunStart = null;
        latestRunSummary = null;
        latestRunEndState = "";
        latestRunItems = [];
        latestRunItemMap = new Map();
        batchSetActionOut("");
        batchSetStatusBadge(built.payload.dryRun ? "dry-run..." : "starting...", "critical");
        renderBatchProgressAndResults();
        syncControlButtons();

        let lineBuf = "";
        let discardOversizeLine = false;
        let processedLines = 0;
        let droppedOversizeLines = 0;
        let streamLimitReached = false;

        const processSingleLine = (rawLine) => {
          if (!isCurrentRun()) return;
          const cleanLine = rawLine.endsWith("\\r") ? rawLine.slice(0, -1).trim() : rawLine.trim();
          if (!cleanLine) return;
          if (processedLines >= MAX_STREAM_LINES) {
            streamLimitReached = true;
            return;
          }
          processedLines += 1;
          let parsed;
          try {
            parsed = JSON.parse(cleanLine);
          } catch {
            return;
          }
          ingestBatchStreamObject(parsed);
        };

        const consumeDecodedText = (text) => {
          if (!text || !isCurrentRun() || streamLimitReached) return;
          let pos = 0;
          while (pos < text.length && !streamLimitReached && isCurrentRun()) {
            const nl = text.indexOf("\\n", pos);
            if (discardOversizeLine) {
              if (nl === -1) {
                return;
              }
              discardOversizeLine = false;
              pos = nl + 1;
              continue;
            }
            const seg = nl === -1 ? text.slice(pos) : text.slice(pos, nl);
            if (lineBuf.length + seg.length > MAX_NDJSON_LINE_CHARS) {
              lineBuf = "";
              droppedOversizeLines += 1;
              if (nl === -1) {
                discardOversizeLine = true;
                return;
              }
              pos = nl + 1;
              continue;
            }
            lineBuf += seg;
            if (nl !== -1) {
              const completed = lineBuf;
              lineBuf = "";
              processSingleLine(completed);
              pos = nl + 1;
            } else {
              return;
            }
          }
        };

        const flushLineBuffer = () => {
          if (!isCurrentRun() || discardOversizeLine || streamLimitReached) {
            lineBuf = "";
            return;
          }
          if (lineBuf.trim()) {
            const tail = lineBuf;
            lineBuf = "";
            processSingleLine(tail);
          }
        };

        try {
          const baseHeaders = {
            "content-type": "application/json",
            accept: "application/x-ndjson, application/json",
          };
          const headers =
            typeof authHeaders === "function" ? authHeaders(baseHeaders, true) : baseHeaders;
          const fetchInit = {
            method: "POST",
            headers,
            body: JSON.stringify(built.payload),
            ...(controller ? { signal: controller.signal } : {}),
          };
          const res = await fetch("/api/batch/run", fetchInit);

          if (!isCurrentRun()) return null;

          if (res.status === 401) {
            isRunning = false;
            syncControlButtons();
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return null;
          }

          if (res.status === 403) {
            const errText = await readResponseErrorText(
              res,
              "Admin authorization required (HTTP 403).",
            );
            if (!isCurrentRun()) return null;
            isRunning = false;
            batchSetActionOut(errText);
            batchSetStatusBadge("admin locked", "critical");
            syncAdminState();
            return null;
          }

          if (!res.ok) {
            const errText = await readResponseErrorText(
              res,
              "Batch run failed (HTTP " + String(res.status || 0) + ").",
            );
            if (!isCurrentRun()) return null;
            batchSetActionOut(errText);
            batchSetStatusBadge("run error", "throttled");
            return null;
          }

          if (res.body && typeof res.body.getReader === "function") {
            const reader = res.body.getReader();
            activeRunReader = reader;
            const decoder = typeof TextDecoder === "function" ? new TextDecoder() : null;
            try {
              while (isCurrentRun() && !streamLimitReached) {
                const chunkRes = await reader.read();
                if (!isCurrentRun()) break;
                if (!chunkRes || chunkRes.done) break;
                const val = chunkRes.value;
                const decoded =
                  typeof val === "string"
                    ? val
                    : decoder && val !== undefined && val !== null
                      ? decoder.decode(val, { stream: true })
                      : val !== undefined && val !== null
                        ? String(val)
                        : "";
                consumeDecodedText(decoded);
              }
              if (isCurrentRun() && !streamLimitReached) {
                if (decoder) {
                  consumeDecodedText(decoder.decode());
                }
                flushLineBuffer();
              }
            } finally {
              cancelReaderSafe(reader);
              if (activeRunReader === reader) {
                activeRunReader = null;
              }
            }
          } else if (typeof res.text === "function") {
            const fullText = await res.text().catch(() => "");
            if (!isCurrentRun()) return null;
            consumeDecodedText(fullText);
            flushLineBuffer();
          } else if (typeof res.json === "function") {
            const parsedObj = await res.json().catch(() => null);
            if (!isCurrentRun()) return null;
            ingestBatchStreamObject(parsedObj);
          }

          if (!isCurrentRun()) return null;

          const notices = [];
          if (droppedOversizeLines > 0) {
            notices.push(
              "Skipped " +
                String(droppedOversizeLines) +
                " oversize stream line(s) exceeding 128 KB.",
            );
          }
          if (streamLimitReached) {
            notices.push(
              "Stream truncated at " + String(MAX_STREAM_LINES) + " NDJSON lines.",
            );
          }
          if (notices.length > 0) {
            batchSetActionOut(notices.join(" "));
          }

          if (!latestRunSummary) {
            latestRunEndState = "incomplete";
            isRunning = false;
            batchSetStatusBadge(
              "incomplete (" + String(latestRunItems.length) + ")",
              "critical",
            );
            renderBatchProgressAndResults();
          }

          return {
            start: latestRunStart,
            items: latestRunItems.slice(),
            summary: latestRunSummary,
          };
        } catch (err) {
          if (!isCurrentRun()) return null;
          isRunning = false;
          if (err && err.name === "AbortError") {
            latestRunEndState = "cancelled";
            batchSetStatusBadge("cancelled", "throttled");
            batchSetActionOut("Batch run cancelled.");
            renderBatchProgressAndResults();
            return null;
          }
          latestRunEndState = "error";
          const msg = err && err.message ? err.message : String(err);
          batchSetActionOut("Batch run error: " + msg);
          batchSetStatusBadge("run error", "throttled");
          renderBatchProgressAndResults();
          return null;
        } finally {
          if (activeRunAbort === controller) {
            activeRunAbort = null;
          }
          if (isCurrentRun()) {
            const wasRunning = isRunning;
            isRunning = false;
            if (wasRunning) {
              renderBatchProgressAndResults();
            }
            syncControlButtons();
          }
        }
      }

      function cancelBatch() {
        if (!isRunning && !activeRunAbort && !activeRunReader) {
          return false;
        }
        runSeq += 1;
        const ctrl = activeRunAbort;
        const reader = activeRunReader;
        activeRunAbort = null;
        activeRunReader = null;
        isRunning = false;
        latestRunEndState = "cancelled";
        abortControllerSafe(ctrl);
        cancelReaderSafe(reader);
        batchSetStatusBadge("cancelled", "throttled");
        batchSetActionOut("Batch run cancelled.");
        renderBatchProgressAndResults();
        syncControlButtons();
        return true;
      }

      function clearBatchView() {
        batchSessionSeq += 1;
        planSeq += 1;
        runSeq += 1;
        abortControllerSafe(activePlanAbort);
        abortControllerSafe(activeRunAbort);
        cancelReaderSafe(activeRunReader);
        activePlanAbort = null;
        activeRunAbort = null;
        activeRunReader = null;
        isPlanning = false;
        isRunning = false;
        latestPlan = null;
        latestRunStart = null;
        latestRunSummary = null;
        latestRunEndState = "";
        latestRunItems = [];
        latestRunItemMap = new Map();

        const promptsEl = document.getElementById("batch-prompts-input");
        if (promptsEl) promptsEl.value = "";
        const tcEl = document.getElementById("batch-task-class");
        if (tcEl) tcEl.value = "backend_implementation";
        const presetEl = document.getElementById("batch-preset");
        if (presetEl) presetEl.value = "balanced";
        const weightEl = document.getElementById("batch-weight");
        if (weightEl) weightEl.value = "medium";
        const trafficEl = document.getElementById("batch-traffic-class");
        if (trafficEl) trafficEl.value = "background";
        const concEl = document.getElementById("batch-concurrency");
        if (concEl) concEl.value = "4";
        const timeoutEl = document.getElementById("batch-timeout-sec");
        if (timeoutEl) timeoutEl.value = "120";
        const failFastEl = document.getElementById("batch-fail-fast");
        if (failFastEl) failFastEl.checked = false;
        const dryRunEl = document.getElementById("batch-dry-run");
        if (dryRunEl) dryRunEl.checked = true;

        const progWrap = document.getElementById("batch-progress-wrap");
        if (progWrap && typeof progWrap.replaceChildren === "function") {
          progWrap.replaceChildren();
          progWrap.style.display = "none";
        }
        const planWrap = document.getElementById("batch-plan-wrap");
        if (planWrap && typeof planWrap.replaceChildren === "function") {
          planWrap.replaceChildren();
        }
        const resWrap = document.getElementById("batch-results-wrap");
        if (resWrap && typeof resWrap.replaceChildren === "function") {
          resWrap.replaceChildren();
        }
        const note = document.getElementById("batch-admin-note");
        if (note) {
          note.textContent = "";
          note.style.display = "none";
        }
        batchSetActionOut("");
        batchSetStatusBadge("locked", "muted-badge");
        syncControlButtons();
      }

      const planBtn = document.getElementById("batch-plan-btn");
      if (planBtn && typeof planBtn.addEventListener === "function") {
        planBtn.addEventListener("click", () => {
          void planBatch();
        });
      }
      const runBtn = document.getElementById("batch-run-btn");
      if (runBtn && typeof runBtn.addEventListener === "function") {
        runBtn.addEventListener("click", () => {
          void runBatch();
        });
      }
      const cancelBtn = document.getElementById("batch-cancel-btn");
      if (cancelBtn && typeof cancelBtn.addEventListener === "function") {
        cancelBtn.addEventListener("click", () => {
          cancelBatch();
        });
      }

      syncAdminState();

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceBatchUi = {
          planBatch,
          runBatch,
          cancelBatch,
          syncAdminState,
          clearBatchView,
        };
      }
    })();`;
}
