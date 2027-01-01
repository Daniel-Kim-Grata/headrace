import {
  ALLOWED_REPORT_COMMAND_HINTS,
  DEFAULT_REPORT_COMMAND_HINT,
  DEFAULT_REPORT_DAYS,
  MAX_REPORT_DAYS,
  MIN_REPORT_DAYS,
} from "@headrace/core";

/**
 * Safe HTML, responsive dark-mode CSS, and pure-DOM inline JS fragments for the
 * Cockpit Executive Report Studio (`#report-studio-section`).
 *
 * Security invariants:
 * - Strictly read-only under standard Cockpit Bearer auth (`GET /api/report?days=7..90&format=json|markdown`);
 *   never requires admin tokens and performs zero live mutations.
 * - Pure-DOM construction compatible with browsers and minimal `node:vm` harnesses.
 * - Deep prototype-pollution rejection on incoming JSON and linear O(N) client-side scrubbing.
 */

export function renderReportStylesCss(): string {
  return `
    #report-studio-section {
      min-width: 0;
    }
    .report-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 12px;
      min-width: 0;
    }
    .report-head-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .report-controls {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .report-window-group {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .report-label {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
    }
    #report-days-select {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 5px 9px;
      font-size: 12px;
      font-family: var(--mono);
      min-width: 0;
      max-width: 100%;
    }
    .report-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .report-meta-strip {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 6px;
      padding: 10px 12px;
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      margin-bottom: 12px;
      min-width: 0;
    }
    .report-meta-strip:empty {
      display: none;
    }
    .report-headline {
      font-size: 13px;
      font-weight: 600;
      color: var(--text);
      overflow-wrap: anywhere;
    }
    .report-meta-pills {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
      min-width: 0;
    }
    .report-kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 10px;
      margin-bottom: 14px;
      min-width: 0;
    }
    #report-kpis:empty {
      display: none;
    }
    .report-kpi {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      min-width: 0;
    }
    .report-kpi-label {
      font-size: 11px;
      color: var(--muted);
    }
    .report-kpi-val {
      font-size: 19px;
      font-weight: 700;
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .report-kpi-val.good { color: var(--green); }
    .report-kpi-val.warn { color: var(--amber); }
    .report-kpi-val.bad { color: var(--red); }
    .report-kpi-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .report-section-title {
      font-size: 11px;
      font-family: var(--mono);
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.05em;
      margin: 0 0 8px;
    }
    .report-recs-wrap,
    .report-preview-wrap {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-width: 0;
      margin-top: 12px;
    }
    .report-table-scroll {
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
      max-width: 100%;
      min-width: 0;
    }
    .report-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      font-family: var(--mono);
      min-width: 640px;
    }
    .report-table th,
    .report-table td {
      text-align: left;
      padding: 8px 8px;
      border-bottom: 1px solid rgba(38, 49, 71, 0.7);
      vertical-align: top;
    }
    .report-table th {
      color: var(--muted);
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .report-rec-title {
      font-weight: 700;
      color: var(--text);
      overflow-wrap: anywhere;
    }
    .report-rec-action {
      color: var(--text);
      font-family: var(--sans);
      font-size: 12px;
      overflow-wrap: anywhere;
    }
    .report-cmd {
      display: inline-block;
      padding: 2px 6px;
      border-radius: 6px;
      background: #0e131d;
      border: 1px solid var(--border);
      color: var(--accent);
      font-family: var(--mono);
      font-size: 11px;
      overflow-wrap: anywhere;
    }
    .report-markdown-pre {
      margin: 0;
      min-width: 0;
      max-width: 100%;
      max-height: 360px;
      overflow-y: auto;
      overflow-x: auto;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .report-markdown-pre:empty {
      display: none;
    }
    .report-status-out {
      margin-top: 10px;
      padding: 7px 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      font-family: var(--mono);
      font-size: 12px;
      overflow-wrap: anywhere;
      min-width: 0;
    }
    .report-status-out.ok {
      color: var(--green);
      border-color: rgba(52, 211, 153, 0.4);
      background: rgba(52, 211, 153, 0.08);
    }
    .report-status-out.warn {
      color: var(--amber);
      border-color: rgba(251, 191, 36, 0.45);
      background: rgba(251, 191, 36, 0.08);
    }
    .report-status-out.err {
      color: var(--red);
      border-color: rgba(248, 113, 113, 0.45);
      background: rgba(248, 113, 113, 0.08);
    }
    @media (max-width: 720px) {
      .report-head,
      .report-head-group,
      .report-controls,
      .report-window-group,
      .report-actions {
        width: 100%;
        flex-direction: column;
        align-items: stretch;
        min-width: 0;
      }
      #report-days-select,
      #report-generate-btn,
      #report-copy-md-btn,
      #report-download-md-btn,
      #report-download-json-btn {
        width: 100%;
        min-width: 0;
        flex: 0 0 auto;
      }
      .report-kpis,
      .report-meta-strip,
      .report-recs-wrap,
      .report-preview-wrap {
        grid-template-columns: minmax(0, 1fr);
        min-width: 0;
      }
      .report-table {
        min-width: 520px;
      }
    }
  `;
}

export function renderReportSectionHtml(): string {
  return `<section class="card" id="report-studio-section">
      <div class="report-head">
        <div class="report-head-group">
          <h2 style="margin:0;">Executive Report Studio</h2>
          <span class="badge muted-badge" id="report-status-badge">idle</span>
        </div>
        <div class="report-controls" id="report-controls">
          <div class="report-window-group">
            <label class="acc-sub report-label" for="report-days-select">Window</label>
            <select id="report-days-select" aria-label="Executive Report Window Days">
              <option value="7">7d</option>
              <option value="14">14d</option>
              <option value="30" selected>30d</option>
              <option value="60">60d</option>
              <option value="90">90d</option>
            </select>
          </div>
          <div class="report-actions" id="report-actions">
            <button class="small" id="report-generate-btn" type="button">Generate Report</button>
            <button class="secondary small" id="report-copy-md-btn" type="button" disabled>Copy Markdown</button>
            <button class="secondary small" id="report-download-md-btn" type="button" disabled>Download .md</button>
            <button class="secondary small" id="report-download-json-btn" type="button" disabled>Download .json</button>
          </div>
        </div>
      </div>
      <div class="report-meta-strip" id="report-meta-strip"></div>
      <div class="report-kpis" id="report-kpis"></div>
      <div class="report-recs-wrap" id="report-recs-wrap">
        <div class="report-section-title">Prioritized Recommendations</div>
        <div class="table-scroll report-table-scroll" id="report-recommendations-wrap"></div>
      </div>
      <div class="report-preview-wrap" id="report-preview-wrap">
        <div class="report-section-title">Markdown Report Preview</div>
        <pre class="out report-markdown-pre" id="report-markdown-preview"></pre>
      </div>
      <div class="report-status-out" id="report-action-out" style="display:none;"></div>
    </section>`;
}

export function renderReportScriptJs(): string {
  const allowedCommandHintsJson = JSON.stringify([...ALLOWED_REPORT_COMMAND_HINTS]);
  const defaultCommandHintJson = JSON.stringify(DEFAULT_REPORT_COMMAND_HINT);

  return `(function () {
      const REPORT_MIN_DAYS = ${MIN_REPORT_DAYS};
      const REPORT_MAX_DAYS = ${MAX_REPORT_DAYS};
      const REPORT_DEFAULT_DAYS = ${DEFAULT_REPORT_DAYS};
      const REPORT_MAX_MARKDOWN_CHARS = 512 * 1024;
      const REPORT_MAX_RECS = 32;
      const REPORT_DEFAULT_COMMAND_HINT = ${defaultCommandHintJson};
      const REPORT_ALLOWED_COMMAND_HINTS = new Set(${allowedCommandHintsJson});
      const REPORT_VALID_HEALTH = new Set(["healthy", "attention", "action_required"]);
      const REPORT_VALID_GRADES = new Set(["A", "B", "C", "D", "F"]);
      const REPORT_VALID_SEVERITIES = new Set(["critical", "warn", "info"]);
      const REPORT_VALID_CATEGORIES = new Set([
        "subscriptions",
        "auth",
        "cache",
        "calibration",
        "operations",
        "resilience",
      ]);

      const REPORT_WEBHOOK_HINT_RE =
        /(?:hooks\\.|webhook|\\/services\\/|\\/api\\/webhooks\\/|\\/incoming-webhook)/i;
      const REPORT_SECRET_QUERY_RE =
        /[?&#](?:(?:x[-_])?api[-_]?key|(?:access|refresh|id|auth|session|webhook|oauth)[-_]?token|(?:client|webhook)[-_]?secret|private[-_]?key|token|key|secret|auth|sig|signature|password|passwd)=/i;
      const REPORT_SECRET_CHECK_RE =
        /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\\.|xai-|gsk_|eyJ)/i;
      const REPORT_UUID_CHECK_RE =
        /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;
      const REPORT_HEX_CHECK_RE = /(?<![0-9a-fA-F])[0-9a-f]{32,}/i;
      const REPORT_EMAIL_CHECK_RE =
        /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\\.)+[A-Za-z]{2,}/;

      let reportSessionSeq = 0;
      let loadSeq = 0;
      let mdSeq = 0;
      let exportSeq = 0;
      let isLoading = false;
      let activeLoadAbort = null;
      let activeMdAbort = null;
      let latestReport = null;
      let latestMarkdown = "";
      let latestDays = REPORT_DEFAULT_DAYS;
      let copyLabelTimer = null;
      const pendingBlobRevokes = new Map();

      function reportEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function reportIsUnsafeKey(raw) {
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

      function reportHasUnsafeKeyDeep(root) {
        if (!root || typeof root !== "object") return false;
        const stack = [root];
        const seen = new Set();
        while (stack.length > 0) {
          const cur = stack.pop();
          if (!cur || typeof cur !== "object") continue;
          if (seen.has(cur)) continue;
          seen.add(cur);
          if (Array.isArray(cur)) {
            const arrKeys = Object.getOwnPropertyNames(cur);
            for (let k = 0; k < arrKeys.length; k += 1) {
              if (reportIsUnsafeKey(arrKeys[k])) return true;
            }
            for (let i = 0; i < cur.length; i += 1) {
              const item = cur[i];
              if (item && typeof item === "object") stack.push(item);
            }
            continue;
          }
          const keys = Object.getOwnPropertyNames(cur);
          for (let i = 0; i < keys.length; i += 1) {
            const key = keys[i];
            if (reportIsUnsafeKey(key)) return true;
            const child = cur[key];
            if (child && typeof child === "object") stack.push(child);
          }
        }
        return false;
      }

      function reportNormalizeDays(raw) {
        if (raw === undefined || raw === null || raw === "") return REPORT_DEFAULT_DAYS;
        const num = Number(raw);
        if (!Number.isFinite(num)) return REPORT_DEFAULT_DAYS;
        const rounded = Math.round(num);
        if (rounded < REPORT_MIN_DAYS) return REPORT_MIN_DAYS;
        if (rounded > REPORT_MAX_DAYS) return REPORT_MAX_DAYS;
        return rounded;
      }

      function reportGetSelectedDays() {
        const sel = document.getElementById("report-days-select");
        if (sel && sel.value !== undefined && sel.value !== "") {
          return reportNormalizeDays(sel.value);
        }
        return REPORT_DEFAULT_DAYS;
      }

      function reportSetSelectIfSupported(selectEl, nextValue) {
        if (!selectEl || typeof nextValue !== "string") return false;
        const opts = selectEl.options;
        if (opts && typeof opts.length === "number" && opts.length > 0) {
          let found = false;
          for (let i = 0; i < opts.length; i += 1) {
            const opt = opts[i];
            if (opt && opt.value === nextValue) {
              found = true;
              break;
            }
          }
          if (!found) return false;
        }
        selectEl.value = nextValue;
        return true;
      }

      function reportTrimTrailingChars(str, charSet) {
        let end = str.length;
        while (end > 0) {
          const ch = str.charAt(end - 1);
          if (charSet.indexOf(ch) !== -1) {
            end -= 1;
          } else {
            break;
          }
        }
        return end < str.length ? str.slice(0, end) : str;
      }

      function reportUrlHasUserinfo(core) {
        const schemeEnd = core.indexOf("://");
        if (schemeEnd === -1) return false;
        const authStart = schemeEnd + 3;
        let authEnd = core.length;
        for (let i = authStart; i < core.length; i += 1) {
          const ch = core.charAt(i);
          if (ch === "/" || ch === "?" || ch === "#") {
            authEnd = i;
            break;
          }
        }
        const authority = core.slice(authStart, authEnd);
        return authority.indexOf("@") !== -1;
      }

      function reportIsPemLabelChar(code) {
        return (
          (code >= 0x41 && code <= 0x5a) ||
          (code >= 0x30 && code <= 0x39) ||
          code === 0x20
        );
      }

      function reportIsValidPemLabel(label) {
        if (label.length === 0 || label.length > 40) return false;
        for (let i = 0; i < label.length; i += 1) {
          if (!reportIsPemLabelChar(label.charCodeAt(i))) return false;
        }
        return true;
      }

      function reportStripPemBlocks(text) {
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
          if (relClose < 0 || !reportIsValidPemLabel(headerWindow.slice(0, relClose))) {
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
            if (relEndClose >= 0 && reportIsValidPemLabel(endWindow.slice(0, relEndClose))) {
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

      function reportScrubString(raw, preserveNewlines) {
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

        out = reportStripPemBlocks(out);

        out = out.replace(/https?:\\/\\/[^\\s"'\`<>|)}]+/gi, function (rawUrl) {
          let openBrackets = 0;
          let closeBrackets = 0;
          for (let j = 0; j < rawUrl.length; j += 1) {
            const c = rawUrl.charCodeAt(j);
            if (c === 0x5b) openBrackets += 1;
            else if (c === 0x5d) closeBrackets += 1;
          }
          let coreEnd = rawUrl.length;
          while (coreEnd > 0) {
            const ch = rawUrl.charAt(coreEnd - 1);
            if (ch === "]") {
              if (closeBrackets > openBrackets) {
                closeBrackets -= 1;
                coreEnd -= 1;
                continue;
              }
              break;
            }
            if (ch === "." || ch === "," || ch === ";" || ch === ":" || ch === "!" || ch === "?") {
              coreEnd -= 1;
            } else {
              break;
            }
          }
          const trailing = coreEnd < rawUrl.length ? rawUrl.slice(coreEnd) : "";
          const core = coreEnd < rawUrl.length ? rawUrl.slice(0, coreEnd) : rawUrl;
          if (REPORT_WEBHOOK_HINT_RE.test(core)) {
            return "[REDACTED_WEBHOOK_URL]" + trailing;
          }
          if (
            reportUrlHasUserinfo(core) ||
            REPORT_SECRET_QUERY_RE.test(core) ||
            REPORT_SECRET_CHECK_RE.test(core) ||
            REPORT_UUID_CHECK_RE.test(core) ||
            REPORT_HEX_CHECK_RE.test(core) ||
            REPORT_EMAIL_CHECK_RE.test(core)
          ) {
            return "[REDACTED_URL]" + trailing;
          }
          return rawUrl;
        });

        out = out
          .replace(
            /((?:postgres(?:ql)?|redis(?:s)?|mongodb(?:\\+srv)?|mysql|amqp(?:s)?|wss?):\\/\\/)[^/\\s@]+@/gi,
            "$1[REDACTED]@",
          )
          .replace(/file:\\/\\/[^\\s"'\`<>|;:,)]+/gi, "<redacted-path>")
          .replace(/(?:\\/private)?(?:\\/Users|\\/home)\\/[^\\s"'\`<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/[A-Za-z]:[\\\\/]Users[\\\\/][^\\s"'\`<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/(?:\\/private)?\\/(?:var\\/folders|tmp)\\/[^\\s"'\`<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/\\/private\\/[^\\s"'\`<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/~\\/[^\\s"'\`<>|;:,)\\]}!?]+/g, "<redacted-path>")
          .replace(/\\bBearer[ \\t]+\\S{3,}/gi, "Bearer [REDACTED]")
          .replace(
            /\\b((?:Proxy-)?Authorization[ \\t]*:[ \\t]*(?:Basic|Digest|Token))[ \\t]+\\S{3,}/gi,
            "$1 [REDACTED]",
          )
          .replace(/(?:AIza|AKIA|ASIA|eyJ)[A-Za-z0-9._-]{3,}/g, "[REDACTED]")
          .replace(
            /(?:hrgw_|github_pat_|glpat-|xox[baprs]-|ya29\\.|xai-|gsk_)[A-Za-z0-9._-]{3,}/gi,
            "[REDACTED]",
          )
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
          .replace(/(?<![0-9a-fA-F])[0-9a-f]{32,}/gi, "[REDACTED]");

        if (preserveNewlines) {
          const lines = out.split("\\n");
          const cleaned = [];
          for (let l = 0; l < lines.length; l += 1) {
            cleaned.push(reportTrimTrailingChars(lines[l], " \\t"));
          }
          let startIdx = 0;
          while (startIdx < cleaned.length && cleaned[startIdx].length === 0) {
            startIdx += 1;
          }
          let endIdx = cleaned.length;
          while (endIdx > startIdx && cleaned[endIdx - 1].length === 0) {
            endIdx -= 1;
          }
          return cleaned.slice(startIdx, endIdx).join("\\n");
        }
        return out.replace(/\\s+/g, " ").trim();
      }

      function reportScrubText(raw) {
        return reportScrubString(raw, false);
      }

      function reportScrubMarkdown(raw) {
        if (typeof raw !== "string" || !raw) return "";
        const scrubbed = reportScrubString(raw, true);
        if (scrubbed.length > REPORT_MAX_MARKDOWN_CHARS) {
          return scrubbed.slice(0, REPORT_MAX_MARKDOWN_CHARS) + "\\n\\n...[truncated]";
        }
        return scrubbed;
      }

      function reportSanitizeCommandHint(raw) {
        if (typeof raw !== "string") return REPORT_DEFAULT_COMMAND_HINT;
        const trimmed = raw.trim();
        if (REPORT_ALLOWED_COMMAND_HINTS.has(trimmed)) {
          return trimmed;
        }
        return REPORT_DEFAULT_COMMAND_HINT;
      }

      function reportSanitizeJsonForExport(value, depth, seen) {
        if (depth > 16) return null;
        if (value === null || value === undefined) return value;
        const t = typeof value;
        if (t === "string") return reportScrubText(value);
        if (t === "number") return Number.isFinite(value) ? value : 0;
        if (t === "boolean") return value;
        if (t !== "object") return null;
        if (seen.has(value)) return null;
        seen.add(value);
        if (Array.isArray(value)) {
          const outArr = [];
          for (let i = 0; i < value.length; i += 1) {
            outArr.push(reportSanitizeJsonForExport(value[i], depth + 1, seen));
          }
          seen.delete(value);
          return outArr;
        }
        const outObj = {};
        const keys = Object.getOwnPropertyNames(value);
        for (let i = 0; i < keys.length; i += 1) {
          const key = keys[i];
          if (reportIsUnsafeKey(key)) continue;
          const desc = Object.getOwnPropertyDescriptor(value, key);
          if (!desc || !desc.enumerable) continue;
          outObj[key] =
            key === "commandHint"
              ? reportSanitizeCommandHint(value[key])
              : reportSanitizeJsonForExport(value[key], depth + 1, seen);
        }
        seen.delete(value);
        return outObj;
      }

      function reportFmtUsd(n) {
        const v = Number(n || 0);
        if (!Number.isFinite(v)) return "$0.00";
        return v < 0 ? "-$" + Math.abs(v).toFixed(2) : "$" + v.toFixed(2);
      }

      function reportFmtSignedUsd(n) {
        const v = Number(n || 0);
        if (!Number.isFinite(v)) return "$0.00";
        if (v > 0) return "+$" + v.toFixed(2);
        if (v < 0) return "-$" + Math.abs(v).toFixed(2);
        return "$0.00";
      }

      function reportFmtPct(n) {
        if (typeof n !== "number" || !Number.isFinite(n)) return "n/a";
        const clamped = Math.max(0, Math.min(100, n));
        return clamped.toFixed(1) + "%";
      }

      function reportFmtRoi(n) {
        if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "n/a";
        return n.toFixed(2) + "x";
      }

      function reportFmtTimestamp(raw) {
        if (typeof raw !== "string" || !raw.trim()) return "—";
        const trimmed = raw.trim();
        if (trimmed.length >= 19 && trimmed.charAt(10) === "T") {
          return trimmed.slice(0, 10) + " " + trimmed.slice(11, 19) + "Z";
        }
        return reportScrubText(trimmed) || "—";
      }

      function reportDateSlug() {
        const raw =
          latestReport && typeof latestReport.generatedAt === "string"
            ? latestReport.generatedAt.trim().slice(0, 10)
            : "";
        if (/^\\d{4}-\\d{2}-\\d{2}$/.test(raw)) {
          return raw;
        }
        return "latest";
      }

      function reportBuildUrl(days, format) {
        const safeDays = reportNormalizeDays(days);
        const safeFormat = format === "markdown" ? "markdown" : "json";
        if (typeof URLSearchParams === "function") {
          const qs = new URLSearchParams();
          qs.set("days", String(safeDays));
          qs.set("format", safeFormat);
          return "/api/report?" + qs.toString();
        }
        return (
          "/api/report?days=" +
          encodeURIComponent(String(safeDays)) +
          "&format=" +
          encodeURIComponent(safeFormat)
        );
      }

      function reportSetStatusBadge(text, tone) {
        const badge = document.getElementById("report-status-badge");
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
        badge.textContent = reportScrubText(String(text || "idle")) || "idle";
      }

      function reportSetActionStatus(msg, tone) {
        const out = document.getElementById("report-action-out");
        if (!out) return;
        const clean = reportScrubText(msg);
        if (!clean) {
          out.textContent = "";
          out.className = "report-status-out";
          out.style.display = "none";
          return;
        }
        out.textContent = clean;
        out.className =
          tone === "ok" || tone === "warn" || tone === "err"
            ? "report-status-out " + tone
            : "report-status-out";
        out.style.display = "block";
      }

      function abortControllerSafe(ctrl) {
        if (ctrl) {
          try {
            ctrl.abort();
          } catch {}
        }
      }

      function clearCopyLabelTimer() {
        if (copyLabelTimer !== null) {
          if (typeof clearTimeout === "function") {
            try {
              clearTimeout(copyLabelTimer);
            } catch {}
          }
          copyLabelTimer = null;
        }
      }

      function revokeAllPendingBlobs() {
        pendingBlobRevokes.forEach((blobUrl, timer) => {
          if (typeof clearTimeout === "function") {
            try {
              clearTimeout(timer);
            } catch {}
          }
          if (
            blobUrl &&
            typeof URL !== "undefined" &&
            URL &&
            typeof URL.revokeObjectURL === "function"
          ) {
            try {
              URL.revokeObjectURL(blobUrl);
            } catch {}
          }
        });
        pendingBlobRevokes.clear();
      }

      function syncReportButtons() {
        const genBtn = document.getElementById("report-generate-btn");
        const copyBtn = document.getElementById("report-copy-md-btn");
        const dlMdBtn = document.getElementById("report-download-md-btn");
        const dlJsonBtn = document.getElementById("report-download-json-btn");

        const hasJson = Boolean(latestReport);
        const hasMd = Boolean(latestMarkdown);

        if (genBtn) {
          genBtn.disabled = isLoading;
          genBtn.textContent = isLoading ? "Generating..." : "Generate Report";
        }
        if (copyBtn) {
          copyBtn.disabled = isLoading || (!hasMd && !hasJson);
        }
        if (dlMdBtn) {
          dlMdBtn.disabled = isLoading || (!hasMd && !hasJson);
        }
        if (dlJsonBtn) {
          dlJsonBtn.disabled = isLoading || !hasJson;
        }
      }

      function healthDisplayInfo(rawHealth) {
        const normalized = REPORT_VALID_HEALTH.has(rawHealth) ? rawHealth : "healthy";
        if (normalized === "action_required") {
          return { label: "Action Required", badgeTone: "throttled", kpiTone: "bad" };
        }
        if (normalized === "attention") {
          return { label: "Attention", badgeTone: "critical", kpiTone: "warn" };
        }
        return { label: "Healthy", badgeTone: "healthy", kpiTone: "good" };
      }

      function severityBadgeClass(rawSev) {
        if (rawSev === "critical") return "badge throttled";
        if (rawSev === "warn") return "badge critical";
        return "badge family";
      }

      function renderMarkdownPreview(markdownText) {
        const previewEl = document.getElementById("report-markdown-preview");
        if (!previewEl) return;
        previewEl.textContent = markdownText || "";
      }

      function renderReport(report, fallbackDays) {
        if (!report || typeof report !== "object" || Array.isArray(report)) {
          return false;
        }
        if (reportHasUnsafeKeyDeep(report)) {
          reportSetStatusBadge("invalid response", "throttled");
          reportSetActionStatus(
            "Rejected report payload containing forbidden prototype key.",
            "err",
          );
          return false;
        }

        const days = reportNormalizeDays(
          report.days !== undefined ? report.days : fallbackDays,
        );
        const sum =
          report.executiveSummary && typeof report.executiveSummary === "object"
            ? report.executiveSummary
            : {};
        const subs =
          report.subscriptions && typeof report.subscriptions === "object"
            ? report.subscriptions
            : {};
        const subTotals =
          subs.totals && typeof subs.totals === "object" ? subs.totals : {};
        const resilience =
          report.resilience && typeof report.resilience === "object"
            ? report.resilience
            : {};
        const sources =
          report.dataSources && typeof report.dataSources === "object"
            ? report.dataSources
            : {};

        const healthInfo = healthDisplayInfo(sum.overallHealth);
        reportSetStatusBadge(healthInfo.label.toLowerCase(), healthInfo.badgeTone);

        // 1. Meta & Headline strip
        const metaStrip = document.getElementById("report-meta-strip");
        if (metaStrip && typeof metaStrip.replaceChildren === "function") {
          metaStrip.replaceChildren();
          const headline =
            reportScrubText(
              typeof sum.headline === "string" && sum.headline.trim()
                ? sum.headline
                : "Executive report synthesized.",
            ) || "Executive report synthesized.";
          metaStrip.append(reportEl("div", "report-headline", headline));

          const pills = reportEl("div", "report-meta-pills");
          pills.append(
            reportEl("span", "badge " + healthInfo.badgeTone, healthInfo.label.toUpperCase()),
            reportEl("span", "badge family", "window: " + String(days) + "d"),
            reportEl(
              "span",
              "badge muted-badge",
              "generated: " + reportFmtTimestamp(report.generatedAt),
            ),
          );
          if (typeof report.headraceVersion === "string" && report.headraceVersion.trim()) {
            const cleanVer = reportScrubText(report.headraceVersion.trim());
            if (cleanVer) {
              pills.append(reportEl("span", "badge memory", "v" + cleanVer));
            }
          }
          const sourceKeys = [
            "hasForecast",
            "hasHistory",
            "hasRepoSpend",
            "hasEfficiency",
            "hasCalibration",
            "hasAuthHealth",
            "hasGuardrails",
            "hasSchedules",
            "hasAlerts",
            "hasNotifications",
            "hasDrill",
          ];
          let activeSources = 0;
          for (let s = 0; s < sourceKeys.length; s += 1) {
            if (sources[sourceKeys[s]] === true) activeSources += 1;
          }
          pills.append(
            reportEl(
              "span",
              "badge muted-badge",
              "sources: " + String(activeSources) + "/" + String(sourceKeys.length),
            ),
          );
          metaStrip.append(pills);
        }

        // 2. Executive KPI Cards
        const kpisEl = document.getElementById("report-kpis");
        if (kpisEl && typeof kpisEl.replaceChildren === "function") {
          kpisEl.replaceChildren();

          const totalUnits =
            typeof sum.totalBillingUnits === "number" && Number.isFinite(sum.totalBillingUnits)
              ? Math.max(0, Math.round(sum.totalBillingUnits))
              : 0;
          const paidUnits =
            typeof sum.paidSubscriptionCount === "number" &&
            Number.isFinite(sum.paidSubscriptionCount)
              ? Math.max(0, Math.round(sum.paidSubscriptionCount))
              : 0;
          const monthlyCost = Number(sum.monthlySubscriptionCostUsd || 0);
          const projMonthly = Number(sum.projectedMonthlyApiValueUsd || 0);
          const projHorizon = Number(sum.projectedHorizonApiValueUsd || 0);
          const netMonthly = Number(sum.netMonthlyValueUsd || 0);
          const rolloverWaste = Number(sum.projectedRolloverWasteUsd || 0);
          const cacheHitPct =
            typeof sum.cacheHitPct === "number" && Number.isFinite(sum.cacheHitPct)
              ? sum.cacheHitPct
              : null;
          const netCacheSavings = Number(sum.netCacheSavingsUsd || 0);
          const roi30 =
            typeof sum.blendedRoiMultiple30d === "number" &&
            Number.isFinite(sum.blendedRoiMultiple30d)
              ? sum.blendedRoiMultiple30d
              : null;
          const roi7 =
            typeof sum.blendedRoiMultiple7d === "number" &&
            Number.isFinite(sum.blendedRoiMultiple7d)
              ? sum.blendedRoiMultiple7d
              : null;
          const roiBlended =
            typeof sum.blendedRoiMultiple === "number" &&
            Number.isFinite(sum.blendedRoiMultiple)
              ? sum.blendedRoiMultiple
              : roi30;
          const resScore =
            typeof sum.resilienceScore === "number" && Number.isFinite(sum.resilienceScore)
              ? Math.max(0, Math.min(100, sum.resilienceScore))
              : null;
          const resGrade =
            typeof sum.resilienceGrade === "string" &&
            REPORT_VALID_GRADES.has(sum.resilienceGrade)
              ? sum.resilienceGrade
              : null;
          const activeAlerts = Math.max(0, Math.round(Number(sum.activeAlertCount || 0)));
          const critAlerts = Math.max(0, Math.round(Number(sum.criticalAlertCount || 0)));
          const warnAlerts = Math.max(0, Math.round(Number(sum.warningAlertCount || 0)));
          const authActions = Math.max(0, Math.round(Number(sum.authActionRequiredCount || 0)));
          const avgRemPct =
            typeof subTotals.avgRemainingPercent === "number" &&
            Number.isFinite(subTotals.avgRemainingPercent)
              ? subTotals.avgRemainingPercent
              : null;

          const projTone = projMonthly > monthlyCost && projMonthly > 0 ? "good" : "";
          const netTone = netMonthly > 0 ? "good" : netMonthly < 0 ? "bad" : "";
          const wasteTone =
            rolloverWaste >= 30
              ? "bad"
              : rolloverWaste >= 10
                ? "warn"
                : rolloverWaste === 0
                  ? "good"
                  : "";
          const cacheTone =
            cacheHitPct === null
              ? ""
              : cacheHitPct >= 75
                ? "good"
                : cacheHitPct >= 50
                  ? "warn"
                  : "bad";
          const resTone =
            resGrade === "A" || resGrade === "B"
              ? "good"
              : resGrade === "C"
                ? "warn"
                : resGrade === "D" || resGrade === "F"
                  ? "bad"
                  : "";

          const resValText =
            resScore !== null && resGrade !== null
              ? "Grade " + resGrade + " (" + resScore.toFixed(1) + "/100)"
              : "Not evaluated";
          const resSubText =
            resilience.available === true && resScore !== null
              ? String(Math.max(0, Math.round(Number(resilience.passedScenarioCount || 0)))) +
                "/" +
                String(Math.max(0, Math.round(Number(resilience.scenarioCount || 0)))) +
                " scenarios · " +
                String(Math.max(0, Math.round(Number(resilience.spofCount || 0)))) +
                " SPOF(s)"
              : "Run 'headrace drill run'";

          const kpiCards = [
            [
              "Overall Health",
              healthInfo.label,
              healthInfo.kpiTone,
              String(activeAlerts) +
                " alerts (" +
                String(critAlerts) +
                " crit, " +
                String(warnAlerts) +
                " warn) · " +
                String(authActions) +
                " auth",
            ],
            [
              "Billing Units",
              String(totalUnits),
              "",
              String(paidUnits) + " paid subscription(s)",
            ],
            [
              "Monthly Sub Cost",
              reportFmtUsd(monthlyCost) + "/mo",
              "",
              "blended ROI: " + reportFmtRoi(roiBlended),
            ],
            [
              "Projected API Value",
              reportFmtUsd(projMonthly) + "/mo",
              projTone,
              String(days) + "d horizon: " + reportFmtUsd(projHorizon),
            ],
            [
              "Net Monthly Value",
              reportFmtSignedUsd(netMonthly) + "/mo",
              netTone,
              "30d ROI: " + reportFmtRoi(roi30) + " · 7d: " + reportFmtRoi(roi7),
            ],
            [
              "Rollover Waste",
              reportFmtUsd(rolloverWaste),
              wasteTone,
              "avg remaining: " + reportFmtPct(avgRemPct),
            ],
            [
              "Prompt Cache Hit Rate",
              reportFmtPct(cacheHitPct),
              cacheTone,
              "net savings: " + reportFmtSignedUsd(netCacheSavings),
            ],
            [
              "Failover Resilience",
              resValText,
              resTone,
              resSubText,
            ],
          ];

          for (let k = 0; k < kpiCards.length; k += 1) {
            const card = reportEl("div", "report-kpi");
            card.append(
              reportEl("div", "report-kpi-label", kpiCards[k][0]),
              reportEl(
                "div",
                kpiCards[k][2] ? "report-kpi-val " + kpiCards[k][2] : "report-kpi-val",
                kpiCards[k][1],
              ),
              reportEl("div", "report-kpi-sub", kpiCards[k][3]),
            );
            kpisEl.append(card);
          }
        }

        // 3. Recommendations Table
        const recsWrap = document.getElementById("report-recommendations-wrap");
        if (recsWrap && typeof recsWrap.replaceChildren === "function") {
          recsWrap.replaceChildren();
          const rawRecs = Array.isArray(report.recommendations) ? report.recommendations : [];
          const safeRecs = [];
          for (let i = 0; i < rawRecs.length && safeRecs.length < REPORT_MAX_RECS; i += 1) {
            const rec = rawRecs[i];
            if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
            if (reportHasUnsafeKeyDeep(rec)) continue;
            const severity = REPORT_VALID_SEVERITIES.has(rec.severity) ? rec.severity : "info";
            const category = REPORT_VALID_CATEGORIES.has(rec.category)
              ? rec.category
              : "operations";
            const title = reportScrubText(typeof rec.title === "string" ? rec.title : "Action");
            const rawAction =
              typeof rec.message === "string" && rec.message.trim()
                ? rec.message
                : typeof rec.action === "string"
                  ? rec.action
                  : "";
            const action = reportScrubText(rawAction);
            const commandHint = reportSanitizeCommandHint(rec.commandHint);
            safeRecs.push({
              severity,
              category,
              title: title || "Recommendation",
              action: action || "Review Headrace telemetry for details.",
              commandHint,
            });
          }

          if (safeRecs.length === 0) {
            recsWrap.append(
              reportEl(
                "div",
                "acc-sub",
                "No prioritized recommendations — all monitored systems look healthy.",
              ),
            );
          } else {
            const table = reportEl("table", "report-table");
            const thead = document.createElement("thead");
            const hr = document.createElement("tr");
            const headers = ["Severity", "Category", "Title", "Action", "CLI Command"];
            for (let h = 0; h < headers.length; h += 1) {
              hr.append(reportEl("th", "", headers[h]));
            }
            thead.append(hr);
            table.append(thead);

            const tbody = document.createElement("tbody");
            for (let r = 0; r < safeRecs.length; r += 1) {
              const item = safeRecs[r];
              const tr = document.createElement("tr");

              const sevTd = document.createElement("td");
              sevTd.append(
                reportEl("span", severityBadgeClass(item.severity), item.severity.toUpperCase()),
              );

              const catTd = document.createElement("td");
              catTd.append(reportEl("span", "badge memory", item.category));

              const titleTd = reportEl("td", "report-rec-title", item.title);
              const actionTd = reportEl("td", "report-rec-action", item.action);

              const cmdTd = document.createElement("td");
              cmdTd.append(reportEl("code", "report-cmd", item.commandHint));

              tr.append(sevTd, catTd, titleTd, actionTd, cmdTd);
              tbody.append(tr);
            }
            table.append(tbody);
            recsWrap.append(table);
          }
        }

        latestReport = report;
        latestDays = days;
        syncReportButtons();
        return true;
      }

      async function reportFetchJson(url, signal) {
        if (typeof fetchJsonSafe === "function") {
          const init = {
            headers: { accept: "application/json" },
            ...(signal ? { signal } : {}),
          };
          return fetchJsonSafe(url, init, false);
        }
        try {
          const baseHeaders = { accept: "application/json" };
          const headers =
            typeof authHeaders === "function" ? authHeaders(baseHeaders, false) : baseHeaders;
          const res = await fetch(url, {
            method: "GET",
            headers,
            ...(signal ? { signal } : {}),
          });
          let data = null;
          if (typeof res.json === "function") {
            data = await res.json().catch(() => null);
          } else if (typeof res.text === "function") {
            const raw = await res.text().catch(() => "");
            try {
              data = raw ? JSON.parse(raw) : null;
            } catch {
              data = null;
            }
          }
          if (!res.ok) {
            const errMsg =
              data && typeof data === "object" && typeof data.error === "string"
                ? data.error
                : "Request failed (HTTP " + String(res.status || 0) + ")";
            return { ok: false, status: res.status, data, error: errMsg };
          }
          if (data === null) {
            return {
              ok: false,
              status: res.status,
              data: null,
              error: "Invalid JSON response (HTTP " + String(res.status || 0) + ")",
            };
          }
          return { ok: true, status: res.status, data, error: null };
        } catch (err) {
          return {
            ok: false,
            status: 0,
            data: null,
            aborted: Boolean(err && err.name === "AbortError"),
            error: err && err.message ? err.message : String(err),
          };
        }
      }

      async function reportFetchMarkdown(url, signal) {
        try {
          const baseHeaders = { accept: "text/markdown, text/plain, application/json" };
          const headers =
            typeof authHeaders === "function" ? authHeaders(baseHeaders, false) : baseHeaders;
          const res = await fetch(url, {
            method: "GET",
            headers,
            ...(signal ? { signal } : {}),
          });
          if (res.status === 401) {
            return { ok: false, status: 401, text: "", error: "Unauthorized" };
          }
          const rawText = typeof res.text === "function" ? await res.text().catch(() => "") : "";
          if (!res.ok) {
            let errMsg = "Markdown request failed (HTTP " + String(res.status || 0) + ")";
            if (rawText) {
              try {
                const parsed = JSON.parse(rawText);
                if (parsed && typeof parsed === "object" && typeof parsed.error === "string") {
                  errMsg = parsed.error;
                }
              } catch {
                errMsg = reportScrubText(rawText).slice(0, 240);
              }
            }
            return { ok: false, status: res.status, text: "", error: errMsg };
          }
          return {
            ok: true,
            status: res.status,
            text: reportScrubMarkdown(rawText),
            error: null,
          };
        } catch (err) {
          return {
            ok: false,
            status: 0,
            text: "",
            aborted: Boolean(err && err.name === "AbortError"),
            error: err && err.message ? err.message : String(err),
          };
        }
      }

      async function loadMarkdown(daysOpt) {
        const reqDays =
          daysOpt !== undefined && daysOpt !== null && daysOpt !== ""
            ? reportNormalizeDays(daysOpt)
            : latestReport
              ? latestDays
              : reportGetSelectedDays();

        const reqMdSeq = (mdSeq += 1);
        const reqReportSession = reportSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;

        abortControllerSafe(activeMdAbort);
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeMdAbort = controller;

        const isCurrentMd = () =>
          reqMdSeq === mdSeq &&
          reqReportSession === reportSessionSeq &&
          (typeof sessionSeq !== "number" || reqSession === sessionSeq);

        try {
          const mdRes = await reportFetchMarkdown(
            reportBuildUrl(reqDays, "markdown"),
            controller ? controller.signal : undefined,
          );
          if (!isCurrentMd()) return "";

          if (mdRes.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return "";
          }
          if (!mdRes.ok) {
            reportSetActionStatus(
              "Failed to load Markdown report: " +
                String(mdRes.error || "HTTP " + String(mdRes.status || 0)),
              "err",
            );
            return "";
          }

          latestMarkdown = mdRes.text;
          renderMarkdownPreview(latestMarkdown);
          syncReportButtons();
          return latestMarkdown;
        } finally {
          if (activeMdAbort === controller) {
            activeMdAbort = null;
          }
        }
      }

      async function loadReport(daysOrOpts) {
        let rawDays;
        let includeMarkdown = true;
        if (daysOrOpts && typeof daysOrOpts === "object") {
          rawDays = daysOrOpts.days;
          if (daysOrOpts.includeMarkdown === false) {
            includeMarkdown = false;
          }
        } else {
          rawDays = daysOrOpts;
        }

        const reqDays =
          rawDays !== undefined && rawDays !== null && rawDays !== ""
            ? reportNormalizeDays(rawDays)
            : reportGetSelectedDays();

        const sel = document.getElementById("report-days-select");
        if (sel) {
          reportSetSelectIfSupported(sel, String(reqDays));
        }

        const reqLoadSeq = (loadSeq += 1);
        const reqMdSeq = (mdSeq += 1);
        const reqReportSession = reportSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;

        abortControllerSafe(activeLoadAbort);
        abortControllerSafe(activeMdAbort);
        activeMdAbort = null;

        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeLoadAbort = controller;
        isLoading = true;
        reportSetActionStatus("", "");
        reportSetStatusBadge("loading...", "family");
        syncReportButtons();

        const isCurrent = () =>
          reqLoadSeq === loadSeq &&
          reqReportSession === reportSessionSeq &&
          (typeof sessionSeq !== "number" || reqSession === sessionSeq);

        try {
          const signal = controller ? controller.signal : undefined;
          const jsonPromise = reportFetchJson(reportBuildUrl(reqDays, "json"), signal);
          const mdPromise = includeMarkdown
            ? reportFetchMarkdown(reportBuildUrl(reqDays, "markdown"), signal)
            : Promise.resolve(null);

          const [jsonRes, mdRes] = await Promise.all([jsonPromise, mdPromise]);

          if (!isCurrent()) return null;

          if (jsonRes.status === 401 || (mdRes && mdRes.status === 401)) {
            isLoading = false;
            abortControllerSafe(controller);
            syncReportButtons();
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return null;
          }

          if (!jsonRes.ok) {
            isLoading = false;
            reportSetStatusBadge("error", "throttled");
            reportSetActionStatus(
              "Report generation failed: " +
                String(jsonRes.error || "HTTP " + String(jsonRes.status || 0)),
              "err",
            );
            syncReportButtons();
            return null;
          }

          if (
            !jsonRes.data ||
            typeof jsonRes.data !== "object" ||
            Array.isArray(jsonRes.data) ||
            reportHasUnsafeKeyDeep(jsonRes.data)
          ) {
            isLoading = false;
            reportSetStatusBadge("invalid response", "throttled");
            reportSetActionStatus(
              "Rejected report payload containing forbidden prototype key.",
              "err",
            );
            syncReportButtons();
            return null;
          }

          const rendered = renderReport(jsonRes.data, reqDays);
          if (!rendered) {
            isLoading = false;
            syncReportButtons();
            return null;
          }

          if (includeMarkdown && mdRes && reqMdSeq === mdSeq) {
            if (mdRes.ok) {
              latestMarkdown = mdRes.text;
              renderMarkdownPreview(latestMarkdown);
            } else {
              latestMarkdown = "";
              renderMarkdownPreview(
                "Markdown preview unavailable: " +
                  reportScrubText(String(mdRes.error || "HTTP " + String(mdRes.status || 0))),
              );
              reportSetActionStatus(
                "JSON report loaded, but Markdown fetch failed: " +
                  String(mdRes.error || "HTTP " + String(mdRes.status || 0)),
                "warn",
              );
            }
          } else if (!includeMarkdown) {
            latestMarkdown = "";
            renderMarkdownPreview("");
          }

          isLoading = false;
          syncReportButtons();
          return {
            report: latestReport,
            markdown: latestMarkdown,
            days: latestDays,
          };
        } catch (err) {
          if (!isCurrent()) return null;
          isLoading = false;
          reportSetStatusBadge("error", "throttled");
          reportSetActionStatus(
            "Report error: " + (err && err.message ? err.message : String(err)),
            "err",
          );
          syncReportButtons();
          return null;
        } finally {
          if (activeLoadAbort === controller) {
            activeLoadAbort = null;
          }
          if (isCurrent() && isLoading) {
            isLoading = false;
            syncReportButtons();
          }
        }
      }

      async function ensureMarkdownLoaded() {
        if (latestMarkdown) return latestMarkdown;
        if (!latestReport) return "";
        return loadMarkdown(latestDays);
      }

      async function copyMarkdown() {
        const myExportSeq = (exportSeq += 1);
        const reqReportSession = reportSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;

        const isCurrentExport = () =>
          myExportSeq === exportSeq &&
          reqReportSession === reportSessionSeq &&
          (typeof sessionSeq !== "number" || reqSession === sessionSeq);

        const markdown = await ensureMarkdownLoaded();
        if (!isCurrentExport()) return false;
        if (!markdown) {
          if (!latestReport) {
            reportSetActionStatus("Generate a report first before copying Markdown.", "warn");
          }
          return false;
        }

        const copyBtn = document.getElementById("report-copy-md-btn");
        if (
          typeof navigator !== "undefined" &&
          navigator &&
          navigator.clipboard &&
          typeof navigator.clipboard.writeText === "function"
        ) {
          try {
            await navigator.clipboard.writeText(markdown);
            if (!isCurrentExport()) return false;
            reportSetActionStatus(
              "Copied Executive Report Markdown (" + String(markdown.length) + " chars) to clipboard.",
              "ok",
            );
            if (copyBtn) {
              clearCopyLabelTimer();
              copyBtn.textContent = "Copied!";
              if (typeof setTimeout === "function") {
                copyLabelTimer = setTimeout(() => {
                  copyLabelTimer = null;
                  if (copyBtn) copyBtn.textContent = "Copy Markdown";
                }, 1500);
              }
            }
            return true;
          } catch {
            if (!isCurrentExport()) return false;
            reportSetActionStatus(
              "Clipboard write blocked — copy directly from the Markdown Report Preview panel.",
              "warn",
            );
            return false;
          }
        }

        reportSetActionStatus(
          "Clipboard API unavailable — copy directly from the Markdown Report Preview panel.",
          "warn",
        );
        return false;
      }

      function triggerBlobDownload(content, mimeType, filename) {
        if (
          typeof Blob !== "function" ||
          typeof URL === "undefined" ||
          !URL ||
          typeof URL.createObjectURL !== "function" ||
          typeof document === "undefined" ||
          !document ||
          typeof document.createElement !== "function"
        ) {
          reportSetActionStatus(
            "Blob download is unavailable in this environment — copy from the preview panel.",
            "warn",
          );
          return false;
        }

        let blobUrl = "";
        let link = null;
        try {
          const blob = new Blob([content], { type: mimeType });
          blobUrl = URL.createObjectURL(blob);
          if (typeof blobUrl !== "string" || !blobUrl) {
            reportSetActionStatus("Failed to create download URL.", "err");
            return false;
          }
          link = document.createElement("a");
          link.href = blobUrl;
          link.download = filename;
          if (link.style) {
            link.style.display = "none";
          }
          const body = document.body;
          if (body && typeof body.appendChild === "function") {
            body.appendChild(link);
          } else if (body && typeof body.append === "function") {
            body.append(link);
          }
          if (typeof link.click === "function") {
            link.click();
          }
          reportSetActionStatus("Downloaded " + filename + ".", "ok");
          return true;
        } catch (err) {
          reportSetActionStatus(
            "Download failed: " + (err && err.message ? err.message : String(err)),
            "err",
          );
          return false;
        } finally {
          if (link) {
            if (typeof link.remove === "function") {
              try {
                link.remove();
              } catch {}
            } else if (document.body && typeof document.body.removeChild === "function") {
              try {
                document.body.removeChild(link);
              } catch {}
            }
          }
          if (
            blobUrl &&
            typeof URL !== "undefined" &&
            URL &&
            typeof URL.revokeObjectURL === "function"
          ) {
            if (typeof setTimeout === "function") {
              const urlToRevoke = blobUrl;
              const timer = setTimeout(() => {
                pendingBlobRevokes.delete(timer);
                try {
                  URL.revokeObjectURL(urlToRevoke);
                } catch {}
              }, 1000);
              pendingBlobRevokes.set(timer, urlToRevoke);
            } else {
              try {
                URL.revokeObjectURL(blobUrl);
              } catch {}
            }
          }
        }
      }

      async function downloadMarkdown() {
        const myExportSeq = (exportSeq += 1);
        const reqReportSession = reportSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;

        const isCurrentExport = () =>
          myExportSeq === exportSeq &&
          reqReportSession === reportSessionSeq &&
          (typeof sessionSeq !== "number" || reqSession === sessionSeq);

        const markdown = await ensureMarkdownLoaded();
        if (!isCurrentExport()) return false;
        if (!markdown) {
          if (!latestReport) {
            reportSetActionStatus("Generate a report first before downloading Markdown.", "warn");
          }
          return false;
        }

        const filename =
          "headrace-executive-report-" +
          String(latestDays) +
          "d-" +
          reportDateSlug() +
          ".md";
        return triggerBlobDownload(markdown + "\\n", "text/markdown;charset=utf-8", filename);
      }

      function downloadJson() {
        exportSeq += 1;
        if (!latestReport) {
          reportSetActionStatus("Generate a report first before downloading JSON.", "warn");
          return false;
        }
        const safeObj = reportSanitizeJsonForExport(latestReport, 0, new Set());
        const jsonText = JSON.stringify(safeObj, null, 2) + "\\n";
        const filename =
          "headrace-executive-report-" +
          String(latestDays) +
          "d-" +
          reportDateSlug() +
          ".json";
        return triggerBlobDownload(jsonText, "application/json;charset=utf-8", filename);
      }

      function clearReportView() {
        reportSessionSeq += 1;
        loadSeq += 1;
        mdSeq += 1;
        exportSeq += 1;
        abortControllerSafe(activeLoadAbort);
        abortControllerSafe(activeMdAbort);
        activeLoadAbort = null;
        activeMdAbort = null;
        clearCopyLabelTimer();
        revokeAllPendingBlobs();
        isLoading = false;
        latestReport = null;
        latestMarkdown = "";
        latestDays = REPORT_DEFAULT_DAYS;

        const sel = document.getElementById("report-days-select");
        if (sel) {
          reportSetSelectIfSupported(sel, String(REPORT_DEFAULT_DAYS));
        }

        const metaStrip = document.getElementById("report-meta-strip");
        if (metaStrip && typeof metaStrip.replaceChildren === "function") {
          metaStrip.replaceChildren();
        }
        const kpisEl = document.getElementById("report-kpis");
        if (kpisEl && typeof kpisEl.replaceChildren === "function") {
          kpisEl.replaceChildren();
        }
        const recsWrap = document.getElementById("report-recommendations-wrap");
        if (recsWrap && typeof recsWrap.replaceChildren === "function") {
          recsWrap.replaceChildren();
        }
        renderMarkdownPreview("");

        const copyBtn = document.getElementById("report-copy-md-btn");
        if (copyBtn) {
          copyBtn.textContent = "Copy Markdown";
        }

        reportSetActionStatus("", "");
        reportSetStatusBadge("locked", "muted-badge");
        syncReportButtons();
      }

      const daysSel = document.getElementById("report-days-select");
      if (daysSel && typeof daysSel.addEventListener === "function") {
        daysSel.addEventListener("change", () => {
          void loadReport(reportGetSelectedDays());
        });
      }

      const genBtn = document.getElementById("report-generate-btn");
      if (genBtn && typeof genBtn.addEventListener === "function") {
        genBtn.addEventListener("click", () => {
          void loadReport(reportGetSelectedDays());
        });
      }

      const copyMdBtn = document.getElementById("report-copy-md-btn");
      if (copyMdBtn && typeof copyMdBtn.addEventListener === "function") {
        copyMdBtn.addEventListener("click", () => {
          void copyMarkdown();
        });
      }

      const dlMdBtn = document.getElementById("report-download-md-btn");
      if (dlMdBtn && typeof dlMdBtn.addEventListener === "function") {
        dlMdBtn.addEventListener("click", () => {
          void downloadMarkdown();
        });
      }

      const dlJsonBtn = document.getElementById("report-download-json-btn");
      if (dlJsonBtn && typeof dlJsonBtn.addEventListener === "function") {
        dlJsonBtn.addEventListener("click", () => {
          downloadJson();
        });
      }

      syncReportButtons();

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceReportUi = {
          loadReport,
          loadMarkdown,
          renderReport,
          copyMarkdown,
          downloadMarkdown,
          downloadJson,
          clearReportView,
        };
      }
    })();`;
}
