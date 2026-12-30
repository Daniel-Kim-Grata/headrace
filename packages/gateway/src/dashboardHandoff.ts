/**
 * Safe, zero-dependency HTML/CSS/JS fragment for the Headrace v1.2.0 Stalled Session Handoff
 * modal & inspector inside the Cockpit Dashboard.
 *
 * Security & compatibility invariants:
 * - Zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`
 * - Zero `eval`, `new Function`, `localStorage`, `sessionStorage`, `document.cookie`
 * - Zero `querySelector` / `classList` (strict minimal `node:vm` DOM compatibility)
 * - Clean Lock Session teardown via `clearHandoffModal()` + `AbortController` abort
 */

export function renderHandoffStylesCss(): string {
  return `
    .handoff-modal-backdrop {
      display: none;
      position: fixed;
      inset: 0;
      background: rgba(5, 9, 16, 0.72);
      z-index: 60;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .handoff-modal-panel {
      width: min(760px, 100%);
      max-height: 86vh;
      overflow-y: auto;
      background: var(--card, #111827);
      border: 1px solid var(--border, #243044);
      border-radius: 12px;
      padding: 16px;
      display: grid;
      gap: 10px;
      color: var(--text, #e5e7eb);
    }
    .handoff-modal-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .handoff-modal-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .handoff-prompt-pre {
      margin: 0;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid var(--border, #243044);
      background: #0b0f17;
      font-family: var(--mono, monospace);
      font-size: 12px;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 260px;
      overflow-y: auto;
    }
  `;
}

export function renderHandoffModalHtml(): string {
  return `<div class="handoff-modal-backdrop" id="handoff-modal" style="display:none;" role="dialog" aria-modal="true" aria-label="Session Recovery Handoff">
      <div class="handoff-modal-panel" id="handoff-modal-panel">
        <div class="handoff-modal-head">
          <div class="handoff-modal-actions">
            <strong id="handoff-modal-title">Stalled Session Handoff</strong>
            <span class="badge family" id="handoff-status-pill">idle</span>
          </div>
          <button class="secondary small" id="handoff-close-btn">Close</button>
        </div>
        <div class="acc-sub" id="handoff-meta"></div>
        <div class="out" id="handoff-status-out" style="display:none;"></div>
        <div id="handoff-body"></div>
        <div class="out" id="handoff-exec-out" style="display:none;"></div>
      </div>
    </div>`;
}

export function renderHandoffScriptJs(): string {
  return `(function () {
      let handoffReqSeq = 0;
      let activeHandoffAbort = null;
      let latestHandoffPlan = null;
      let dynamicModalRoot = null;
      let dynamicNodes = null;

      function handoffEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function handoffOn(node, eventName, handler) {
        if (node && typeof node.addEventListener === "function") {
          node.addEventListener(eventName, handler);
        }
      }

      function handoffCanAdmin() {
        if (typeof canMutateAdmin === "function") {
          return canMutateAdmin();
        }
        return true;
      }

      function ensureHandoffModalNodes() {
        const existingRoot = document.getElementById("handoff-modal");
        if (existingRoot) {
          return {
            root: existingRoot,
            title: document.getElementById("handoff-modal-title"),
            pill: document.getElementById("handoff-status-pill"),
            meta: document.getElementById("handoff-meta"),
            statusOut: document.getElementById("handoff-status-out"),
            body: document.getElementById("handoff-body"),
            execOut: document.getElementById("handoff-exec-out"),
            closeBtn: document.getElementById("handoff-close-btn"),
          };
        }
        if (dynamicNodes) {
          return dynamicNodes;
        }
        const root = handoffEl("div", "handoff-modal-backdrop");
        root.id = "handoff-modal";
        root.style.display = "none";

        const panel = handoffEl("div", "handoff-modal-panel");
        panel.id = "handoff-modal-panel";

        const head = handoffEl("div", "handoff-modal-head");
        const left = handoffEl("div", "handoff-modal-actions");
        const title = handoffEl("strong", "", "Stalled Session Handoff");
        title.id = "handoff-modal-title";
        const pill = handoffEl("span", "badge family", "idle");
        pill.id = "handoff-status-pill";
        left.append(title, pill);

        const closeBtn = handoffEl("button", "secondary small", "Close");
        closeBtn.id = "handoff-close-btn";
        handoffOn(closeBtn, "click", () => {
          clearHandoffModal();
        });
        head.append(left, closeBtn);

        const meta = handoffEl("div", "acc-sub", "");
        meta.id = "handoff-meta";

        const statusOut = handoffEl("div", "out", "");
        statusOut.id = "handoff-status-out";
        statusOut.style.display = "none";

        const body = handoffEl("div", "");
        body.id = "handoff-body";

        const execOut = handoffEl("div", "out", "");
        execOut.id = "handoff-exec-out";
        execOut.style.display = "none";

        panel.append(head, meta, statusOut, body, execOut);
        root.append(panel);

        if (document.body && typeof document.body.append === "function") {
          document.body.append(root);
        }
        dynamicModalRoot = root;
        dynamicNodes = { root, title, pill, meta, statusOut, body, execOut, closeBtn };
        return dynamicNodes;
      }

      function setHandoffPill(text, cls) {
        const nodes = ensureHandoffModalNodes();
        if (!nodes.pill) return;
        nodes.pill.textContent = text;
        nodes.pill.className = "badge " + (cls || "family");
      }

      function setHandoffStatusMessage(msg) {
        const nodes = ensureHandoffModalNodes();
        if (!nodes.statusOut) return;
        if (!msg) {
          nodes.statusOut.textContent = "";
          nodes.statusOut.style.display = "none";
          return;
        }
        nodes.statusOut.textContent = msg;
        nodes.statusOut.style.display = "block";
      }

      function setHandoffExecOutput(msg) {
        const nodes = ensureHandoffModalNodes();
        if (!nodes.execOut) return;
        if (!msg) {
          nodes.execOut.textContent = "";
          nodes.execOut.style.display = "none";
          return;
        }
        nodes.execOut.textContent = msg;
        nodes.execOut.style.display = "block";
      }

      function abortActiveHandoffRequest() {
        if (activeHandoffAbort) {
          try {
            activeHandoffAbort.abort();
          } catch {}
          activeHandoffAbort = null;
        }
      }

      function clearHandoffModal() {
        handoffReqSeq += 1;
        abortActiveHandoffRequest();
        latestHandoffPlan = null;
        const nodes = dynamicNodes || {
          root: document.getElementById("handoff-modal"),
          title: document.getElementById("handoff-modal-title"),
          pill: document.getElementById("handoff-status-pill"),
          meta: document.getElementById("handoff-meta"),
          statusOut: document.getElementById("handoff-status-out"),
          body: document.getElementById("handoff-body"),
          execOut: document.getElementById("handoff-exec-out"),
        };
        if (nodes.title) nodes.title.textContent = "Stalled Session Handoff";
        if (nodes.pill) {
          nodes.pill.textContent = "idle";
          nodes.pill.className = "badge family";
        }
        if (nodes.meta) nodes.meta.textContent = "";
        if (nodes.statusOut) {
          nodes.statusOut.textContent = "";
          nodes.statusOut.style.display = "none";
        }
        if (nodes.body && typeof nodes.body.replaceChildren === "function") {
          nodes.body.replaceChildren();
        }
        if (nodes.execOut) {
          nodes.execOut.textContent = "";
          nodes.execOut.style.display = "none";
        }
        if (nodes.root) {
          nodes.root.style.display = "none";
        }
        if (dynamicModalRoot && dynamicModalRoot !== nodes.root) {
          dynamicModalRoot.style.display = "none";
        }
      }

      async function handoffCopyText(text, btn, defaultLabel) {
        try {
          if (
            typeof navigator !== "undefined" &&
            navigator &&
            navigator.clipboard &&
            typeof navigator.clipboard.writeText === "function"
          ) {
            await navigator.clipboard.writeText(String(text || ""));
            if (btn) btn.textContent = "Copied!";
            return true;
          }
        } catch {}
        if (btn) btn.textContent = defaultLabel || "Copy";
        return false;
      }

      async function handoffApiRequest(url, init, includeAdmin, isCurrent) {
        let result;
        if (typeof fetchJsonSafe === "function") {
          result = await fetchJsonSafe(url, init, includeAdmin === true);
        } else {
          try {
            const opts = Object.assign({}, init || {});
            if (typeof authHeaders === "function") {
              opts.headers = authHeaders(opts.headers, includeAdmin === true);
            }
            const res = await fetch(url, opts);
            const data = await res.json().catch(() => null);
            if (!res.ok) {
              const errMsg =
                data && typeof data === "object" && typeof data.error === "string"
                  ? data.error
                  : "Request failed (HTTP " + res.status + ")";
              result = { ok: false, status: res.status, data, error: errMsg };
            } else {
              result = { ok: true, status: res.status, data, error: null };
            }
          } catch (err) {
            result = {
              ok: false,
              status: 0,
              data: null,
              error: "Network error: " + (err && err.message ? err.message : String(err)),
            };
          }
        }
        if (typeof isCurrent === "function" && !isCurrent()) {
          return result;
        }
        if (!result.ok && result.status === 401 && typeof handleAuthExpired === "function") {
          handleAuthExpired("Gateway session expired (HTTP 401).");
        }
        return result;
      }

      function renderHandoffPlan(plan) {
        latestHandoffPlan = plan || null;
        const nodes = ensureHandoffModalNodes();
        if (nodes.root) nodes.root.style.display = "flex";
        if (!plan || typeof plan !== "object") return;

        const sess = plan.session && typeof plan.session === "object" ? plan.session : {};
        const routing = plan.routing && typeof plan.routing === "object" ? plan.routing : {};
        const cont =
          plan.continuation && typeof plan.continuation === "object" ? plan.continuation : {};

        if (nodes.title) {
          nodes.title.textContent =
            "Session Handoff · " + String(sess.tool || "session") + " (" + String(sess.stopReason || "") + ")";
        }
        setHandoffPill(
          routing.selectedAccountId ? "target: " + String(routing.selectedAccountId) : "no target",
          routing.selectedAccountId ? "healthy" : "throttled",
        );

        if (nodes.meta) {
          const metaParts = [
            "session=" + String(sess.sessionId || ""),
            "workspace=" + String(sess.workspaceId || ""),
          ];
          if (sess.sourceAccountLabel || sess.sourceAccountId) {
            metaParts.push("from=" + String(sess.sourceAccountLabel || sess.sourceAccountId));
          }
          if (routing.excludedPlanGroup) {
            metaParts.push("excludedGroup=" + String(routing.excludedPlanGroup));
          }
          if (routing.selectedAccountLabel || routing.selectedAccountId) {
            metaParts.push(
              "to=" +
                String(routing.selectedAccountLabel || routing.selectedAccountId) +
                (routing.selectedModelId ? " / " + String(routing.selectedModelId) : "") +
                (routing.selectedPoolId ? " [" + String(routing.selectedPoolId) + "]" : ""),
            );
          }
          nodes.meta.textContent = metaParts.join(" · ");
        }

        if (!nodes.body) return;
        if (typeof nodes.body.replaceChildren === "function") {
          nodes.body.replaceChildren();
        }

        if (routing.explanation) {
          nodes.body.append(handoffEl("div", "acc-sub", "Failover rationale: " + String(routing.explanation)));
        }

        const actionBar = handoffEl("div", "handoff-modal-actions");
        const copyPromptBtn = handoffEl("button", "secondary small", "Copy Prompt");
        handoffOn(copyPromptBtn, "click", () => {
          void handoffCopyText(cont.prompt || "", copyPromptBtn, "Copy Prompt");
        });
        actionBar.append(copyPromptBtn);

        if (cont.cliRunCommand) {
          const copyCmdBtn = handoffEl("button", "secondary small", "Copy CLI Cmd");
          handoffOn(copyCmdBtn, "click", () => {
            void handoffCopyText(cont.cliRunCommand, copyCmdBtn, "Copy CLI Cmd");
          });
          actionBar.append(copyCmdBtn);
        }

        if (handoffCanAdmin() && sess.sessionId && routing.selectedAccountId) {
          const runBtn = handoffEl("button", "small", "Run Continuation");
          runBtn.id = "handoff-run-continuation-btn";
          handoffOn(runBtn, "click", () => {
            void runSessionHandoff(String(sess.sessionId));
          });
          actionBar.append(runBtn);
        }
        nodes.body.append(actionBar);

        if (cont.cliRunCommand) {
          nodes.body.append(handoffEl("div", "acc-sub", "CLI Run Command:"));
          nodes.body.append(handoffEl("pre", "handoff-prompt-pre", String(cont.cliRunCommand)));
        }

        if (cont.prompt) {
          nodes.body.append(handoffEl("div", "acc-sub", "Redacted Continuation Prompt:"));
          nodes.body.append(handoffEl("pre", "handoff-prompt-pre", String(cont.prompt)));
        }
      }

      async function inspectSessionHandoff(sessionId) {
        const seq = (handoffReqSeq += 1);
        abortActiveHandoffRequest();
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeHandoffAbort = controller;

        latestHandoffPlan = null;
        const nodes = ensureHandoffModalNodes();
        if (nodes.root) nodes.root.style.display = "flex";
        if (nodes.title) nodes.title.textContent = "Stalled Session Handoff";
        if (nodes.meta) nodes.meta.textContent = "";
        if (nodes.body && typeof nodes.body.replaceChildren === "function") {
          nodes.body.replaceChildren();
        }
        setHandoffPill("planning...", "family");
        setHandoffStatusMessage("Building redacted planGroup-aware failover handoff plan...");
        setHandoffExecOutput("");

        const payload = {};
        if (typeof sessionId === "string" && sessionId.trim()) {
          payload.sessionId = sessionId.trim();
        }

        try {
          const res = await handoffApiRequest(
            "/api/sessions/handoff",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
              ...(controller ? { signal: controller.signal } : {}),
            },
            false,
            () => seq === handoffReqSeq,
          );
          if (seq !== handoffReqSeq) return null;
          if (!res.ok) {
            setHandoffPill("error", "throttled");
            setHandoffStatusMessage(res.error || "Failed to build session handoff plan.");
            return null;
          }
          setHandoffStatusMessage("");
          renderHandoffPlan(res.data);
          return res.data;
        } finally {
          if (activeHandoffAbort === controller) {
            activeHandoffAbort = null;
          }
        }
      }

      async function runSessionHandoff(sessionId) {
        if (!handoffCanAdmin()) {
          setHandoffExecOutput("Admin token required to execute live session handoff.");
          return null;
        }
        const seq = (handoffReqSeq += 1);
        abortActiveHandoffRequest();
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeHandoffAbort = controller;

        const nodes = ensureHandoffModalNodes();
        if (nodes.root) nodes.root.style.display = "flex";
        setHandoffPill("executing...", "family");
        setHandoffExecOutput("Executing live handoff continuation on healthy target account...");

        const payload = { execute: true };
        if (typeof sessionId === "string" && sessionId.trim()) {
          payload.sessionId = sessionId.trim();
        }

        try {
          const res = await handoffApiRequest(
            "/api/sessions/handoff",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
              ...(controller ? { signal: controller.signal } : {}),
            },
            true,
            () => seq === handoffReqSeq,
          );
          if (seq !== handoffReqSeq) return null;
          if (!res.ok) {
            setHandoffPill("error", "throttled");
            setHandoffExecOutput(res.error || "Live session handoff execution failed.");
            return null;
          }
          const data = res.data || {};
          if (data.plan) {
            renderHandoffPlan(data.plan);
          }
          const exec = data.execution && typeof data.execution === "object" ? data.execution : {};
          if (exec.ok) {
            setHandoffPill("completed", "healthy");
            const lines = [
              "Executed on " +
                String(exec.accountLabel || exec.accountId || "target") +
                " / " +
                String(exec.modelId || "") +
                " (attempts=" +
                String(exec.attempts || 1) +
                ", " +
                String(exec.durationMs || 0) +
                "ms)",
            ];
            if (exec.usage && typeof exec.usage === "object") {
              lines.push(
                "Tokens: " +
                  String(exec.usage.totalTokens || 0) +
                  " · Avoided PAYG: $" +
                  Number(exec.usage.avoidedPaygUsd || 0).toFixed(4),
              );
            }
            if (exec.content) {
              lines.push("", String(exec.content));
            }
            setHandoffExecOutput(lines.join("\\n"));
          } else {
            setHandoffPill("failed", "throttled");
            setHandoffExecOutput("Execution failed: " + String(exec.error || "unknown error"));
          }
          return data;
        } finally {
          if (activeHandoffAbort === controller) {
            activeHandoffAbort = null;
          }
        }
      }

      handoffOn(document.getElementById("handoff-close-btn"), "click", () => {
        clearHandoffModal();
      });

      if (typeof document.addEventListener === "function") {
        document.addEventListener("keydown", (ev) => {
          if (ev && ev.key === "Escape") {
            const modal = dynamicModalRoot || document.getElementById("handoff-modal");
            if (modal && modal.style && modal.style.display !== "none") {
              clearHandoffModal();
            }
          }
        });
      }

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceHandoffUi = {
          inspectSessionHandoff,
          runSessionHandoff,
          clearHandoffModal,
          closeHandoffModal: clearHandoffModal,
          getLatestPlan: () => latestHandoffPlan,
        };
      }
    })();`;
}
