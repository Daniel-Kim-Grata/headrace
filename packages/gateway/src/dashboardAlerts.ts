/**
 * Safe HTML, CSS, and inline JS fragments for the Cockpit Dashboard Quota Alerts Banner & Card.
 * Uses strictly safe DOM creation (document.createElement / textContent / replaceChildren)
 * and minimal node:vm DOM compatibility (document.getElementById, className, style).
 */

export function renderAlertsStylesCss(): string {
  return `
    .alerts-banner {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 10px 14px;
      border-radius: 10px;
      border: 1px solid rgba(251, 191, 36, 0.45);
      background: rgba(251, 191, 36, 0.09);
      color: var(--text);
      font-size: 13px;
    }
    .alerts-banner.critical {
      border-color: rgba(248, 113, 113, 0.55);
      background: rgba(248, 113, 113, 0.12);
    }
    .alerts-banner.info {
      border-color: rgba(56, 189, 248, 0.45);
      background: rgba(56, 189, 248, 0.1);
    }
    .alerts-banner-left {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .alerts-banner-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .alerts-list {
      display: grid;
      gap: 10px;
    }
    .alert-row {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      display: grid;
      gap: 6px;
    }
    .alert-row.critical {
      border-color: rgba(248, 113, 113, 0.45);
    }
    .alert-row.warning {
      border-color: rgba(251, 191, 36, 0.4);
    }
    .alert-row.info {
      border-color: rgba(56, 189, 248, 0.35);
    }
    .alert-row-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .alert-row-badges {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .alert-row-title {
      font-weight: 600;
      font-size: 13px;
      color: var(--text);
    }
    .alert-row-msg {
      font-size: 12px;
      color: var(--text);
    }
    .alert-row-meta {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
    }
    #alerts-summary-strip:empty {
      display: none;
    }
  `;
}

export function renderAlertsBannerHtml(): string {
  return `<div class="alerts-banner" id="alerts-banner" style="display:none;" role="status" aria-live="polite">
      <div class="alerts-banner-left">
        <span class="badge critical" id="alerts-banner-badge">0 Alerts</span>
        <span id="alerts-banner-msg"></span>
      </div>
      <div class="alerts-banner-actions">
        <button class="secondary small" id="alerts-banner-view-btn">View Alerts (7)</button>
        <button class="secondary small" id="alerts-banner-ack-all-btn">Ack All</button>
      </div>
    </div>`;
}

export function renderAlertsCardHtml(): string {
  return `<section class="card" id="alerts-card">
      <div class="dag-head" style="margin-bottom:10px;">
        <div class="alert-row-badges">
          <h2 style="margin:0;">Quota Alerts &amp; Threshold Monitor</h2>
          <span class="badge healthy" id="alerts-count-badge">0 unacked</span>
          <span class="badge family" id="alerts-sse-pill">SSE: idle</span>
        </div>
        <div class="alert-row-badges">
          <button class="secondary small" id="alerts-evaluate-btn">Evaluate Now</button>
          <button class="secondary small" id="alerts-ack-all-btn">Ack All</button>
          <button class="secondary small" id="alerts-refresh-btn">Refresh Alerts</button>
        </div>
      </div>
      <div class="controls" style="margin-bottom:10px;">
        <select id="alerts-status-filter" aria-label="Alert status filter">
          <option value="open" selected>Open (Active + Acked)</option>
          <option value="active">Unacknowledged Only</option>
          <option value="acknowledged">Acknowledged Only</option>
          <option value="resolved">Resolved History</option>
          <option value="all">All (Open + History)</option>
        </select>
        <select id="alerts-severity-filter" aria-label="Alert severity filter">
          <option value="">All Severities</option>
          <option value="critical">Critical</option>
          <option value="warning">Warning</option>
          <option value="info">Info</option>
        </select>
      </div>
      <div class="telemetry-strip" id="alerts-summary-strip" style="margin-top:0; margin-bottom:10px;"></div>
      <div class="alerts-list" id="alerts-list"></div>
      <div class="out" id="alerts-action-out" style="display:none; margin-top:10px;"></div>
    </section>`;
}

export function renderAlertsScriptJs(): string {
  return `
      let alertsLoadSeq = 0;
      let alertsSessionSeq = 0;
      let alertsStreamSeq = 0;
      let activeAlertsStreamAbort = null;
      let activeAlertsLoadAbort = null;
      const activeAlertsFetchAborts = new Set();
      let latestAlertsPayload = null;
      let latestOpenBannerAlert = null;
      let alertsLastEventId = "";

      function createAlertsFetchAbort() {
        if (typeof AbortController !== "function") return null;
        const ctrl = new AbortController();
        activeAlertsFetchAborts.add(ctrl);
        return ctrl;
      }

      function releaseAlertsFetchAbort(ctrl) {
        if (ctrl) {
          activeAlertsFetchAborts.delete(ctrl);
        }
      }

      function alertsMakeEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function alertsHeaders(base, includeAdmin) {
        if (typeof authHeaders === "function") {
          return authHeaders(base, includeAdmin);
        }
        return Object.assign({}, base || {});
      }

      function alertsCanAdmin() {
        if (typeof canMutateAdmin === "function") {
          return canMutateAdmin();
        }
        return true;
      }

      function alertsSetActionOut(msg) {
        const out = document.getElementById("alerts-action-out");
        if (!out) return;
        if (!msg) {
          out.textContent = "";
          out.style.display = "none";
          return;
        }
        out.textContent = msg;
        out.style.display = "block";
      }

      function alertsSetSsePill(label, cls) {
        const pill = document.getElementById("alerts-sse-pill");
        if (!pill) return;
        pill.className = "badge " + (cls || "family");
        pill.textContent = label;
      }

      function alertsSeverityBadgeClass(severity) {
        if (severity === "critical") return "throttled";
        if (severity === "warning") return "critical";
        return "family";
      }

      function alertsStatusBadgeClass(status) {
        if (status === "active") return "critical";
        if (status === "acknowledged") return "family";
        return "healthy";
      }

      function renderAlertsBanner(payload, filterMeta) {
        const banner = document.getElementById("alerts-banner");
        const badge = document.getElementById("alerts-banner-badge");
        const msgEl = document.getElementById("alerts-banner-msg");
        const ackAllBtn = document.getElementById("alerts-banner-ack-all-btn");
        if (!banner || !badge || !msgEl) return;

        const alerts = payload && Array.isArray(payload.alerts) ? payload.alerts : [];
        const unacked = alerts.filter((a) => a && a.status === "active");
        const summary = payload && payload.summary ? payload.summary : null;
        const unackedCount = summary && typeof summary.unacknowledged === "number"
          ? summary.unacknowledged
          : unacked.length;

        if (unackedCount <= 0) {
          latestOpenBannerAlert = null;
          banner.className = "alerts-banner";
          banner.style.display = "none";
          badge.className = "badge critical";
          badge.textContent = "0 Alerts";
          msgEl.textContent = "";
          return;
        }

        const isUnfilteredOpen = Boolean(
          filterMeta &&
            (filterMeta.status === "open" || filterMeta.status === "active" || filterMeta.status === "all") &&
            !filterMeta.severity,
        );
        if (unacked.length > 0 && (isUnfilteredOpen || !latestOpenBannerAlert)) {
          latestOpenBannerAlert = unacked[0];
        }

        const topAlert = isUnfilteredOpen && unacked.length > 0
          ? unacked[0]
          : latestOpenBannerAlert || (unacked.length > 0 ? unacked[0] : null);

        const hasCritical = isUnfilteredOpen && unacked.length > 0
          ? unacked.some((a) => a.severity === "critical")
          : topAlert
            ? topAlert.severity === "critical"
            : Boolean(summary && summary.critical > 0);
        const hasWarning = isUnfilteredOpen && unacked.length > 0
          ? unacked.some((a) => a.severity === "warning")
          : topAlert
            ? topAlert.severity === "warning"
            : Boolean(summary && summary.warning > 0);

        banner.className = hasCritical
          ? "alerts-banner critical"
          : hasWarning
            ? "alerts-banner"
            : "alerts-banner info";
        badge.className = "badge " + (hasCritical ? "throttled" : hasWarning ? "critical" : "family");
        badge.textContent = String(unackedCount) + (unackedCount === 1 ? " Alert" : " Alerts");
        msgEl.textContent = topAlert
          ? (topAlert.title || topAlert.kind) + " — " + (topAlert.message || "")
          : String(unackedCount) +
            (unackedCount === 1 ? " unacknowledged quota alert." : " unacknowledged quota alerts.");
        if (ackAllBtn) {
          ackAllBtn.style.display = alertsCanAdmin() ? "" : "none";
        }
        banner.style.display = "flex";
      }

      function renderAlertsPayload(payload, filterMeta) {
        latestAlertsPayload = payload || null;
        const listEl = document.getElementById("alerts-list");
        const summaryEl = document.getElementById("alerts-summary-strip");
        const countBadge = document.getElementById("alerts-count-badge");
        const ackAllBtn = document.getElementById("alerts-ack-all-btn");
        const evalBtn = document.getElementById("alerts-evaluate-btn");

        const alerts = payload && Array.isArray(payload.alerts) ? payload.alerts : [];
        const summary = (payload && payload.summary) || {
          totalActive: alerts.length,
          unacknowledged: alerts.filter((a) => a && a.status === "active").length,
          critical: alerts.filter((a) => a && a.severity === "critical").length,
          warning: alerts.filter((a) => a && a.severity === "warning").length,
          info: alerts.filter((a) => a && a.severity === "info").length,
          acknowledged: alerts.filter((a) => a && a.status === "acknowledged").length,
          resolvedHistory: 0,
        };

        const canAdmin = alertsCanAdmin();
        if (ackAllBtn) {
          ackAllBtn.style.display = canAdmin ? "" : "none";
          ackAllBtn.disabled = summary.unacknowledged <= 0;
        }
        if (evalBtn) {
          evalBtn.style.display = canAdmin ? "" : "none";
        }

        if (countBadge) {
          const badgeCls =
            summary.unacknowledged <= 0
              ? "healthy"
              : summary.critical > 0
                ? "throttled"
                : summary.warning > 0
                  ? "critical"
                  : "family";
          countBadge.className = "badge " + badgeCls;
          countBadge.textContent = String(summary.unacknowledged) + " unacked";
        }

        if (summaryEl) {
          summaryEl.replaceChildren();
          summaryEl.append(
            alertsMakeEl("span", "badge " + (summary.critical > 0 ? "throttled" : "healthy"), "critical: " + String(summary.critical || 0)),
            alertsMakeEl("span", "badge " + (summary.warning > 0 ? "critical" : "healthy"), "warning: " + String(summary.warning || 0)),
            alertsMakeEl("span", "badge family", "info: " + String(summary.info || 0)),
            alertsMakeEl("span", "badge family", "acked: " + String(summary.acknowledged || 0)),
            alertsMakeEl("span", "badge healthy", "history: " + String(summary.resolvedHistory || 0)),
          );
          if (payload && payload.thresholds) {
            const t = payload.thresholds;
            summaryEl.append(
              alertsMakeEl(
                "span",
                "acc-sub",
                "thresholds: warn<=" +
                  String(t.warnRemainingPercent) +
                  "% · crit<=" +
                  String(t.criticalRemainingPercent) +
                  "% · surplus<=" +
                  String(t.surplusHoursThreshold) +
                  "h",
              ),
            );
          }
        }

        renderAlertsBanner(payload, filterMeta || { status: "open", severity: "" });

        if (!listEl) return;
        listEl.replaceChildren();
        if (alerts.length === 0) {
          listEl.append(alertsMakeEl("div", "acc-sub", "No quota alerts match the current filter."));
          return;
        }

        for (const alert of alerts) {
          if (!alert) continue;
          const row = alertsMakeEl("div", "alert-row " + String(alert.severity || "info"));
          const head = alertsMakeEl("div", "alert-row-head");
          const badges = alertsMakeEl("div", "alert-row-badges");
          badges.append(
            alertsMakeEl("span", "badge " + alertsSeverityBadgeClass(alert.severity), String(alert.severity || "info").toUpperCase()),
            alertsMakeEl("span", "badge " + alertsStatusBadgeClass(alert.status), String(alert.status || "active").toUpperCase()),
            alertsMakeEl("span", "badge family", String(alert.kind || "")),
            alertsMakeEl("span", "alert-row-title", String(alert.title || alert.accountLabel || alert.accountId || "")),
          );
          head.append(badges);

          if (alert.status === "active" && canAdmin) {
            const ackBtn = alertsMakeEl("button", "secondary small", "Ack");
            if (typeof ackBtn.addEventListener === "function") {
              ackBtn.addEventListener("click", () => {
                void ackAlertById(alert.id);
              });
            }
            head.append(ackBtn);
          }

          row.append(head);
          row.append(alertsMakeEl("div", "alert-row-msg", String(alert.message || "")));

          const metaParts = [];
          metaParts.push("id: " + String(alert.id || ""));
          metaParts.push("window: " + String(alert.windowKind || ""));
          if (alert.remainingPercent !== null && alert.remainingPercent !== undefined) {
            metaParts.push("left: " + String(alert.remainingPercent) + "%");
          }
          if (alert.hoursUntilReset !== null && alert.hoursUntilReset !== undefined) {
            metaParts.push("reset: " + String(alert.hoursUntilReset) + "h");
          }
          if (alert.occurrenceCount && alert.occurrenceCount > 1) {
            metaParts.push("seen: " + String(alert.occurrenceCount) + "x");
          }
          row.append(alertsMakeEl("div", "alert-row-meta", metaParts.join(" · ")));

          if (alert.recommendedAction) {
            row.append(alertsMakeEl("div", "acc-sub", "Action: " + String(alert.recommendedAction)));
          }
          listEl.append(row);
        }
      }

      async function loadAlerts(preserveActionOut) {
        const reqSeq = (alertsLoadSeq += 1);
        if (activeAlertsLoadAbort) {
          try { activeAlertsLoadAbort.abort(); } catch {}
          activeAlertsFetchAborts.delete(activeAlertsLoadAbort);
          activeAlertsLoadAbort = null;
        }
        const controller = createAlertsFetchAbort();
        activeAlertsLoadAbort = controller;
        const statusSel = document.getElementById("alerts-status-filter");
        const sevSel = document.getElementById("alerts-severity-filter");
        const status = statusSel && statusSel.value ? statusSel.value : "open";
        const severity = sevSel && sevSel.value ? sevSel.value : "";

        const params = new URLSearchParams();
        params.set("status", status);
        if (severity) params.set("severity", severity);

        try {
          const res = await fetch("/api/alerts?" + params.toString(), {
            headers: alertsHeaders({}),
            ...(controller ? { signal: controller.signal } : {}),
          });
          if (reqSeq !== alertsLoadSeq) return false;
          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway authentication required (HTTP 401).");
            }
            return false;
          }
          if (!res.ok) {
            alertsSetActionOut("Failed to load alerts (HTTP " + String(res.status) + ").");
            return false;
          }
          const data = await res.json();
          if (reqSeq !== alertsLoadSeq) return false;
          if (preserveActionOut !== true) {
            alertsSetActionOut("");
          }
          renderAlertsPayload(data, { status, severity });
          return true;
        } catch (err) {
          if (reqSeq !== alertsLoadSeq) return false;
          if (err && err.name === "AbortError") return false;
          alertsSetActionOut("Alerts fetch failed: " + String(err && err.message ? err.message : err));
          return false;
        } finally {
          releaseAlertsFetchAbort(controller);
          if (activeAlertsLoadAbort === controller) {
            activeAlertsLoadAbort = null;
          }
        }
      }

      async function ackAlertById(alertId) {
        if (!alertId) return false;
        const reqSession = alertsSessionSeq;
        const controller = createAlertsFetchAbort();
        try {
          const res = await fetch("/api/alerts/" + encodeURIComponent(String(alertId)) + "/ack", {
            method: "POST",
            headers: alertsHeaders({}, true),
            ...(controller ? { signal: controller.signal } : {}),
          });
          if (reqSession !== alertsSessionSeq) return false;
          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401).");
            }
            return false;
          }
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            if (reqSession !== alertsSessionSeq) return false;
            alertsSetActionOut("Ack failed: " + String(errData.error || "HTTP " + res.status));
            return false;
          }
          if (reqSession !== alertsSessionSeq) return false;
          alertsSetActionOut("Acknowledged alert " + String(alertId) + ".");
          await loadAlerts(true);
          return true;
        } catch (err) {
          if (reqSession !== alertsSessionSeq) return false;
          if (err && err.name === "AbortError") return false;
          alertsSetActionOut("Ack failed: " + String(err && err.message ? err.message : err));
          return false;
        } finally {
          releaseAlertsFetchAbort(controller);
        }
      }

      async function ackAllAlertsUi() {
        const reqSession = alertsSessionSeq;
        const controller = createAlertsFetchAbort();
        try {
          const res = await fetch("/api/alerts/ack-all", {
            method: "POST",
            headers: alertsHeaders({}, true),
            ...(controller ? { signal: controller.signal } : {}),
          });
          if (reqSession !== alertsSessionSeq) return false;
          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401).");
            }
            return false;
          }
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            if (reqSession !== alertsSessionSeq) return false;
            alertsSetActionOut("Ack-all failed: " + String(errData.error || "HTTP " + res.status));
            return false;
          }
          const data = await res.json();
          if (reqSession !== alertsSessionSeq) return false;
          alertsSetActionOut("Acknowledged " + String(data.acknowledgedCount || 0) + " alert(s).");
          await loadAlerts(true);
          return true;
        } catch (err) {
          if (reqSession !== alertsSessionSeq) return false;
          if (err && err.name === "AbortError") return false;
          alertsSetActionOut("Ack-all failed: " + String(err && err.message ? err.message : err));
          return false;
        } finally {
          releaseAlertsFetchAbort(controller);
        }
      }

      async function evaluateAlertsUi() {
        const reqSession = alertsSessionSeq;
        const controller = createAlertsFetchAbort();
        try {
          const res = await fetch("/api/alerts/evaluate", {
            method: "POST",
            headers: alertsHeaders({ "content-type": "application/json" }, true),
            body: "{}",
            ...(controller ? { signal: controller.signal } : {}),
          });
          if (reqSession !== alertsSessionSeq) return false;
          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401).");
            }
            return false;
          }
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            if (reqSession !== alertsSessionSeq) return false;
            alertsSetActionOut("Evaluate failed: " + String(errData.error || "HTTP " + res.status));
            return false;
          }
          const data = await res.json();
          if (reqSession !== alertsSessionSeq) return false;
          alertsSetActionOut(
            "Evaluated quota runway: " +
              String(data.transitionsCount || 0) +
              " transition(s), " +
              String(data.summary ? data.summary.unacknowledged : 0) +
              " unacknowledged.",
          );
          await loadAlerts(true);
          return true;
        } catch (err) {
          if (reqSession !== alertsSessionSeq) return false;
          if (err && err.name === "AbortError") return false;
          alertsSetActionOut("Evaluate failed: " + String(err && err.message ? err.message : err));
          return false;
        } finally {
          releaseAlertsFetchAbort(controller);
        }
      }

      function disconnectAlertsStream() {
        alertsStreamSeq += 1;
        if (activeAlertsStreamAbort) {
          try { activeAlertsStreamAbort.abort(); } catch {}
          activeAlertsStreamAbort = null;
        }
        alertsSetSsePill("SSE: idle", "family");
      }

      function clearAlertsView() {
        alertsLoadSeq += 1;
        alertsSessionSeq += 1;
        disconnectAlertsStream();
        if (activeAlertsLoadAbort) {
          try { activeAlertsLoadAbort.abort(); } catch {}
          activeAlertsLoadAbort = null;
        }
        for (const ctrl of [...activeAlertsFetchAborts]) {
          try { ctrl.abort(); } catch {}
        }
        activeAlertsFetchAborts.clear();
        latestAlertsPayload = null;
        latestOpenBannerAlert = null;
        alertsLastEventId = "";
        const banner = document.getElementById("alerts-banner");
        if (banner) {
          banner.className = "alerts-banner";
          banner.style.display = "none";
        }
        const bannerBadge = document.getElementById("alerts-banner-badge");
        if (bannerBadge) {
          bannerBadge.className = "badge critical";
          bannerBadge.textContent = "0 Alerts";
        }
        const bannerMsg = document.getElementById("alerts-banner-msg");
        if (bannerMsg) {
          bannerMsg.textContent = "";
        }
        const alertsList = document.getElementById("alerts-list");
        if (alertsList && typeof alertsList.replaceChildren === "function") {
          alertsList.replaceChildren();
          alertsList.append(
            alertsMakeEl(
              "div",
              "acc-sub",
              "Locked — unlock with Bearer token above to load live data.",
            ),
          );
        }
        const alertsSummary = document.getElementById("alerts-summary-strip");
        if (alertsSummary && typeof alertsSummary.replaceChildren === "function") {
          alertsSummary.replaceChildren();
        }
        const alertsActOut = document.getElementById("alerts-action-out");
        if (alertsActOut) {
          alertsActOut.textContent = "";
          alertsActOut.style.display = "none";
        }
        const alertsCount = document.getElementById("alerts-count-badge");
        if (alertsCount) {
          alertsCount.className = "badge family";
          alertsCount.textContent = "locked";
        }
      }

      async function connectAlertsStream() {
        disconnectAlertsStream();
        const reqStreamSeq = alertsStreamSeq;
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeAlertsStreamAbort = controller;
        alertsSetSsePill("SSE: connecting", "family");

        try {
          const reqHeaders = alertsHeaders({ accept: "text/event-stream" });
          if (alertsLastEventId) {
            reqHeaders["last-event-id"] = alertsLastEventId;
          }
          const res = await fetch("/api/alerts/events", {
            headers: reqHeaders,
            ...(controller ? { signal: controller.signal } : {}),
          });
          if (reqStreamSeq !== alertsStreamSeq) return;
          if (res.status === 401) {
            alertsSetSsePill("SSE: locked", "critical");
            return;
          }
          if (!res.ok || !res.body) {
            alertsSetSsePill("SSE: error", "throttled");
            return;
          }
          alertsSetSsePill("SSE: live", "healthy");

          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          let currentEvent = "";

          const handleLine = (rawLine) => {
            if (reqStreamSeq !== alertsStreamSeq) return;
            const line = rawLine.trim();
            if (!line) {
              currentEvent = "";
              return;
            }
            if (line.startsWith("id:")) {
              alertsLastEventId = line.slice(3).trim();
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
            if (currentEvent === "alert_snapshot") {
              renderAlertsPayload(parsed, { status: "open", severity: "" });
              return;
            }
            if (
              currentEvent === "alert_triggered" ||
              currentEvent === "alert_escalated" ||
              currentEvent === "alert_recovered" ||
              currentEvent === "alert_resolved" ||
              currentEvent === "alert_acknowledged"
            ) {
              void loadAlerts();
            }
          };

          while (true) {
            const { value, done } = await reader.read();
            if (done || reqStreamSeq !== alertsStreamSeq) break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split("\\n");
            buf = lines.pop() || "";
            for (const line of lines) {
              handleLine(line);
            }
          }
        } catch (err) {
          if (reqStreamSeq !== alertsStreamSeq) return;
          if (!err || err.name !== "AbortError") {
            alertsSetSsePill("SSE: disconnected", "critical");
          }
        }
      }

      function bindAlertsUiEvents() {
        const refreshBtn = document.getElementById("alerts-refresh-btn");
        if (refreshBtn && typeof refreshBtn.addEventListener === "function") {
          refreshBtn.addEventListener("click", () => { void loadAlerts(); });
        }
        const evalBtn = document.getElementById("alerts-evaluate-btn");
        if (evalBtn && typeof evalBtn.addEventListener === "function") {
          evalBtn.addEventListener("click", () => { void evaluateAlertsUi(); });
        }
        const ackAllBtn = document.getElementById("alerts-ack-all-btn");
        if (ackAllBtn && typeof ackAllBtn.addEventListener === "function") {
          ackAllBtn.addEventListener("click", () => { void ackAllAlertsUi(); });
        }
        const bannerAckAllBtn = document.getElementById("alerts-banner-ack-all-btn");
        if (bannerAckAllBtn && typeof bannerAckAllBtn.addEventListener === "function") {
          bannerAckAllBtn.addEventListener("click", () => { void ackAllAlertsUi(); });
        }
        const bannerViewBtn = document.getElementById("alerts-banner-view-btn");
        if (bannerViewBtn && typeof bannerViewBtn.addEventListener === "function") {
          bannerViewBtn.addEventListener("click", () => {
            if (typeof jumpToSection === "function") {
              jumpToSection("alerts-card");
            }
          });
        }
        const statusSel = document.getElementById("alerts-status-filter");
        if (statusSel && typeof statusSel.addEventListener === "function") {
          statusSel.addEventListener("change", () => { void loadAlerts(); });
        }
        const sevSel = document.getElementById("alerts-severity-filter");
        if (sevSel && typeof sevSel.addEventListener === "function") {
          sevSel.addEventListener("change", () => { void loadAlerts(); });
        }
      }

      bindAlertsUiEvents();
  `;
}
