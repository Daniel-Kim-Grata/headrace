import {
  DEFAULT_COOLDOWN_MINUTES,
  DEFAULT_RATE_LIMIT_PER_MINUTE,
  MAX_ALLOWED_WEBHOOK_HOSTS,
  MAX_COOLDOWN_MINUTES,
  MAX_NOTIFICATION_RULES,
  MAX_RATE_LIMIT_PER_MINUTE,
  MIN_COOLDOWN_MINUTES,
  MIN_RATE_LIMIT_PER_MINUTE,
  NOTIFICATION_EVENT_KINDS,
} from "@headrace/core";

/**
 * Safe HTML, responsive dark-mode CSS, and pure-DOM inline JS fragments for the
 * Cockpit Notification Rules & Delivery Manager (`#notifications-manager-section`).
 *
 * Security invariants:
 * - Zero-secret webhook boundary: NEVER renders or stores raw webhook URLs in DOM or JS;
 *   only server-provided `maskedWebhookUrl` (`origin/[REDACTED_PATH]`) and `webhookFormat`.
 *   Adding or rotating webhook URLs is strictly CLI-only; Cockpit creation supports macOS rules only.
 * - Uses strictly safe DOM creation APIs compatible with browsers and minimal node:vm harnesses.
 */

const DEFAULT_CHECKED_MACOS_EVENTS = new Set<string>([
  "low_quota_critical",
  "quota_exhausted",
  "auth_expired",
  "guardrail_hard_budget",
]);

export function renderNotificationsStylesCss(): string {
  return `
    .notif-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }
    .notif-head-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .notif-admin-note {
      padding: 7px 10px;
      border-radius: 8px;
      background: rgba(251, 191, 36, 0.1);
      border: 1px solid rgba(251, 191, 36, 0.35);
      color: var(--amber);
      margin-bottom: 12px;
    }
    .notif-kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(155px, 1fr));
      gap: 10px;
      margin-bottom: 14px;
    }
    #notifications-kpis:empty {
      display: none;
    }
    .notif-kpi {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      min-width: 0;
    }
    .notif-kpi-label {
      font-size: 11px;
      color: var(--muted);
    }
    .notif-kpi-val {
      font-size: 20px;
      font-weight: 700;
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .notif-kpi-val.good { color: var(--green); }
    .notif-kpi-val.warn { color: var(--amber); }
    .notif-kpi-val.bad { color: var(--red); }
    .notif-kpi-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .notif-settings {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      display: grid;
      gap: 12px;
      margin-bottom: 14px;
    }
    .notif-settings-row {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: flex-end;
    }
    .notif-field {
      display: inline-flex;
      flex-direction: column;
      gap: 4px;
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      min-width: 0;
    }
    .notif-field-wide {
      flex: 1 1 240px;
      min-width: 180px;
    }
    .notif-hosts-box {
      display: grid;
      gap: 8px;
      padding-top: 8px;
      border-top: 1px solid rgba(38, 49, 71, 0.7);
    }
    .notif-hosts-list {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    .notif-host-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 8px;
      border-radius: 7px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text);
      max-width: 100%;
      overflow-wrap: anywhere;
    }
    .notif-hosts-add-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    .notif-section-title {
      font-size: 11px;
      font-family: var(--mono);
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.05em;
      margin: 12px 0 6px;
    }
    .notif-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      font-family: var(--mono);
      min-width: 680px;
    }
    .notif-table th,
    .notif-table td {
      text-align: left;
      padding: 8px 8px;
      border-bottom: 1px solid rgba(38, 49, 71, 0.7);
      vertical-align: top;
    }
    .notif-table th {
      color: var(--muted);
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .notif-id-main {
      font-weight: 700;
      color: var(--text);
      overflow-wrap: anywhere;
    }
    .notif-sub {
      font-size: 11px;
      color: var(--muted);
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    .notif-pill-row {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      align-items: center;
    }
    .notif-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    .notif-security-note {
      margin-top: 10px;
      padding: 8px 10px;
      border-radius: 8px;
      background: rgba(56, 189, 248, 0.08);
      border: 1px solid rgba(56, 189, 248, 0.3);
      color: var(--accent);
      overflow-wrap: anywhere;
    }
    .notif-macos-form {
      margin-top: 10px;
      display: grid;
      gap: 10px;
    }
    .notif-macos-row {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: flex-end;
    }
    .notif-events-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(195px, 1fr));
      gap: 6px 10px;
      padding: 8px 10px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 8px;
    }
    .notif-event-opt {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text);
    }
    @media (max-width: 720px) {
      .notif-head {
        flex-direction: column;
        align-items: stretch;
      }
      .notif-kpis {
        grid-template-columns: 1fr;
      }
      .notif-settings-row,
      .notif-hosts-add-row,
      .notif-macos-row {
        flex-direction: column;
        align-items: stretch;
      }
      .notif-field,
      .notif-field-wide {
        width: 100%;
        min-width: 0;
        flex: 0 0 auto;
      }
      #notifications-refresh-btn,
      #notif-rate-limit,
      #notif-default-cooldown,
      #notif-quiet-start,
      #notif-quiet-end,
      #notif-host-input,
      #notif-host-add-btn,
      #notif-save-settings-btn,
      #notif-new-id,
      #notif-new-label,
      #notif-new-severity,
      #notif-new-cooldown,
      #notif-add-macos-btn {
        width: 100%;
        min-width: 0;
        flex: 0 0 auto;
      }
      .notif-events-grid {
        grid-template-columns: 1fr;
      }
      .notif-table {
        min-width: 520px;
      }
    }
  `;
}

export function renderNotificationsSectionHtml(): string {
  const eventCheckboxesHtml = NOTIFICATION_EVENT_KINDS.map((kind) => {
    const checkedAttr = DEFAULT_CHECKED_MACOS_EVENTS.has(kind) ? " checked" : "";
    return `<label class="check notif-event-opt"><input type="checkbox" id="notif-event-${kind}" value="${kind}" data-notif-event="${kind}"${checkedAttr} /> ${kind}</label>`;
  }).join("\n              ");

  return `<section class="card" id="notifications-manager-section">
      <div class="notif-head">
        <div class="notif-head-group">
          <h2 style="margin:0;">Notification Rules &amp; Delivery Manager</h2>
          <span class="badge muted-badge" id="notifications-status-badge">disabled</span>
        </div>
        <div class="notif-head-group">
          <button class="secondary small" id="notifications-refresh-btn" type="button">Refresh</button>
        </div>
      </div>
      <div class="acc-sub notif-admin-note" id="notifications-admin-note" style="display:none;"></div>
      <div class="notif-kpis" id="notifications-kpis"></div>
      <form class="notif-settings" id="notifications-settings-form">
        <div class="notif-settings-row">
          <label class="check"><input type="checkbox" id="notif-global-enabled" /> Enable Notifications</label>
          <label class="notif-field">Rate Limit (/min, ${MIN_RATE_LIMIT_PER_MINUTE}..${MAX_RATE_LIMIT_PER_MINUTE})
            <input type="number" id="notif-rate-limit" min="${MIN_RATE_LIMIT_PER_MINUTE}" max="${MAX_RATE_LIMIT_PER_MINUTE}" step="1" value="${DEFAULT_RATE_LIMIT_PER_MINUTE}" aria-label="Rate limit per minute" />
          </label>
          <label class="notif-field">Default Cooldown (min, ${MIN_COOLDOWN_MINUTES}..${MAX_COOLDOWN_MINUTES})
            <input type="number" id="notif-default-cooldown" min="${MIN_COOLDOWN_MINUTES}" max="${MAX_COOLDOWN_MINUTES}" step="1" value="${DEFAULT_COOLDOWN_MINUTES}" aria-label="Default cooldown minutes" />
          </label>
        </div>
        <div class="notif-settings-row">
          <label class="check"><input type="checkbox" id="notif-quiet-enabled" /> Quiet Hours (UTC)</label>
          <label class="notif-field">Quiet Start (0..23 UTC)
            <input type="number" id="notif-quiet-start" min="0" max="23" step="1" value="22" aria-label="Quiet hours UTC start hour" />
          </label>
          <label class="notif-field">Quiet End (0..23 UTC)
            <input type="number" id="notif-quiet-end" min="0" max="23" step="1" value="7" aria-label="Quiet hours UTC end hour" />
          </label>
          <label class="check"><input type="checkbox" id="notif-quiet-bypass-critical" checked /> Bypass Critical in Quiet Hours</label>
        </div>
        <div class="notif-hosts-box">
          <div class="acc-sub" style="text-transform:uppercase;">Allowed Webhook Hosts (Bare Public DNS Hostnames Only, Max ${MAX_ALLOWED_WEBHOOK_HOSTS})</div>
          <div class="notif-hosts-list" id="notif-hosts-list"></div>
          <div class="notif-hosts-add-row">
            <input type="text" id="notif-host-input" autocomplete="off" placeholder="e.g. hooks.slack.com (no scheme, path, port, or secret)" aria-label="Allowed webhook hostname" />
            <button class="secondary small" id="notif-host-add-btn" type="button">Add Host</button>
            <button class="small" id="notif-save-settings-btn" type="submit">Save Settings</button>
          </div>
        </div>
      </form>
      <div class="notif-section-title">Configured Rules</div>
      <div class="table-scroll" id="notifications-rules-wrap"></div>
      <div style="height:12px;"></div>
      <details class="post-box" id="notif-add-macos-box">
        <summary>Add macOS Desktop Rule (CLI-Only Webhook Security Boundary)</summary>
        <div class="acc-sub notif-security-note" id="notif-webhook-cli-note">Zero-secret boundary: in-Cockpit rule creation creates macOS desktop alerts only. Adding or rotating webhook URLs is strictly CLI-only (run 'headrace notify add --id &lt;id&gt; --channel webhook --url &lt;https://...&gt; --allow-host &lt;host&gt;') so raw webhook secrets never enter browser DOM or JS state.</div>
        <div class="notif-macos-form">
          <div class="notif-macos-row">
            <label class="notif-field notif-field-wide">Rule ID (2..64 lowercase a-z, 0-9, -, _)
              <input type="text" id="notif-new-id" autocomplete="off" placeholder="e.g. macos-critical" aria-label="New macOS rule ID" />
            </label>
            <label class="notif-field notif-field-wide">Label (optional)
              <input type="text" id="notif-new-label" autocomplete="off" placeholder="e.g. Desktop Critical Quota Alerts" aria-label="New macOS rule label" />
            </label>
            <label class="notif-field">Min Severity
              <select id="notif-new-severity" aria-label="New macOS rule minimum severity">
                <option value="info">info</option>
                <option value="warning" selected>warning</option>
                <option value="critical">critical</option>
              </select>
            </label>
            <label class="notif-field">Cooldown (min, optional)
              <input type="number" id="notif-new-cooldown" min="${MIN_COOLDOWN_MINUTES}" max="${MAX_COOLDOWN_MINUTES}" step="1" placeholder="default" aria-label="New macOS rule cooldown minutes" />
            </label>
          </div>
          <div class="acc-sub" style="text-transform:uppercase;">Subscribed Event Kinds</div>
          <div class="notif-events-grid" id="notif-new-events">
              ${eventCheckboxesHtml}
          </div>
          <div class="notif-macos-row">
            <button class="small" id="notif-add-macos-btn" type="button">Add macOS Rule</button>
          </div>
        </div>
      </details>
      <div class="notif-section-title">Recent Deliveries</div>
      <div class="table-scroll" id="notifications-deliveries-wrap"></div>
      <div class="out" id="notifications-action-out" style="display:none; margin-top:10px;"></div>
    </section>`;
}

export function renderNotificationsScriptJs(): string {
  const canonicalEventsJson = JSON.stringify(NOTIFICATION_EVENT_KINDS);
  const defaultCheckedJson = JSON.stringify([...DEFAULT_CHECKED_MACOS_EVENTS]);

  return `(function () {
      const NOTIF_EVENT_KINDS = ${canonicalEventsJson};
      const NOTIF_EVENT_SET = new Set(NOTIF_EVENT_KINDS);
      const NOTIF_DEFAULT_EVENTS = new Set(${defaultCheckedJson});
      const NOTIF_MAX_RULES = ${MAX_NOTIFICATION_RULES};
      const NOTIF_MAX_HOSTS = ${MAX_ALLOWED_WEBHOOK_HOSTS};
      const NOTIF_MIN_RATE = ${MIN_RATE_LIMIT_PER_MINUTE};
      const NOTIF_MAX_RATE = ${MAX_RATE_LIMIT_PER_MINUTE};
      const NOTIF_DEFAULT_RATE = ${DEFAULT_RATE_LIMIT_PER_MINUTE};
      const NOTIF_MIN_COOLDOWN = ${MIN_COOLDOWN_MINUTES};
      const NOTIF_MAX_COOLDOWN = ${MAX_COOLDOWN_MINUTES};
      const NOTIF_DEFAULT_COOLDOWN = ${DEFAULT_COOLDOWN_MINUTES};
      const NOTIF_SAFE_RULE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
      const NOTIF_DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
      const NOTIF_DNS_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
      const NOTIF_VALID_SEVERITIES = new Set(["info", "warning", "critical"]);
      const NOTIF_VALID_FORMATS = new Set(["headrace_v1", "slack_text", "discord_content"]);
      const NOTIF_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
      const NOTIF_METADATA_HOSTS = new Set([
        "metadata.google.internal",
        "metadata.goog",
        "metadata.azure.internal",
        "instance-data",
        "instance-data.ec2.internal",
      ]);
      const NOTIF_INTERNAL_SUFFIXES = [
        ".internal",
        ".local",
        ".localhost",
        ".localdomain",
        ".arpa",
        ".lan",
        ".corp",
        ".intranet",
      ];

      let loadSeq = 0;
      let actionSeq = 0;
      let notifSessionSeq = 0;
      let activeLoadAbort = null;
      const activeActionAborts = new Set();
      const busyRuleIds = new Set();
      let configMutationBusy = false;
      let hasLoadedConfig = false;
      let latestConfig = null;
      let latestSummary = null;
      let latestRules = [];
      let latestDeliveries = [];
      let draftAllowedHosts = [];
      let ruleActionControls = [];
      let hostRemoveButtons = [];

      function notifEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function notifIsUnsafeKey(raw) {
        return raw === "__proto__" || raw === "constructor" || raw === "prototype";
      }

      function notifCanMutate() {
        return typeof canMutateAdmin === "function" ? Boolean(canMutateAdmin()) : false;
      }

      function notifHasControlChar(raw) {
        for (let i = 0; i < raw.length; i += 1) {
          const code = raw.charCodeAt(i);
          if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
        }
        return false;
      }

      function notifContainsSecretPattern(raw) {
        if (typeof raw !== "string" || !raw) return false;
        if (/(?:AIza|AKIA|ASIA|eyJ)[A-Za-z0-9._-]{3,}/.test(raw)) return true;
        if (/(?:hrgw_|github_pat_|glpat-|xox[baprs]-|ya29\\.|xai-|gsk_)[A-Za-z0-9._-]{3,}/i.test(raw)) {
          return true;
        }
        if (
          /(?:^|[^A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)[A-Za-z0-9._-]{3,}/i.test(
            raw,
          )
        ) {
          return true;
        }
        if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(raw)) return true;
        if (/[0-9a-f]{32,}/i.test(raw)) return true;
        return false;
      }

      function notifScrubText(raw) {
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
          if (c === 0x09 || c === 0x0a || c === 0x0d) {
            out += " ";
          } else if (c >= 0x20 && c !== 0x7f && (c < 0x80 || c > 0x9f)) {
            out += raw.charAt(i);
          }
          i += 1;
        }
        out = out
          .replace(
            /(https?:\\/\\/)([^/\\s"'<>?#@]+@)?([^/\\s"'<>?#]+)([/?#][^\\s"'<>]*)?/gi,
            function (m, proto, userinfo, host, tail) {
              if (userinfo) return proto + host + "/[REDACTED_PATH]";
              if (!tail || /^\\/\\[REDACTED_PATH\\][.,;:!?)\\]]*$/.test(tail)) return m;
              return proto + host + "/[REDACTED_PATH]";
            },
          )
          .replace(/file:\\/\\/[^\\s"'<>|;:,)]+/gi, "<redacted-path>")
          .replace(/(?:\\/private)?(?:\\/Users|\\/home)\\/[^\\s"'<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/[A-Za-z]:[\\\\/]Users[\\\\/][^\\s"'<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/(?:\\/private)?\\/(?:var\\/folders|tmp)\\/[^\\s"'<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/\\/private\\/[^\\s"'<>|;:,)\\]}!?]+/gi, "<redacted-path>")
          .replace(/\\bBearer\\s+\\S{4,}/gi, "Bearer [REDACTED]")
          .replace(/(?:AIza|AKIA|ASIA|eyJ)[A-Za-z0-9._-]{3,}/g, "[REDACTED]")
          .replace(/(?:hrgw_|github_pat_|glpat-|xox[baprs]-|ya29\\.|xai-|gsk_)[A-Za-z0-9._-]{3,}/gi, "[REDACTED]")
          .replace(
            /(?:^|[^A-Za-z0-9])((?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)[A-Za-z0-9._-]{3,})/gi,
            function (m, tok) {
              return m.slice(0, m.length - tok.length) + "[REDACTED]";
            },
          )
          .replace(
            /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\\.)+[A-Za-z]{2,}/g,
            "[redacted-email]",
          )
          .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "[redacted-uuid]")
          .replace(/[0-9a-f]{32,}/gi, "[REDACTED]");
        return out.replace(/\\s+/g, " ").trim();
      }

      function notifSafeMaskedUrl(raw) {
        if (typeof raw !== "string") return "[REDACTED_WEBHOOK_URL]";
        const trimmed = raw.trim();
        if (!trimmed || trimmed === "[REDACTED_WEBHOOK_URL]") return "[REDACTED_WEBHOOK_URL]";
        if (trimmed.endsWith("/[REDACTED_PATH]")) {
          const prefix = trimmed.slice(0, trimmed.length - "/[REDACTED_PATH]".length);
          try {
            const parsed = new URL(prefix);
            if (
              (parsed.protocol === "http:" || parsed.protocol === "https:") &&
              !parsed.username &&
              !parsed.password
            ) {
              return parsed.origin + "/[REDACTED_PATH]";
            }
          } catch {}
          return "[REDACTED_WEBHOOK_URL]";
        }
        try {
          const parsed = new URL(trimmed);
          if (
            (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
            parsed.username ||
            parsed.password
          ) {
            return "[REDACTED_WEBHOOK_URL]";
          }
          const hasPathOrSearch =
            parsed.pathname !== "/" || parsed.search.length > 0 || parsed.hash.length > 0;
          return hasPathOrSearch ? parsed.origin + "/[REDACTED_PATH]" : parsed.origin;
        } catch {
          return "[REDACTED_WEBHOOK_URL]";
        }
      }

      function notifValidateRuleId(raw) {
        if (typeof raw !== "string") {
          return { ok: false, error: "Rule ID is required." };
        }
        const trimmed = raw.trim();
        const lower = trimmed.toLowerCase();
        if (!trimmed) {
          return { ok: false, error: "Rule ID is required." };
        }
        if (notifIsUnsafeKey(trimmed) || notifIsUnsafeKey(lower)) {
          return { ok: false, error: "Forbidden rule ID '" + trimmed + "'." };
        }
        if (!NOTIF_SAFE_RULE_ID_RE.test(trimmed)) {
          return {
            ok: false,
            error: "Invalid rule ID: use 2..64 lowercase letters, digits, '-' or '_'.",
          };
        }
        if (notifContainsSecretPattern(trimmed)) {
          return {
            ok: false,
            error: "Invalid rule ID: secrets, UUIDs, and long hex strings are not allowed.",
          };
        }
        return { ok: true, id: trimmed };
      }

      function notifLooksLikeIpv4OrNumericHost(host) {
        if (/^(?:0x[0-9a-f]+|\\d+)$/i.test(host)) return true;
        const labels = host.split(".");
        if (labels.length >= 2 && labels.length <= 4) {
          let allNumeric = true;
          for (let i = 0; i < labels.length; i += 1) {
            if (!/^(?:0x[0-9a-f]+|0[0-7]*|\\d+)$/i.test(labels[i])) {
              allNumeric = false;
              break;
            }
          }
          if (allNumeric) return true;
        }
        return false;
      }

      function notifValidateAllowedHost(raw) {
        if (typeof raw !== "string") {
          return { ok: false, error: "Webhook hostname must be a string." };
        }
        const trimmed = raw.trim().toLowerCase();
        if (!trimmed) {
          return { ok: false, error: "Enter a bare public webhook hostname (e.g. hooks.slack.com)." };
        }
        if (notifIsUnsafeKey(trimmed)) {
          return { ok: false, error: "Forbidden hostname." };
        }
        if (
          trimmed.length > 253 ||
          notifHasControlChar(trimmed) ||
          /\\s/.test(trimmed) ||
          trimmed.indexOf("://") !== -1 ||
          trimmed.indexOf("/") !== -1 ||
          trimmed.indexOf("\\\\") !== -1 ||
          trimmed.indexOf(":") !== -1 ||
          trimmed.indexOf("*") !== -1 ||
          trimmed.indexOf("@") !== -1 ||
          trimmed.indexOf("?") !== -1 ||
          trimmed.indexOf("#") !== -1 ||
          trimmed.charAt(0) === "." ||
          trimmed.charAt(trimmed.length - 1) === "."
        ) {
          return {
            ok: false,
            error:
              "Invalid webhook host: enter a bare public DNS hostname without scheme, path, port, wildcard, or credentials.",
          };
        }
        if (notifContainsSecretPattern(raw.trim())) {
          return {
            ok: false,
            error: "Refusing host value that resembles a secret, token, or UUID.",
          };
        }
        if (
          NOTIF_LOOPBACK_HOSTS.has(trimmed) ||
          trimmed === "localhost" ||
          trimmed.indexOf("localhost.") === 0 ||
          NOTIF_METADATA_HOSTS.has(trimmed) ||
          notifLooksLikeIpv4OrNumericHost(trimmed)
        ) {
          return {
            ok: false,
            error: "Refusing loopback, IP literal, metadata, or internal hostname.",
          };
        }
        for (let i = 0; i < NOTIF_INTERNAL_SUFFIXES.length; i += 1) {
          const sfx = NOTIF_INTERNAL_SUFFIXES[i];
          if (trimmed.length >= sfx.length && trimmed.slice(trimmed.length - sfx.length) === sfx) {
            return {
              ok: false,
              error: "Refusing loopback, IP literal, metadata, or internal hostname.",
            };
          }
        }
        const labels = trimmed.split(".");
        if (labels.length < 2) {
          return {
            ok: false,
            error: "Invalid webhook host: expected a fully qualified public DNS hostname.",
          };
        }
        for (let i = 0; i < labels.length; i += 1) {
          if (!NOTIF_DNS_LABEL_RE.test(labels[i])) {
            return {
              ok: false,
              error: "Invalid webhook host: contains illegal DNS label characters.",
            };
          }
        }
        const tld = labels[labels.length - 1];
        if (!NOTIF_DNS_TLD_RE.test(tld)) {
          return {
            ok: false,
            error: "Invalid webhook host: top-level domain must be a valid public DNS label.",
          };
        }
        return { ok: true, host: trimmed };
      }

      function notifParseIntRange(raw, label, min, max) {
        const trimmed = raw !== undefined && raw !== null ? String(raw).trim() : "";
        if (!trimmed || !/^-?\\d+$/.test(trimmed)) {
          return {
            ok: false,
            error: "Invalid " + label + ": expected integer " + String(min) + ".." + String(max) + ".",
          };
        }
        const num = Number(trimmed);
        if (!Number.isInteger(num) || num < min || num > max) {
          return {
            ok: false,
            error: "Invalid " + label + ": expected integer " + String(min) + ".." + String(max) + ".",
          };
        }
        return { ok: true, value: num };
      }

      function notifFormatTimestamp(raw) {
        if (typeof raw !== "string" || !raw.trim()) return "—";
        const trimmed = raw.trim();
        if (trimmed.length >= 19 && trimmed.charAt(10) === "T") {
          return trimmed.slice(0, 10) + " " + trimmed.slice(11, 19) + "Z";
        }
        return notifScrubText(trimmed) || "—";
      }

      function notifSetActionOut(msg) {
        const out = document.getElementById("notifications-action-out");
        if (!out) return;
        const clean = notifScrubText(msg);
        if (!clean) {
          out.textContent = "";
          out.style.display = "none";
          return;
        }
        out.textContent = clean;
        out.style.display = "block";
      }

      function abortActiveLoad() {
        if (activeLoadAbort) {
          try {
            activeLoadAbort.abort();
          } catch {}
          activeLoadAbort = null;
        }
      }

      function abortAllActions() {
        activeActionAborts.forEach((ctrl) => {
          try {
            ctrl.abort();
          } catch {}
        });
        activeActionAborts.clear();
      }

      async function notifFetchJson(url, init, includeAdmin) {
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

      /**
       * Sanitizes an incoming rule strictly to its zero-secret safe projection.
       * NEVER reads or retains any raw webhook URL property.
       */
      function sanitizeIncomingRule(item) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return null;
        const checkedId = notifValidateRuleId(item.id);
        if (!checkedId.ok) return null;
        const channel = item.channel === "webhook" ? "webhook" : item.channel === "macos" ? "macos" : "";
        if (!channel) return null;

        const rawEvents = Array.isArray(item.events) ? item.events : [];
        const events = [];
        const seenEv = new Set();
        for (let i = 0; i < rawEvents.length; i += 1) {
          const ev = rawEvents[i];
          if (typeof ev === "string" && NOTIF_EVENT_SET.has(ev) && !seenEv.has(ev)) {
            seenEv.add(ev);
            events.push(ev);
          }
        }
        if (events.length === 0) return null;

        const minSeverity =
          typeof item.minSeverity === "string" && NOTIF_VALID_SEVERITIES.has(item.minSeverity)
            ? item.minSeverity
            : "warning";

        const rule = {
          id: checkedId.id,
          enabled: item.enabled === true,
          channel,
          events,
          minSeverity,
        };

        if (
          typeof item.cooldownMinutes === "number" &&
          Number.isInteger(item.cooldownMinutes) &&
          item.cooldownMinutes >= NOTIF_MIN_COOLDOWN &&
          item.cooldownMinutes <= NOTIF_MAX_COOLDOWN
        ) {
          rule.cooldownMinutes = item.cooldownMinutes;
        }
        if (typeof item.label === "string") {
          const cleanLabel = notifScrubText(item.label).slice(0, 120);
          if (cleanLabel) rule.label = cleanLabel;
        }
        if (channel === "webhook") {
          rule.maskedWebhookUrl = notifSafeMaskedUrl(item.maskedWebhookUrl);
          rule.webhookFormat =
            typeof item.webhookFormat === "string" && NOTIF_VALID_FORMATS.has(item.webhookFormat)
              ? item.webhookFormat
              : "headrace_v1";
        }
        return rule;
      }

      /**
       * Serializes a safe rule for PUT /api/notifications.
       * Carries maskedWebhookUrl (NEVER a raw webhook URL) on existing webhook rules
       * so server-side resolvePreservedWebhookUrl keeps the secret intact.
       */
      function serializeRuleForPut(rule) {
        const out = {
          id: rule.id,
          enabled: Boolean(rule.enabled),
          channel: rule.channel,
          events: rule.events.slice(),
          minSeverity: rule.minSeverity,
        };
        if (typeof rule.cooldownMinutes === "number") {
          out.cooldownMinutes = rule.cooldownMinutes;
        }
        if (typeof rule.label === "string" && rule.label) {
          out.label = rule.label;
        }
        if (rule.channel === "webhook") {
          if (typeof rule.maskedWebhookUrl === "string" && rule.maskedWebhookUrl) {
            out.maskedWebhookUrl = rule.maskedWebhookUrl;
          }
          if (typeof rule.webhookFormat === "string" && rule.webhookFormat) {
            out.webhookFormat = rule.webhookFormat;
          }
        }
        return out;
      }

      function serializeRulesForPut(rules) {
        const out = [];
        for (let i = 0; i < rules.length; i += 1) {
          out.push(serializeRuleForPut(rules[i]));
        }
        return out;
      }

      function setSettingsControlsDisabled(locked) {
        const settingsControlIds = [
          "notif-global-enabled",
          "notif-rate-limit",
          "notif-default-cooldown",
          "notif-quiet-enabled",
          "notif-quiet-start",
          "notif-quiet-end",
          "notif-quiet-bypass-critical",
          "notif-host-input",
          "notif-host-add-btn",
          "notif-save-settings-btn",
          "notif-new-id",
          "notif-new-label",
          "notif-new-severity",
          "notif-new-cooldown",
          "notif-add-macos-btn",
        ];
        for (let i = 0; i < settingsControlIds.length; i += 1) {
          const el = document.getElementById(settingsControlIds[i]);
          if (el) el.disabled = locked;
        }
        for (let i = 0; i < NOTIF_EVENT_KINDS.length; i += 1) {
          const cb = document.getElementById("notif-event-" + NOTIF_EVENT_KINDS[i]);
          if (cb) cb.disabled = locked;
        }
      }

      function syncAdminState() {
        const editable = notifCanMutate();
        const note = document.getElementById("notifications-admin-note");
        if (note) {
          if (!editable) {
            const mode = typeof poolAdminMode === "string" ? poolAdminMode : "cli_only";
            note.textContent =
              mode === "cli_only"
                ? "Read-only (cli_only): start gateway with --admin-token-file or manage rules via 'headrace notify ...' in CLI."
                : "Read-only: unlock X-Headrace-Admin-Token in Reservoir Pool controls above to edit notification settings, manage rules, or run tests.";
            note.style.display = "block";
          } else {
            note.textContent = "";
            note.style.display = "none";
          }
        }

        const settingsLocked = !editable || configMutationBusy;
        setSettingsControlsDisabled(settingsLocked);

        for (let i = 0; i < hostRemoveButtons.length; i += 1) {
          hostRemoveButtons[i].disabled = settingsLocked;
        }

        for (let i = 0; i < ruleActionControls.length; i += 1) {
          const entry = ruleActionControls[i];
          const ruleBusy = busyRuleIds.has(entry.id);
          const mutateLocked = !editable || configMutationBusy || ruleBusy;
          const testLocked = !editable || ruleBusy;
          if (entry.toggleBtn) entry.toggleBtn.disabled = mutateLocked;
          if (entry.dryRunBtn) entry.dryRunBtn.disabled = testLocked;
          if (entry.liveTestBtn) entry.liveTestBtn.disabled = testLocked;
          if (entry.deleteBtn) entry.deleteBtn.disabled = mutateLocked;
        }
      }

      function renderAllowedHostsList() {
        const listEl = document.getElementById("notif-hosts-list");
        hostRemoveButtons = [];
        if (!listEl || typeof listEl.replaceChildren !== "function") return;
        listEl.replaceChildren();

        if (draftAllowedHosts.length === 0) {
          listEl.append(
            notifEl(
              "span",
              "acc-sub",
              "No public webhook hosts allowlisted yet (loopback test receivers do not require allowlisting).",
            ),
          );
          syncAdminState();
          return;
        }

        const locked = !notifCanMutate() || configMutationBusy;
        for (let i = 0; i < draftAllowedHosts.length; i += 1) {
          const host = draftAllowedHosts[i];
          const chip = notifEl("span", "notif-host-chip");
          chip.append(notifEl("span", "", host));
          const rmBtn = notifEl("button", "danger small", "Remove");
          rmBtn.type = "button";
          rmBtn.setAttribute("data-notif-action", "remove-host");
          rmBtn.setAttribute("data-notif-host", host);
          rmBtn.disabled = locked;
          rmBtn.addEventListener("click", () => {
            removeAllowedHost(host);
          });
          hostRemoveButtons.push(rmBtn);
          chip.append(rmBtn);
          listEl.append(chip);
        }
        syncAdminState();
      }

      function syncSettingsFormFromConfig() {
        const cfg = latestConfig || {
          enabled: false,
          rateLimitPerMinute: NOTIF_DEFAULT_RATE,
          defaultCooldownMinutes: NOTIF_DEFAULT_COOLDOWN,
          allowedWebhookHosts: [],
        };
        const globalEnEl = document.getElementById("notif-global-enabled");
        if (globalEnEl) globalEnEl.checked = cfg.enabled === true;

        const rateEl = document.getElementById("notif-rate-limit");
        if (rateEl) {
          rateEl.value = String(
            typeof cfg.rateLimitPerMinute === "number"
              ? cfg.rateLimitPerMinute
              : NOTIF_DEFAULT_RATE,
          );
        }

        const cdEl = document.getElementById("notif-default-cooldown");
        if (cdEl) {
          cdEl.value = String(
            typeof cfg.defaultCooldownMinutes === "number"
              ? cfg.defaultCooldownMinutes
              : NOTIF_DEFAULT_COOLDOWN,
          );
        }

        const q = cfg.quietHoursUtc && typeof cfg.quietHoursUtc === "object" ? cfg.quietHoursUtc : null;
        const qEnEl = document.getElementById("notif-quiet-enabled");
        if (qEnEl) qEnEl.checked = Boolean(q && q.enabled === true);
        const qStartEl = document.getElementById("notif-quiet-start");
        if (qStartEl) {
          qStartEl.value = String(
            q && typeof q.startHour === "number" && Number.isInteger(q.startHour) ? q.startHour : 22,
          );
        }
        const qEndEl = document.getElementById("notif-quiet-end");
        if (qEndEl) {
          qEndEl.value = String(
            q && typeof q.endHour === "number" && Number.isInteger(q.endHour) ? q.endHour : 7,
          );
        }
        const qBypassEl = document.getElementById("notif-quiet-bypass-critical");
        if (qBypassEl) {
          qBypassEl.checked = q && typeof q.bypassCritical === "boolean" ? q.bypassCritical : true;
        }

        draftAllowedHosts = Array.isArray(cfg.allowedWebhookHosts)
          ? cfg.allowedWebhookHosts.slice()
          : [];
        renderAllowedHostsList();
      }

      function renderKpisAndBadge() {
        const badge = document.getElementById("notifications-status-badge");
        const kpisEl = document.getElementById("notifications-kpis");
        if (kpisEl && typeof kpisEl.replaceChildren === "function") {
          kpisEl.replaceChildren();
        }

        const cfg = latestConfig;
        const sum = latestSummary;
        if (!cfg && !sum) {
          if (badge) {
            badge.className = "badge muted-badge";
            badge.textContent = "unavailable";
          }
          return;
        }

        const enabled = sum ? sum.enabled === true : Boolean(cfg && cfg.enabled === true);
        let enabledCount = 0;
        for (let i = 0; i < latestRules.length; i += 1) {
          if (latestRules[i].enabled) enabledCount += 1;
        }
        const ruleCount =
          sum && typeof sum.ruleCount === "number" && Number.isFinite(sum.ruleCount)
            ? Math.max(0, Math.floor(sum.ruleCount))
            : latestRules.length;
        const enabledRuleCount =
          sum && typeof sum.enabledRuleCount === "number" && Number.isFinite(sum.enabledRuleCount)
            ? Math.max(0, Math.floor(sum.enabledRuleCount))
            : enabledCount;
        const sent24h =
          sum && typeof sum.sent24h === "number" && Number.isFinite(sum.sent24h)
            ? Math.max(0, Math.floor(sum.sent24h))
            : 0;
        const suppressed24h =
          sum && typeof sum.suppressed24h === "number" && Number.isFinite(sum.suppressed24h)
            ? Math.max(0, Math.floor(sum.suppressed24h))
            : 0;
        const failed24h =
          sum && typeof sum.failed24h === "number" && Number.isFinite(sum.failed24h)
            ? Math.max(0, Math.floor(sum.failed24h))
            : 0;
        const legacyEnvActive = Boolean(sum && sum.legacyEnvActive === true);

        if (badge) {
          if (enabled) {
            badge.className = failed24h > 0 ? "badge critical" : "badge healthy";
            badge.textContent =
              "enabled · " + String(enabledRuleCount) + "/" + String(ruleCount) + " rules";
          } else {
            badge.className = "badge muted-badge";
            badge.textContent = "disabled · " + String(ruleCount) + " rules";
          }
        }

        if (!kpisEl) return;
        const rateLimit =
          cfg && typeof cfg.rateLimitPerMinute === "number"
            ? cfg.rateLimitPerMinute
            : NOTIF_DEFAULT_RATE;
        const defaultCd =
          cfg && typeof cfg.defaultCooldownMinutes === "number"
            ? cfg.defaultCooldownMinutes
            : NOTIF_DEFAULT_COOLDOWN;
        const statusSub =
          String(rateLimit) +
          "/min · " +
          String(defaultCd) +
          "m cooldown" +
          (legacyEnvActive ? " · legacy env active" : "");

        const cards = [
          ["Status", enabled ? "ENABLED" : "DISABLED", enabled ? "good" : "", statusSub],
          [
            "Enabled Rules",
            String(enabledRuleCount) + " / " + String(ruleCount),
            enabledRuleCount > 0 ? "good" : "",
            "max " + String(NOTIF_MAX_RULES) + " rules",
          ],
          ["Sent (24h)", String(sent24h), sent24h > 0 ? "good" : "", "delivered receipts"],
          [
            "Suppressed (24h)",
            String(suppressed24h),
            suppressed24h > 0 ? "warn" : "",
            "cooldown / quiet / rate",
          ],
          [
            "Failed (24h)",
            String(failed24h),
            failed24h > 0 ? "bad" : "good",
            failed24h > 0 ? "check recent deliveries" : "zero delivery failures",
          ],
        ];

        for (let i = 0; i < cards.length; i += 1) {
          const box = notifEl("div", "notif-kpi");
          box.append(
            notifEl("div", "notif-kpi-label", cards[i][0]),
            notifEl("div", cards[i][2] ? "notif-kpi-val " + cards[i][2] : "notif-kpi-val", cards[i][1]),
            notifEl("div", "notif-kpi-sub", cards[i][3]),
          );
          kpisEl.append(box);
        }
      }

      function renderRulesTable(errorText) {
        const wrap = document.getElementById("notifications-rules-wrap");
        ruleActionControls = [];
        if (!wrap || typeof wrap.replaceChildren !== "function") return;
        wrap.replaceChildren();

        if (errorText) {
          wrap.append(notifEl("div", "acc-sub", notifScrubText(errorText)));
          syncAdminState();
          return;
        }

        if (latestRules.length === 0) {
          wrap.append(
            notifEl(
              "div",
              "acc-sub",
              "No notification rules configured yet. Add a macOS rule below or add a webhook rule via 'headrace notify add'.",
            ),
          );
          syncAdminState();
          return;
        }

        const table = notifEl("table", "notif-table");
        const thead = document.createElement("thead");
        const headRow = document.createElement("tr");
        const cols = ["Rule", "Channel & Target", "Events & Severity", "Cooldown", "State", "Actions"];
        for (let i = 0; i < cols.length; i += 1) {
          headRow.append(notifEl("th", "", cols[i]));
        }
        thead.append(headRow);
        table.append(thead);

        const tbody = document.createElement("tbody");
        const editable = notifCanMutate();
        const defaultCd =
          latestConfig && typeof latestConfig.defaultCooldownMinutes === "number"
            ? latestConfig.defaultCooldownMinutes
            : NOTIF_DEFAULT_COOLDOWN;

        for (let i = 0; i < latestRules.length; i += 1) {
          const rule = latestRules[i];
          const tr = document.createElement("tr");

          // Rule ID + label
          const tdRule = document.createElement("td");
          tdRule.append(notifEl("div", "notif-id-main", rule.id));
          if (rule.label) {
            tdRule.append(notifEl("div", "notif-sub", rule.label));
          }
          tr.append(tdRule);

          // Channel & Target (ONLY maskedWebhookUrl + webhookFormat for webhooks!)
          const tdTarget = document.createElement("td");
          const chRow = notifEl("div", "notif-pill-row");
          chRow.append(
            notifEl(
              "span",
              rule.channel === "webhook" ? "badge memory" : "badge family",
              rule.channel,
            ),
          );
          if (rule.channel === "webhook" && rule.webhookFormat) {
            chRow.append(notifEl("span", "badge muted-badge", rule.webhookFormat));
          }
          tdTarget.append(chRow);
          tdTarget.append(
            notifEl(
              "div",
              "notif-sub",
              rule.channel === "webhook"
                ? notifSafeMaskedUrl(rule.maskedWebhookUrl)
                : "macOS Notification Center",
            ),
          );
          tr.append(tdTarget);

          // Events & Severity
          const tdEvents = document.createElement("td");
          const sevCls =
            rule.minSeverity === "critical"
              ? "badge throttled"
              : rule.minSeverity === "warning"
                ? "badge critical"
                : "badge family";
          const evMeta = notifEl("div", "notif-pill-row");
          evMeta.append(notifEl("span", sevCls, "min: " + rule.minSeverity));
          tdEvents.append(evMeta);
          tdEvents.append(notifEl("div", "notif-sub", rule.events.join(", ")));
          tr.append(tdEvents);

          // Cooldown
          tr.append(
            notifEl(
              "td",
              "",
              typeof rule.cooldownMinutes === "number"
                ? String(rule.cooldownMinutes) + "m"
                : "default (" + String(defaultCd) + "m)",
            ),
          );

          // State
          const tdState = document.createElement("td");
          tdState.append(
            notifEl(
              "span",
              rule.enabled ? "badge healthy" : "badge muted-badge",
              rule.enabled ? "ENABLED" : "DISABLED",
            ),
          );
          tr.append(tdState);

          // Actions
          const tdActions = document.createElement("td");
          const actWrap = notifEl("div", "notif-actions");
          const ruleBusy = busyRuleIds.has(rule.id);

          const toggleBtn = notifEl("button", "secondary small", rule.enabled ? "Disable" : "Enable");
          toggleBtn.type = "button";
          toggleBtn.setAttribute("data-notif-action", "toggle");
          toggleBtn.setAttribute("data-notif-rule-id", rule.id);
          toggleBtn.disabled = !editable || configMutationBusy || ruleBusy;
          toggleBtn.addEventListener("click", () => {
            void toggleRuleEnabled(rule);
          });

          const dryRunBtn = notifEl("button", "secondary small", "Dry-Run");
          dryRunBtn.type = "button";
          dryRunBtn.setAttribute("data-notif-action", "test-dry");
          dryRunBtn.setAttribute("data-notif-rule-id", rule.id);
          dryRunBtn.disabled = !editable || ruleBusy;
          dryRunBtn.addEventListener("click", () => {
            void testRuleUi(rule, true);
          });

          const liveTestBtn = notifEl("button", "small", "Live Test");
          liveTestBtn.type = "button";
          liveTestBtn.setAttribute("data-notif-action", "test-live");
          liveTestBtn.setAttribute("data-notif-rule-id", rule.id);
          liveTestBtn.disabled = !editable || ruleBusy;
          liveTestBtn.addEventListener("click", () => {
            void testRuleUi(rule, false);
          });

          const deleteBtn = notifEl("button", "danger small", "Delete");
          deleteBtn.type = "button";
          deleteBtn.setAttribute("data-notif-action", "delete");
          deleteBtn.setAttribute("data-notif-rule-id", rule.id);
          deleteBtn.disabled = !editable || configMutationBusy || ruleBusy;
          deleteBtn.addEventListener("click", () => {
            void deleteRuleUi(rule);
          });

          ruleActionControls.push({
            id: rule.id,
            toggleBtn,
            dryRunBtn,
            liveTestBtn,
            deleteBtn,
          });
          actWrap.append(toggleBtn, dryRunBtn, liveTestBtn, deleteBtn);
          tdActions.append(actWrap);
          tr.append(tdActions);

          tbody.append(tr);
        }

        table.append(tbody);
        wrap.append(table);
        syncAdminState();
      }

      function renderDeliveriesTable(errorText) {
        const wrap = document.getElementById("notifications-deliveries-wrap");
        if (!wrap || typeof wrap.replaceChildren !== "function") return;
        wrap.replaceChildren();

        if (errorText) {
          wrap.append(notifEl("div", "acc-sub", notifScrubText(errorText)));
          return;
        }

        if (latestDeliveries.length === 0) {
          wrap.append(notifEl("div", "acc-sub", "No notification deliveries recorded yet."));
          return;
        }

        const table = notifEl("table", "notif-table");
        const thead = document.createElement("thead");
        const headRow = document.createElement("tr");
        const cols = ["Time", "Rule", "Channel", "Event", "Severity", "Outcome", "Detail"];
        for (let i = 0; i < cols.length; i += 1) {
          headRow.append(notifEl("th", "", cols[i]));
        }
        thead.append(headRow);
        table.append(thead);

        const tbody = document.createElement("tbody");
        for (let i = 0; i < latestDeliveries.length; i += 1) {
          const d = latestDeliveries[i];
          if (!d || typeof d !== "object") continue;

          const tr = document.createElement("tr");
          tr.append(notifEl("td", "", notifFormatTimestamp(d.timestamp)));
          tr.append(notifEl("td", "", notifScrubText(String(d.ruleId || "unknown"))));
          tr.append(notifEl("td", "", d.channel === "webhook" ? "webhook" : "macos"));
          tr.append(notifEl("td", "", notifScrubText(String(d.eventType || "test"))));

          const sev = typeof d.severity === "string" && NOTIF_VALID_SEVERITIES.has(d.severity)
            ? d.severity
            : "info";
          const sevCls =
            sev === "critical"
              ? "badge throttled"
              : sev === "warning"
                ? "badge critical"
                : "badge family";
          const tdSev = document.createElement("td");
          tdSev.append(notifEl("span", sevCls, sev));
          tr.append(tdSev);

          const outcome = typeof d.outcome === "string" ? d.outcome : "unknown";
          let outCls = "badge muted-badge";
          if (outcome === "sent") outCls = "badge healthy";
          else if (outcome === "dry_run") outCls = "badge family";
          else if (outcome.indexOf("suppressed_") === 0) outCls = "badge critical";
          else if (outcome === "failed") outCls = "badge throttled";
          const tdOut = document.createElement("td");
          tdOut.append(notifEl("span", outCls, notifScrubText(outcome)));
          tr.append(tdOut);

          const detailParts = [];
          if (typeof d.reason === "string" && d.reason.trim()) {
            detailParts.push(notifScrubText(d.reason));
          } else if (typeof d.title === "string" && d.title.trim()) {
            detailParts.push(notifScrubText(d.title));
          }
          if (typeof d.maskedWebhookUrl === "string" && d.maskedWebhookUrl.trim()) {
            detailParts.push(notifSafeMaskedUrl(d.maskedWebhookUrl));
          }
          if (typeof d.httpStatus === "number" && Number.isInteger(d.httpStatus)) {
            detailParts.push("HTTP " + String(d.httpStatus));
          }
          tr.append(notifEl("td", "", detailParts.join(" · ") || "—"));

          tbody.append(tr);
        }

        table.append(tbody);
        wrap.append(table);
      }

      function applyNotificationsPayload(data, opts) {
        const syncSettings = !(opts && opts.syncSettingsInputs === false);
        const rawCfg =
          data && typeof data === "object" && data.config && typeof data.config === "object"
            ? data.config
            : null;
        const rawSum =
          data && typeof data === "object" && data.summary && typeof data.summary === "object"
            ? data.summary
            : null;

        if (rawCfg) {
          const cleanHosts = [];
          const seenHosts = new Set();
          if (Array.isArray(rawCfg.allowedWebhookHosts)) {
            for (let i = 0; i < rawCfg.allowedWebhookHosts.length; i += 1) {
              const checkedHost = notifValidateAllowedHost(rawCfg.allowedWebhookHosts[i]);
              if (checkedHost.ok && !seenHosts.has(checkedHost.host)) {
                seenHosts.add(checkedHost.host);
                cleanHosts.push(checkedHost.host);
              }
              if (cleanHosts.length >= NOTIF_MAX_HOSTS) break;
            }
          }

          const cleanRules = [];
          const seenRuleIds = new Set();
          if (Array.isArray(rawCfg.rules)) {
            for (let i = 0; i < rawCfg.rules.length; i += 1) {
              const sanitized = sanitizeIncomingRule(rawCfg.rules[i]);
              if (sanitized && !seenRuleIds.has(sanitized.id)) {
                seenRuleIds.add(sanitized.id);
                cleanRules.push(sanitized);
              }
              if (cleanRules.length >= NOTIF_MAX_RULES) break;
            }
          }

          const quietObj =
            rawCfg.quietHoursUtc && typeof rawCfg.quietHoursUtc === "object"
              ? {
                  enabled: rawCfg.quietHoursUtc.enabled === true,
                  startHour:
                    typeof rawCfg.quietHoursUtc.startHour === "number" &&
                    Number.isInteger(rawCfg.quietHoursUtc.startHour) &&
                    rawCfg.quietHoursUtc.startHour >= 0 &&
                    rawCfg.quietHoursUtc.startHour <= 23
                      ? rawCfg.quietHoursUtc.startHour
                      : 22,
                  endHour:
                    typeof rawCfg.quietHoursUtc.endHour === "number" &&
                    Number.isInteger(rawCfg.quietHoursUtc.endHour) &&
                    rawCfg.quietHoursUtc.endHour >= 0 &&
                    rawCfg.quietHoursUtc.endHour <= 23
                      ? rawCfg.quietHoursUtc.endHour
                      : 7,
                  bypassCritical:
                    typeof rawCfg.quietHoursUtc.bypassCritical === "boolean"
                      ? rawCfg.quietHoursUtc.bypassCritical
                      : true,
                }
              : undefined;

          latestConfig = {
            schemaVersion: 1,
            enabled: rawCfg.enabled === true,
            rateLimitPerMinute:
              typeof rawCfg.rateLimitPerMinute === "number" &&
              Number.isInteger(rawCfg.rateLimitPerMinute) &&
              rawCfg.rateLimitPerMinute >= NOTIF_MIN_RATE &&
              rawCfg.rateLimitPerMinute <= NOTIF_MAX_RATE
                ? rawCfg.rateLimitPerMinute
                : NOTIF_DEFAULT_RATE,
            defaultCooldownMinutes:
              typeof rawCfg.defaultCooldownMinutes === "number" &&
              Number.isInteger(rawCfg.defaultCooldownMinutes) &&
              rawCfg.defaultCooldownMinutes >= NOTIF_MIN_COOLDOWN &&
              rawCfg.defaultCooldownMinutes <= NOTIF_MAX_COOLDOWN
                ? rawCfg.defaultCooldownMinutes
                : NOTIF_DEFAULT_COOLDOWN,
            quietHoursUtc: quietObj,
            allowedWebhookHosts: cleanHosts,
          };
          latestRules = cleanRules;
          hasLoadedConfig = true;
        }

        if (rawSum) {
          latestSummary = rawSum;
        } else if (rawCfg && latestSummary) {
          let enabledCount = 0;
          for (let i = 0; i < latestRules.length; i += 1) {
            if (latestRules[i].enabled) enabledCount += 1;
          }
          latestSummary = Object.assign({}, latestSummary, {
            enabled: latestConfig.enabled,
            ruleCount: latestRules.length,
            enabledRuleCount: enabledCount,
          });
        }
        if (data && typeof data === "object" && Array.isArray(data.recentDeliveries)) {
          latestDeliveries = data.recentDeliveries.slice(0, 50);
        }

        renderKpisAndBadge();
        if (syncSettings && rawCfg) {
          syncSettingsFormFromConfig();
        }
        renderRulesTable("");
        renderDeliveriesTable("");
      }

      async function loadNotifications(opts) {
        const preserveActionOut = Boolean(opts && opts.preserveActionOut);
        const syncSettingsInputs = !(opts && opts.syncSettingsInputs === false);
        const reqSeq = (loadSeq += 1);
        const reqNotifSession = notifSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;

        abortActiveLoad();
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeLoadAbort = controller;
        const fetchInit = controller ? { signal: controller.signal } : {};

        try {
          const res = await notifFetchJson("/api/notifications", fetchInit, false);

          if (reqSeq !== loadSeq || reqNotifSession !== notifSessionSeq) return false;
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }

          if (!res.ok || !res.data || typeof res.data !== "object") {
            const errMsg =
              "Notifications unavailable (" +
              String(res.error || "HTTP " + String(res.status || 0)) +
              ").";
            latestConfig = null;
            latestSummary = null;
            latestRules = [];
            latestDeliveries = [];
            hasLoadedConfig = false;
            renderKpisAndBadge();
            renderRulesTable(errMsg);
            renderDeliveriesTable("Recent deliveries unavailable.");
            if (!preserveActionOut) {
              notifSetActionOut(errMsg);
            }
            return false;
          }

          if (!preserveActionOut) {
            notifSetActionOut("");
          }
          applyNotificationsPayload(res.data, { syncSettingsInputs });
          return true;
        } finally {
          if (activeLoadAbort === controller) {
            activeLoadAbort = null;
          }
        }
      }

      function addAllowedHostFromInput() {
        if (!notifCanMutate()) {
          syncAdminState();
          notifSetActionOut("Admin authorization required to edit allowed webhook hosts.");
          return false;
        }
        if (configMutationBusy) return false;

        const inputEl = document.getElementById("notif-host-input");
        const raw = inputEl && typeof inputEl.value === "string" ? inputEl.value : "";
        const checked = notifValidateAllowedHost(raw);
        if (!checked.ok) {
          notifSetActionOut(checked.error);
          return false;
        }
        if (draftAllowedHosts.indexOf(checked.host) !== -1) {
          notifSetActionOut("Host '" + checked.host + "' is already in the allowlist.");
          return false;
        }
        if (draftAllowedHosts.length >= NOTIF_MAX_HOSTS) {
          notifSetActionOut(
            "Maximum of " + String(NOTIF_MAX_HOSTS) + " allowed webhook hosts reached.",
          );
          return false;
        }

        draftAllowedHosts.push(checked.host);
        if (inputEl) inputEl.value = "";
        renderAllowedHostsList();
        notifSetActionOut(
          "Added host '" + checked.host + "' to draft allowlist. Click Save Settings to apply.",
        );
        return true;
      }

      function removeAllowedHost(host) {
        if (!notifCanMutate()) {
          syncAdminState();
          notifSetActionOut("Admin authorization required to edit allowed webhook hosts.");
          return false;
        }
        if (configMutationBusy) return false;
        const next = [];
        for (let i = 0; i < draftAllowedHosts.length; i += 1) {
          if (draftAllowedHosts[i] !== host) next.push(draftAllowedHosts[i]);
        }
        if (next.length === draftAllowedHosts.length) return false;
        draftAllowedHosts = next;
        renderAllowedHostsList();
        notifSetActionOut(
          "Removed host '" + host + "' from draft allowlist. Click Save Settings to apply.",
        );
        return true;
      }

      async function saveNotificationsSettings() {
        if (!notifCanMutate()) {
          syncAdminState();
          notifSetActionOut("Admin authorization required to save notification settings.");
          return false;
        }
        if (configMutationBusy) return false;
        if (!hasLoadedConfig) {
          notifSetActionOut(
            "Load current notification settings first (click Refresh) before saving settings.",
          );
          return false;
        }

        const globalEnEl = document.getElementById("notif-global-enabled");
        const rateEl = document.getElementById("notif-rate-limit");
        const cdEl = document.getElementById("notif-default-cooldown");
        const qEnEl = document.getElementById("notif-quiet-enabled");
        const qStartEl = document.getElementById("notif-quiet-start");
        const qEndEl = document.getElementById("notif-quiet-end");
        const qBypassEl = document.getElementById("notif-quiet-bypass-critical");

        const rateParsed = notifParseIntRange(
          rateEl ? rateEl.value : "",
          "rate limit",
          NOTIF_MIN_RATE,
          NOTIF_MAX_RATE,
        );
        if (!rateParsed.ok) {
          notifSetActionOut(rateParsed.error);
          return false;
        }
        const cdParsed = notifParseIntRange(
          cdEl ? cdEl.value : "",
          "default cooldown",
          NOTIF_MIN_COOLDOWN,
          NOTIF_MAX_COOLDOWN,
        );
        if (!cdParsed.ok) {
          notifSetActionOut(cdParsed.error);
          return false;
        }
        const qStartParsed = notifParseIntRange(
          qStartEl ? qStartEl.value : "22",
          "quiet start hour",
          0,
          23,
        );
        if (!qStartParsed.ok) {
          notifSetActionOut(qStartParsed.error);
          return false;
        }
        const qEndParsed = notifParseIntRange(
          qEndEl ? qEndEl.value : "7",
          "quiet end hour",
          0,
          23,
        );
        if (!qEndParsed.ok) {
          notifSetActionOut(qEndParsed.error);
          return false;
        }

        const validatedHosts = [];
        for (let i = 0; i < draftAllowedHosts.length; i += 1) {
          const checked = notifValidateAllowedHost(draftAllowedHosts[i]);
          if (!checked.ok) {
            notifSetActionOut(checked.error);
            return false;
          }
          if (validatedHosts.indexOf(checked.host) === -1) {
            validatedHosts.push(checked.host);
          }
        }

        const enabled = Boolean(globalEnEl && globalEnEl.checked);
        const quietEnabled = Boolean(qEnEl && qEnEl.checked);
        const quietBypass = qBypassEl ? Boolean(qBypassEl.checked) : true;

        const payload = {
          mode: "merge",
          enabled,
          rateLimitPerMinute: rateParsed.value,
          defaultCooldownMinutes: cdParsed.value,
          quietHoursUtc: {
            enabled: quietEnabled,
            startHour: qStartParsed.value,
            endHour: qEndParsed.value,
            bypassCritical: quietBypass,
          },
          allowedWebhookHosts: validatedHosts,
        };

        const reqActionSeq = (actionSeq += 1);
        const reqNotifSession = notifSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        loadSeq += 1;
        abortActiveLoad();

        const controller = typeof AbortController === "function" ? new AbortController() : null;
        if (controller) activeActionAborts.add(controller);

        configMutationBusy = true;
        syncAdminState();
        try {
          const res = await notifFetchJson(
            "/api/notifications",
            {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
              ...(controller ? { signal: controller.signal } : {}),
            },
            true,
          );

          if (reqNotifSession !== notifSessionSeq) return false;
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }
          if (res.status === 403) {
            if (reqActionSeq === actionSeq) {
              notifSetActionOut(res.error || "Admin authorization required (HTTP 403).");
            }
            syncAdminState();
            return false;
          }
          if (!res.ok) {
            if (reqActionSeq === actionSeq) {
              notifSetActionOut(
                res.error ||
                  "Failed to save notification settings (HTTP " + String(res.status || 0) + ").",
              );
            }
            return false;
          }

          if (res.data && typeof res.data === "object") {
            applyNotificationsPayload(res.data, { syncSettingsInputs: true });
          }
          if (reqActionSeq === actionSeq) {
            notifSetActionOut(
              "Saved notification settings (" +
                (enabled ? "enabled" : "disabled") +
                ", " +
                String(rateParsed.value) +
                "/min, " +
                String(cdParsed.value) +
                "m cooldown, " +
                String(validatedHosts.length) +
                " allowlisted host(s)).",
            );
          }
          await loadNotifications({ preserveActionOut: true, syncSettingsInputs: true });
          return true;
        } finally {
          if (controller) activeActionAborts.delete(controller);
          if (
            reqNotifSession === notifSessionSeq &&
            (typeof sessionSeq !== "number" || reqSession === sessionSeq)
          ) {
            configMutationBusy = false;
            syncAdminState();
          }
        }
      }

      async function toggleRuleEnabled(rule) {
        if (!rule || typeof rule !== "object") return false;
        const checkedId = notifValidateRuleId(rule.id);
        if (!checkedId.ok) return false;
        const id = checkedId.id;

        if (!notifCanMutate()) {
          syncAdminState();
          notifSetActionOut("Admin authorization required to toggle rule '" + id + "'.");
          return false;
        }
        if (configMutationBusy || busyRuleIds.has(id)) return false;

        const nextEnabled = !(rule.enabled === true);
        const nextRules = [];
        let found = false;
        for (let i = 0; i < latestRules.length; i += 1) {
          const item = latestRules[i];
          if (item.id === id) {
            found = true;
            nextRules.push(serializeRuleForPut(Object.assign({}, item, { enabled: nextEnabled })));
          } else {
            nextRules.push(serializeRuleForPut(item));
          }
        }
        if (!found) return false;

        const reqActionSeq = (actionSeq += 1);
        const reqNotifSession = notifSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        loadSeq += 1;
        abortActiveLoad();

        const controller = typeof AbortController === "function" ? new AbortController() : null;
        if (controller) activeActionAborts.add(controller);

        configMutationBusy = true;
        busyRuleIds.add(id);
        syncAdminState();
        try {
          const res = await notifFetchJson(
            "/api/notifications",
            {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ mode: "merge", rules: nextRules }),
              ...(controller ? { signal: controller.signal } : {}),
            },
            true,
          );

          if (reqNotifSession !== notifSessionSeq) return false;
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }
          if (res.status === 403) {
            if (reqActionSeq === actionSeq) {
              notifSetActionOut(res.error || "Admin authorization required (HTTP 403).");
            }
            syncAdminState();
            return false;
          }
          if (!res.ok) {
            if (reqActionSeq === actionSeq) {
              notifSetActionOut(
                res.error ||
                  "Failed to update rule '" + id + "' (HTTP " + String(res.status || 0) + ").",
              );
            }
            return false;
          }

          if (res.data && typeof res.data === "object") {
            applyNotificationsPayload(res.data, { syncSettingsInputs: false });
          }
          if (reqActionSeq === actionSeq) {
            notifSetActionOut(
              "Notification rule '" + id + "' " + (nextEnabled ? "enabled" : "disabled") + ".",
            );
          }
          await loadNotifications({ preserveActionOut: true, syncSettingsInputs: false });
          return true;
        } finally {
          if (controller) activeActionAborts.delete(controller);
          if (
            reqNotifSession === notifSessionSeq &&
            (typeof sessionSeq !== "number" || reqSession === sessionSeq)
          ) {
            busyRuleIds.delete(id);
            configMutationBusy = false;
            syncAdminState();
          }
        }
      }

      async function deleteRuleUi(rule) {
        if (!rule || typeof rule !== "object") return false;
        const checkedId = notifValidateRuleId(rule.id);
        if (!checkedId.ok) return false;
        const id = checkedId.id;

        if (!notifCanMutate()) {
          syncAdminState();
          notifSetActionOut("Admin authorization required to delete rule '" + id + "'.");
          return false;
        }
        if (configMutationBusy || busyRuleIds.has(id)) return false;

        const nextRules = [];
        let found = false;
        for (let i = 0; i < latestRules.length; i += 1) {
          const item = latestRules[i];
          if (item.id === id) {
            found = true;
          } else {
            nextRules.push(serializeRuleForPut(item));
          }
        }
        if (!found) return false;

        const reqActionSeq = (actionSeq += 1);
        const reqNotifSession = notifSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        loadSeq += 1;
        abortActiveLoad();

        const controller = typeof AbortController === "function" ? new AbortController() : null;
        if (controller) activeActionAborts.add(controller);

        configMutationBusy = true;
        busyRuleIds.add(id);
        syncAdminState();
        try {
          const res = await notifFetchJson(
            "/api/notifications",
            {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ mode: "merge", rules: nextRules }),
              ...(controller ? { signal: controller.signal } : {}),
            },
            true,
          );

          if (reqNotifSession !== notifSessionSeq) return false;
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }
          if (res.status === 403) {
            if (reqActionSeq === actionSeq) {
              notifSetActionOut(res.error || "Admin authorization required (HTTP 403).");
            }
            syncAdminState();
            return false;
          }
          if (!res.ok) {
            if (reqActionSeq === actionSeq) {
              notifSetActionOut(
                res.error ||
                  "Failed to delete rule '" + id + "' (HTTP " + String(res.status || 0) + ").",
              );
            }
            return false;
          }

          if (res.data && typeof res.data === "object") {
            applyNotificationsPayload(res.data, { syncSettingsInputs: false });
          }
          if (reqActionSeq === actionSeq) {
            notifSetActionOut("Deleted notification rule '" + id + "'.");
          }
          await loadNotifications({ preserveActionOut: true, syncSettingsInputs: false });
          return true;
        } finally {
          if (controller) activeActionAborts.delete(controller);
          if (
            reqNotifSession === notifSessionSeq &&
            (typeof sessionSeq !== "number" || reqSession === sessionSeq)
          ) {
            busyRuleIds.delete(id);
            configMutationBusy = false;
            syncAdminState();
          }
        }
      }

      async function testRuleUi(rule, dryRun) {
        if (!rule || typeof rule !== "object") return false;
        const checkedId = notifValidateRuleId(rule.id);
        if (!checkedId.ok) return false;
        const id = checkedId.id;

        if (!notifCanMutate()) {
          syncAdminState();
          notifSetActionOut("Admin authorization required to test rule '" + id + "'.");
          return false;
        }
        if (busyRuleIds.has(id)) return false;

        const isDryRun = dryRun === true;
        const reqActionSeq = (actionSeq += 1);
        const reqNotifSession = notifSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;

        const controller = typeof AbortController === "function" ? new AbortController() : null;
        if (controller) activeActionAborts.add(controller);

        busyRuleIds.add(id);
        syncAdminState();
        try {
          const res = await notifFetchJson(
            "/api/notifications/test",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ruleId: id, dryRun: isDryRun }),
              ...(controller ? { signal: controller.signal } : {}),
            },
            true,
          );

          if (reqNotifSession !== notifSessionSeq) return false;
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }
          if (res.status === 403) {
            if (reqActionSeq === actionSeq) {
              notifSetActionOut(res.error || "Admin authorization required (HTTP 403).");
            }
            syncAdminState();
            return false;
          }
          if (!res.ok) {
            if (reqActionSeq === actionSeq) {
              notifSetActionOut(
                res.error ||
                  "Test dispatch failed for '" + id + "' (HTTP " + String(res.status || 0) + ").",
              );
            }
            return false;
          }

          const receipt =
            res.data && typeof res.data === "object" && res.data.receipt && typeof res.data.receipt === "object"
              ? res.data.receipt
              : res.data && typeof res.data === "object" && Array.isArray(res.data.receipts) && res.data.receipts[0]
                ? res.data.receipts[0]
                : null;
          const outcome = receipt && typeof receipt.outcome === "string" ? receipt.outcome : isDryRun ? "dry_run" : "sent";
          const httpStatusNote =
            receipt && typeof receipt.httpStatus === "number"
              ? " (HTTP " + String(receipt.httpStatus) + ")"
              : "";
          const reasonNote =
            receipt && typeof receipt.reason === "string" && receipt.reason.trim()
              ? " — " + receipt.reason
              : "";

          if (reqActionSeq === actionSeq) {
            notifSetActionOut(
              (isDryRun ? "Dry-run test '" : "Live test '") +
                id +
                "': outcome=" +
                outcome +
                httpStatusNote +
                reasonNote,
            );
          }

          if (!isDryRun) {
            await loadNotifications({ preserveActionOut: true, syncSettingsInputs: false });
          }
          return true;
        } finally {
          if (controller) activeActionAborts.delete(controller);
          if (
            reqNotifSession === notifSessionSeq &&
            (typeof sessionSeq !== "number" || reqSession === sessionSeq)
          ) {
            busyRuleIds.delete(id);
            syncAdminState();
          }
        }
      }

      async function addMacOsRuleUi() {
        if (!notifCanMutate()) {
          syncAdminState();
          notifSetActionOut("Admin authorization required to add a notification rule.");
          return false;
        }
        if (configMutationBusy) return false;
        if (!hasLoadedConfig) {
          notifSetActionOut("Load current notification rules first (click Refresh) before adding a rule.");
          return false;
        }

        if (latestRules.length >= NOTIF_MAX_RULES) {
          notifSetActionOut(
            "Maximum of " + String(NOTIF_MAX_RULES) + " notification rules reached.",
          );
          return false;
        }

        const idEl = document.getElementById("notif-new-id");
        const labelEl = document.getElementById("notif-new-label");
        const sevEl = document.getElementById("notif-new-severity");
        const cdEl = document.getElementById("notif-new-cooldown");

        const checkedId = notifValidateRuleId(idEl ? idEl.value : "");
        if (!checkedId.ok) {
          notifSetActionOut(checkedId.error);
          return false;
        }
        for (let i = 0; i < latestRules.length; i += 1) {
          if (latestRules[i].id === checkedId.id) {
            notifSetActionOut("A notification rule with ID '" + checkedId.id + "' already exists.");
            return false;
          }
        }

        const rawLabel = labelEl && typeof labelEl.value === "string" ? labelEl.value.trim() : "";
        if (rawLabel.length > 120) {
          notifSetActionOut("Rule label must be at most 120 characters.");
          return false;
        }
        const cleanLabel = rawLabel ? notifScrubText(rawLabel).slice(0, 120) : "";

        const rawSev = sevEl && typeof sevEl.value === "string" ? sevEl.value.trim() : "warning";
        const minSeverity = NOTIF_VALID_SEVERITIES.has(rawSev) ? rawSev : "warning";

        let cooldownMinutes;
        const rawCd = cdEl && cdEl.value !== undefined ? String(cdEl.value).trim() : "";
        if (rawCd) {
          const cdParsed = notifParseIntRange(
            rawCd,
            "rule cooldown",
            NOTIF_MIN_COOLDOWN,
            NOTIF_MAX_COOLDOWN,
          );
          if (!cdParsed.ok) {
            notifSetActionOut(cdParsed.error);
            return false;
          }
          cooldownMinutes = cdParsed.value;
        }

        const selectedEvents = [];
        for (let i = 0; i < NOTIF_EVENT_KINDS.length; i += 1) {
          const kind = NOTIF_EVENT_KINDS[i];
          const cb = document.getElementById("notif-event-" + kind);
          if (cb && cb.checked === true) {
            selectedEvents.push(kind);
          }
        }
        if (selectedEvents.length === 0) {
          notifSetActionOut("Select at least one notification event kind.");
          return false;
        }

        const newRule = {
          id: checkedId.id,
          enabled: true,
          channel: "macos",
          events: selectedEvents,
          minSeverity,
        };
        if (cooldownMinutes !== undefined) newRule.cooldownMinutes = cooldownMinutes;
        if (cleanLabel) newRule.label = cleanLabel;

        const nextRules = serializeRulesForPut(latestRules);
        nextRules.push(newRule);

        const reqActionSeq = (actionSeq += 1);
        const reqNotifSession = notifSessionSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        loadSeq += 1;
        abortActiveLoad();

        const controller = typeof AbortController === "function" ? new AbortController() : null;
        if (controller) activeActionAborts.add(controller);

        configMutationBusy = true;
        syncAdminState();
        try {
          const res = await notifFetchJson(
            "/api/notifications",
            {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ mode: "merge", rules: nextRules }),
              ...(controller ? { signal: controller.signal } : {}),
            },
            true,
          );

          if (reqNotifSession !== notifSessionSeq) return false;
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return false;
          }
          if (res.status === 403) {
            if (reqActionSeq === actionSeq) {
              notifSetActionOut(res.error || "Admin authorization required (HTTP 403).");
            }
            syncAdminState();
            return false;
          }
          if (!res.ok) {
            if (reqActionSeq === actionSeq) {
              notifSetActionOut(
                res.error ||
                  "Failed to add macOS rule '" +
                    checkedId.id +
                    "' (HTTP " +
                    String(res.status || 0) +
                    ").",
              );
            }
            return false;
          }

          if (idEl) idEl.value = "";
          if (labelEl) labelEl.value = "";
          if (cdEl) cdEl.value = "";
          if (sevEl) sevEl.value = "warning";
          for (let i = 0; i < NOTIF_EVENT_KINDS.length; i += 1) {
            const kind = NOTIF_EVENT_KINDS[i];
            const cb = document.getElementById("notif-event-" + kind);
            if (cb) cb.checked = NOTIF_DEFAULT_EVENTS.has(kind);
          }

          if (res.data && typeof res.data === "object") {
            applyNotificationsPayload(res.data, { syncSettingsInputs: false });
          }
          if (reqActionSeq === actionSeq) {
            notifSetActionOut("Added macOS notification rule '" + checkedId.id + "'.");
          }
          await loadNotifications({ preserveActionOut: true, syncSettingsInputs: false });
          return true;
        } finally {
          if (controller) activeActionAborts.delete(controller);
          if (
            reqNotifSession === notifSessionSeq &&
            (typeof sessionSeq !== "number" || reqSession === sessionSeq)
          ) {
            configMutationBusy = false;
            syncAdminState();
          }
        }
      }

      function clearNotificationsView() {
        loadSeq += 1;
        actionSeq += 1;
        notifSessionSeq += 1;
        abortActiveLoad();
        abortAllActions();
        busyRuleIds.clear();
        configMutationBusy = false;
        hasLoadedConfig = false;
        latestConfig = null;
        latestSummary = null;
        latestRules = [];
        latestDeliveries = [];
        draftAllowedHosts = [];
        ruleActionControls = [];
        hostRemoveButtons = [];

        const kpisEl = document.getElementById("notifications-kpis");
        if (kpisEl && typeof kpisEl.replaceChildren === "function") {
          kpisEl.replaceChildren();
        }
        const rulesWrap = document.getElementById("notifications-rules-wrap");
        if (rulesWrap && typeof rulesWrap.replaceChildren === "function") {
          rulesWrap.replaceChildren();
        }
        const deliveriesWrap = document.getElementById("notifications-deliveries-wrap");
        if (deliveriesWrap && typeof deliveriesWrap.replaceChildren === "function") {
          deliveriesWrap.replaceChildren();
        }
        const hostsList = document.getElementById("notif-hosts-list");
        if (hostsList && typeof hostsList.replaceChildren === "function") {
          hostsList.replaceChildren();
        }
        const badge = document.getElementById("notifications-status-badge");
        if (badge) {
          badge.className = "badge muted-badge";
          badge.textContent = "locked";
        }
        const note = document.getElementById("notifications-admin-note");
        if (note) {
          note.textContent = "";
          note.style.display = "none";
        }

        const globalEnEl = document.getElementById("notif-global-enabled");
        if (globalEnEl) globalEnEl.checked = false;
        const rateEl = document.getElementById("notif-rate-limit");
        if (rateEl) rateEl.value = String(NOTIF_DEFAULT_RATE);
        const cdEl = document.getElementById("notif-default-cooldown");
        if (cdEl) cdEl.value = String(NOTIF_DEFAULT_COOLDOWN);
        const qEnEl = document.getElementById("notif-quiet-enabled");
        if (qEnEl) qEnEl.checked = false;
        const qStartEl = document.getElementById("notif-quiet-start");
        if (qStartEl) qStartEl.value = "22";
        const qEndEl = document.getElementById("notif-quiet-end");
        if (qEndEl) qEndEl.value = "7";
        const qBypassEl = document.getElementById("notif-quiet-bypass-critical");
        if (qBypassEl) qBypassEl.checked = true;

        const clearInputIds = [
          "notif-host-input",
          "notif-new-id",
          "notif-new-label",
          "notif-new-cooldown",
        ];
        for (let i = 0; i < clearInputIds.length; i += 1) {
          const inp = document.getElementById(clearInputIds[i]);
          if (inp) inp.value = "";
        }
        const sevEl = document.getElementById("notif-new-severity");
        if (sevEl) sevEl.value = "warning";
        for (let i = 0; i < NOTIF_EVENT_KINDS.length; i += 1) {
          const kind = NOTIF_EVENT_KINDS[i];
          const cb = document.getElementById("notif-event-" + kind);
          if (cb) cb.checked = NOTIF_DEFAULT_EVENTS.has(kind);
        }
        const detailsEl = document.getElementById("notif-add-macos-box");
        if (detailsEl && "open" in detailsEl) {
          detailsEl.open = false;
        }
        setSettingsControlsDisabled(!notifCanMutate());
        notifSetActionOut("");
      }

      const refreshBtn = document.getElementById("notifications-refresh-btn");
      if (refreshBtn && typeof refreshBtn.addEventListener === "function") {
        refreshBtn.addEventListener("click", () => {
          void loadNotifications();
        });
      }

      const settingsForm = document.getElementById("notifications-settings-form");
      if (settingsForm && typeof settingsForm.addEventListener === "function") {
        settingsForm.addEventListener("submit", (ev) => {
          if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
          void saveNotificationsSettings();
        });
      }

      const saveSettingsBtn = document.getElementById("notif-save-settings-btn");
      if (saveSettingsBtn && typeof saveSettingsBtn.addEventListener === "function") {
        saveSettingsBtn.addEventListener("click", (ev) => {
          if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
          void saveNotificationsSettings();
        });
      }

      const addHostBtn = document.getElementById("notif-host-add-btn");
      if (addHostBtn && typeof addHostBtn.addEventListener === "function") {
        addHostBtn.addEventListener("click", () => {
          addAllowedHostFromInput();
        });
      }

      const addMacOsBtn = document.getElementById("notif-add-macos-btn");
      if (addMacOsBtn && typeof addMacOsBtn.addEventListener === "function") {
        addMacOsBtn.addEventListener("click", () => {
          void addMacOsRuleUi();
        });
      }

      syncAdminState();

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceNotificationsUi = {
          loadNotifications,
          syncAdminState,
          clearNotificationsView,
        };
      }
    })();`;
}
