/**
 * Safe, zero-dependency HTML/CSS/JS fragment for the Headrace v1.5.0 Swarm & Arena
 * Replay, Latency Waterfall & Markdown Export modal inside the Cockpit Dashboard.
 *
 * Security & compatibility invariants:
 * - Zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`
 * - Zero `eval`, `new Function`, `localStorage`, `sessionStorage`, `document.cookie`
 * - Zero `querySelector` / `classList` (strict minimal `node:vm` DOM compatibility)
 * - Clean Lock Session teardown via `clearReplayModal()` + `AbortController` abort
 */

export function renderReplayStylesCss(): string {
  return `
    .replay-modal-panel {
      width: min(920px, 100%);
      max-height: 88vh;
      overflow-y: auto;
      background: var(--surface, #121722);
      border: 1px solid var(--border, #263147);
      border-radius: 12px;
      padding: 16px 18px;
      display: grid;
      gap: 12px;
      color: var(--text, #e6edf7);
    }
    .replay-modal-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .replay-modal-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .replay-kpi-strip {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
      gap: 8px;
    }
    .replay-kpi {
      background: var(--surface-2, #182030);
      border: 1px solid var(--border, #263147);
      border-radius: 8px;
      padding: 8px 10px;
    }
    .replay-kpi-label {
      font-size: 11px;
      color: var(--muted, #8b9bb4);
    }
    .replay-kpi-value {
      font-family: var(--mono, monospace);
      font-size: 15px;
      font-weight: 700;
      margin-top: 2px;
    }
    .replay-section-title {
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted, #8b9bb4);
      margin: 4px 0 0;
    }
    .replay-waterfall {
      display: grid;
      gap: 6px;
    }
    .replay-wf-row {
      display: grid;
      grid-template-columns: minmax(140px, 210px) 1fr minmax(95px, 130px);
      align-items: center;
      gap: 8px;
      font-size: 12px;
    }
    .replay-wf-label {
      font-family: var(--mono, monospace);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .replay-wf-track {
      position: relative;
      height: 16px;
      background: #0b0f17;
      border: 1px solid var(--border, #263147);
      border-radius: 6px;
      overflow: hidden;
    }
    .replay-wf-bar {
      position: absolute;
      top: 1px;
      bottom: 1px;
      min-width: 4px;
      border-radius: 4px;
      background: var(--accent, #38bdf8);
    }
    .replay-wf-bar.failed {
      background: var(--red, #f87171);
    }
    .replay-wf-bar.synth {
      background: var(--purple, #a78bfa);
    }
    .replay-wf-timing {
      font-family: var(--mono, monospace);
      font-size: 11px;
      color: var(--muted, #8b9bb4);
      text-align: right;
    }
    .replay-detail-box {
      background: var(--surface-2, #182030);
      border: 1px solid var(--border, #263147);
      border-radius: 8px;
      padding: 10px 12px;
      display: grid;
      gap: 6px;
      font-size: 12px;
    }
    .replay-md-pre {
      margin: 0;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid var(--border, #263147);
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

export function renderSwarmReplayTriggerHtml(): string {
  return `<button class="secondary small" id="swarm-replay-btn" disabled>Replay / Export MD</button>`;
}

export function renderArenaReplayTriggerHtml(): string {
  return `<button class="secondary small" id="arena-replay-btn" disabled>Replay / Export MD</button>`;
}

export function renderReplayModalHtml(): string {
  return `<div class="handoff-modal-backdrop" id="replay-modal" style="display:none;" role="dialog" aria-modal="true" aria-label="Swarm and Arena Replay Export">
      <div class="replay-modal-panel" id="replay-modal-panel">
        <div class="replay-modal-head">
          <div class="replay-modal-actions">
            <strong id="replay-modal-title">Replay &amp; Markdown Export</strong>
            <span class="badge family" id="replay-status-pill">idle</span>
          </div>
          <div class="replay-modal-actions">
            <button class="secondary small" id="replay-copy-md-btn" disabled>Copy Markdown</button>
            <button class="secondary small" id="replay-download-md-btn" disabled>Download .md</button>
            <button class="secondary small" id="replay-close-btn">Close</button>
          </div>
        </div>
        <div class="acc-sub" id="replay-meta"></div>
        <div class="out" id="replay-status-out" style="display:none;"></div>
        <div class="replay-kpi-strip" id="replay-kpis"></div>
        <div class="replay-waterfall" id="replay-waterfall"></div>
        <div id="replay-details"></div>
        <pre class="replay-md-pre" id="replay-md-pre" style="display:none;"></pre>
      </div>
    </div>`;
}

export function renderReplayScriptJs(): string {
  return `(function () {
      let activeReplaySwarmId = "";
      let activeReplayArenaId = "";
      let replayReqSeq = 0;
      let replayModalOpen = false;
      let activeReplayAbort = null;
      let latestReplayDoc = null;
      let latestReplayMd = "";

      function replayEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function replayOn(node, eventName, handler) {
        if (node && typeof node.addEventListener === "function") {
          node.addEventListener(eventName, handler);
        }
      }

      function replayReplaceChildren(node) {
        if (node && typeof node.replaceChildren === "function") {
          node.replaceChildren();
        }
      }

      function replaySessionSeq() {
        return typeof sessionSeq === "number" ? sessionSeq : 0;
      }

      function replayFmtOffset(ms) {
        const n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) return "0.0s";
        return (n / 1000).toFixed(1) + "s";
      }

      function replayFmtSec(ms) {
        const n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) return "0ms";
        if (n < 1000) return String(Math.round(n)) + "ms";
        return (n / 1000).toFixed(1) + "s";
      }

      function replayFmtUsd(usd) {
        const n = Number(usd);
        if (!Number.isFinite(n) || n <= 0) return "$0.0000";
        return "$" + n.toFixed(4);
      }

      function setReplayPill(text, cls) {
        const pill = document.getElementById("replay-status-pill");
        if (!pill) return;
        pill.textContent = text;
        pill.className = "badge " + (cls || "family");
      }

      function setReplayStatusMessage(msg) {
        const box = document.getElementById("replay-status-out");
        if (!box) return;
        if (!msg) {
          box.textContent = "";
          box.style.display = "none";
          return;
        }
        box.textContent = msg;
        box.style.display = "block";
      }

      function setReplayExportButtonsEnabled(enabled) {
        const copyBtn = document.getElementById("replay-copy-md-btn");
        const dlBtn = document.getElementById("replay-download-md-btn");
        if (copyBtn) {
          copyBtn.disabled = !enabled;
          copyBtn.textContent = "Copy Markdown";
        }
        if (dlBtn) {
          dlBtn.disabled = !enabled;
        }
      }

      function abortActiveReplayFetch() {
        if (activeReplayAbort) {
          try {
            activeReplayAbort.abort();
          } catch {}
          activeReplayAbort = null;
        }
      }

      function setActiveSwarm(id) {
        activeReplaySwarmId = typeof id === "string" ? id.trim() : "";
        const btn = document.getElementById("swarm-replay-btn");
        if (btn) {
          btn.disabled = !activeReplaySwarmId;
        }
      }

      function setActiveArena(id) {
        activeReplayArenaId = typeof id === "string" ? id.trim() : "";
        const btn = document.getElementById("arena-replay-btn");
        if (btn) {
          btn.disabled = !activeReplayArenaId;
        }
      }

      function closeReplayModal() {
        const root = document.getElementById("replay-modal");
        const isOpen =
          replayModalOpen || Boolean(root && root.style && root.style.display !== "none");
        if (!isOpen) {
          return false;
        }
        replayReqSeq += 1;
        abortActiveReplayFetch();
        replayModalOpen = false;
        if (root && root.style) {
          root.style.display = "none";
        }
        return true;
      }

      function clearReplayModal() {
        replayReqSeq += 1;
        abortActiveReplayFetch();
        replayModalOpen = false;
        latestReplayDoc = null;
        latestReplayMd = "";
        setActiveSwarm("");
        setActiveArena("");
        setReplayExportButtonsEnabled(false);

        const titleEl = document.getElementById("replay-modal-title");
        if (titleEl) titleEl.textContent = "Replay & Markdown Export";
        setReplayPill("idle", "family");
        const metaEl = document.getElementById("replay-meta");
        if (metaEl) metaEl.textContent = "";
        setReplayStatusMessage("");
        replayReplaceChildren(document.getElementById("replay-kpis"));
        replayReplaceChildren(document.getElementById("replay-waterfall"));
        replayReplaceChildren(document.getElementById("replay-details"));
        const mdPre = document.getElementById("replay-md-pre");
        if (mdPre) {
          mdPre.textContent = "";
          mdPre.style.display = "none";
        }
        const root = document.getElementById("replay-modal");
        if (root && root.style) {
          root.style.display = "none";
        }
      }

      function renderReplayDocument(doc, markdown) {
        latestReplayDoc = doc || null;
        latestReplayMd = typeof markdown === "string" ? markdown : "";
        setReplayExportButtonsEnabled(Boolean(latestReplayMd));

        const titleEl = document.getElementById("replay-modal-title");
        if (titleEl && doc) {
          titleEl.textContent =
            (doc.kind === "arena" ? "Arena Replay · " : "Swarm Replay · ") +
            String(doc.id || "");
        }

        const statusStr = doc && doc.status ? String(doc.status) : "done";
        const statusCls =
          statusStr === "completed"
            ? "healthy"
            : statusStr === "failed" || statusStr === "cancelled"
              ? "throttled"
              : "family";
        setReplayPill(statusStr, statusCls);

        const metaEl = document.getElementById("replay-meta");
        if (metaEl && doc) {
          const parts = [];
          if (doc.topology) parts.push("topology=" + String(doc.topology));
          if (doc.taskClass) parts.push("class=" + String(doc.taskClass));
          if (doc.preset) parts.push("preset=" + String(doc.preset));
          if (doc.title) parts.push(String(doc.title));
          metaEl.textContent = parts.join(" · ");
        }

        const kpisWrap = document.getElementById("replay-kpis");
        if (kpisWrap && doc && doc.totals) {
          replayReplaceChildren(kpisWrap);
          const t = doc.totals;
          const kpiList = [
            { label: "Wall Latency", value: replayFmtSec(doc.totalDurationMs) },
            {
              label: "Spans",
              value: String(t.completedCount || 0) + "/" + String(t.spanCount || 0),
            },
            { label: "Failovers", value: String(t.failoverCount || 0) },
            { label: "Total Tokens", value: String(t.totalTokens || 0) },
            { label: "Est. Cost", value: replayFmtUsd(t.estimatedCostUsd) },
            { label: "Avoided PAYG", value: replayFmtUsd(t.estimatedAvoidedPaygUsd) },
          ];
          for (const item of kpiList) {
            const card = replayEl("div", "replay-kpi");
            card.append(replayEl("div", "replay-kpi-label", item.label));
            card.append(replayEl("div", "replay-kpi-value", item.value));
            kpisWrap.append(card);
          }
        }

        const wfWrap = document.getElementById("replay-waterfall");
        if (wfWrap && doc) {
          replayReplaceChildren(wfWrap);
          wfWrap.append(replayEl("div", "replay-section-title", "Latency Waterfall"));
          const spans = Array.isArray(doc.waterfall) ? doc.waterfall : [];
          let maxEnd = Number(doc.totalDurationMs) || 1;
          for (const s of spans) {
            const end = Number(s.startOffsetMs || 0) + Number(s.durationMs || 0);
            if (end > maxEnd) maxEnd = end;
          }
          if (maxEnd <= 0) maxEnd = 1;

          for (const s of spans) {
            const row = replayEl("div", "replay-wf-row");
            const rPrefix = typeof s.round === "number" ? "R" + String(s.round) + " " : "";
            const lbl = replayEl(
              "div",
              "replay-wf-label",
              rPrefix + String(s.label || s.id || "span"),
            );
            lbl.title =
              String(s.modelId || "") +
              (s.status ? " [" + String(s.status) + "]" : "") +
              (s.errorSummary ? " - " + String(s.errorSummary) : "");

            const track = replayEl("div", "replay-wf-track");
            const leftPct = Math.max(
              0,
              Math.min(98, (Number(s.startOffsetMs || 0) / maxEnd) * 100),
            );
            const widthPct = Math.max(
              2,
              Math.min(100 - leftPct, (Number(s.durationMs || 0) / maxEnd) * 100),
            );
            const isFailed =
              s.status === "failed" || s.status === "timed_out" || s.status === "cancelled";
            const isSynth = s.kind === "synthesizer" || s.kind === "judge";
            const barCls = isFailed
              ? "replay-wf-bar failed"
              : isSynth
                ? "replay-wf-bar synth"
                : "replay-wf-bar";
            const bar = replayEl("div", barCls);
            bar.style.left = leftPct.toFixed(1) + "%";
            bar.style.width = widthPct.toFixed(1) + "%";
            track.append(bar);

            const timingText =
              "+" +
              replayFmtOffset(s.startOffsetMs) +
              " · " +
              replayFmtSec(s.durationMs) +
              (s.ttftMs !== null && s.ttftMs !== undefined
                ? " (ttft " + replayFmtSec(s.ttftMs) + ")"
                : "");
            const timing = replayEl("div", "replay-wf-timing", timingText);

            row.append(lbl, track, timing);
            wfWrap.append(row);
          }
        }

        const detailsWrap = document.getElementById("replay-details");
        if (detailsWrap && doc) {
          replayReplaceChildren(detailsWrap);

          if (doc.debate && typeof doc.debate === "object") {
            const box = replayEl("div", "replay-detail-box");
            box.append(replayEl("div", "replay-section-title", "Debate Rounds & Highlights"));
            const rounds = Array.isArray(doc.debate.rounds) ? doc.debate.rounds : [];
            if (rounds.length > 0) {
              const rSummary = rounds
                .map(
                  (r) =>
                    "R" +
                    String(r.round) +
                    ": " +
                    String(r.completed) +
                    "/" +
                    String(r.participants) +
                    " (avg " +
                    replayFmtSec(r.avgDurationMs) +
                    ")",
                )
                .join(" | ");
              box.append(replayEl("div", "acc-sub", rSummary));
            }
            const hl = doc.debate.highlights || {};
            const sections = [
              { title: "Consensus", items: hl.consensus },
              { title: "Blind Spots", items: hl.blindSpots },
              { title: "Dissent", items: hl.dissent },
              { title: "Provenance", items: hl.provenance },
            ];
            for (const sec of sections) {
              if (Array.isArray(sec.items) && sec.items.length > 0) {
                box.append(replayEl("strong", "", sec.title));
                for (const item of sec.items) {
                  box.append(replayEl("div", "acc-sub", "• " + String(item)));
                }
              }
            }
            detailsWrap.append(box);
          }

          if (doc.judge && typeof doc.judge === "object") {
            const j = doc.judge;
            const box = replayEl("div", "replay-detail-box");
            box.append(replayEl("div", "replay-section-title", "Blind Judge Rubric"));
            box.append(
              replayEl(
                "div",
                "acc-sub",
                "Judge: " +
                  String(j.judgeModelId || "none") +
                  " [" +
                  String(j.status || "unknown") +
                  "]" +
                  (j.winnerModelId ? " · Winner: " + String(j.winnerModelId) : ""),
              ),
            );
            if (j.verdictSummary) {
              box.append(replayEl("div", "", String(j.verdictSummary)));
            }
            const scores = Array.isArray(j.scores) ? j.scores : [];
            for (const s of scores) {
              box.append(
                replayEl(
                  "div",
                  "acc-sub",
                  "[" +
                    String(s.label || "?") +
                    "] " +
                    String(s.modelId || "") +
                    " — " +
                    Number(s.overallScore || 0).toFixed(1) +
                    "/10" +
                    (s.rationale ? " · " + String(s.rationale) : ""),
                ),
              );
            }
            detailsWrap.append(box);
          }

          if (doc.synthesisSummary) {
            const box = replayEl("div", "replay-detail-box");
            box.append(replayEl("div", "replay-section-title", "Synthesis Summary"));
            box.append(replayEl("div", "acc-sub", String(doc.synthesisSummary)));
            detailsWrap.append(box);
          }
        }

        const mdPre = document.getElementById("replay-md-pre");
        if (mdPre) {
          mdPre.textContent = latestReplayMd;
          mdPre.style.display = latestReplayMd ? "block" : "none";
        }
      }

      async function openReplay(kind, runId) {
        const cleanKind = kind === "arena" ? "arena" : "swarm";
        const cleanId = typeof runId === "string" ? runId.trim() : "";
        if (!cleanId) return null;

        const reqSeq = (replayReqSeq += 1);
        const reqSession = replaySessionSeq();
        const isCurrent = () => reqSeq === replayReqSeq && reqSession === replaySessionSeq();

        abortActiveReplayFetch();
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeReplayAbort = controller;

        latestReplayDoc = null;
        latestReplayMd = "";
        setReplayExportButtonsEnabled(false);

        const root = document.getElementById("replay-modal");
        if (root && root.style) {
          root.style.display = "flex";
        }
        replayModalOpen = true;
        const titleEl = document.getElementById("replay-modal-title");
        if (titleEl) {
          titleEl.textContent =
            (cleanKind === "arena" ? "Arena Replay · " : "Swarm Replay · ") + cleanId;
        }
        const metaEl = document.getElementById("replay-meta");
        if (metaEl) metaEl.textContent = "";
        replayReplaceChildren(document.getElementById("replay-kpis"));
        replayReplaceChildren(document.getElementById("replay-waterfall"));
        replayReplaceChildren(document.getElementById("replay-details"));
        const mdPre = document.getElementById("replay-md-pre");
        if (mdPre) {
          mdPre.textContent = "";
          mdPre.style.display = "none";
        }
        setReplayPill("loading...", "family");
        setReplayStatusMessage("Loading zero-PII replay and Markdown export...");

        const basePath = cleanKind === "arena" ? "/api/arena/" : "/api/swarms/";
        const encoded = encodeURIComponent(cleanId);
        const jsonUrl = basePath + encoded + "/export?format=json";
        const mdUrl = basePath + encoded + "/export?format=md";
        const hdrs = typeof authHeaders === "function" ? authHeaders({}, false) : {};
        const fetchInit = Object.assign(
          { method: "GET", headers: hdrs },
          controller ? { signal: controller.signal } : {},
        );

        try {
          const results = await Promise.all([fetch(jsonUrl, fetchInit), fetch(mdUrl, fetchInit)]);
          if (!isCurrent()) return null;

          const jsonRes = results[0];
          const mdRes = results[1];
          if (jsonRes.status === 401 || mdRes.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401).");
            }
            return null;
          }
          if (!jsonRes.ok || !mdRes.ok) {
            const badRes = !jsonRes.ok ? jsonRes : mdRes;
            let errMsg = "Replay export failed (HTTP " + String(badRes.status) + ")";
            try {
              const errData = await badRes.json();
              if (errData && typeof errData.error === "string") {
                errMsg = errData.error;
              }
            } catch {}
            if (!isCurrent()) return null;
            setReplayPill("error", "throttled");
            setReplayStatusMessage(errMsg);
            return null;
          }

          const doc = await jsonRes.json();
          const mdText = typeof mdRes.text === "function" ? await mdRes.text() : "";
          if (!isCurrent()) return null;

          setReplayStatusMessage("");
          renderReplayDocument(doc, mdText);
          return { doc, markdown: mdText };
        } catch (err) {
          if (!isCurrent()) return null;
          setReplayPill("error", "throttled");
          setReplayStatusMessage(
            "Replay export error: " + (err && err.message ? err.message : String(err)),
          );
          return null;
        } finally {
          if (activeReplayAbort === controller) {
            activeReplayAbort = null;
          }
        }
      }

      async function copyReplayMarkdown() {
        const copyBtn = document.getElementById("replay-copy-md-btn");
        if (!latestReplayMd) return false;
        const reqSeq = replayReqSeq;
        const reqSession = replaySessionSeq();
        const isCurrent = () => reqSeq === replayReqSeq && reqSession === replaySessionSeq();
        try {
          if (
            typeof navigator !== "undefined" &&
            navigator &&
            navigator.clipboard &&
            typeof navigator.clipboard.writeText === "function"
          ) {
            await navigator.clipboard.writeText(latestReplayMd);
            if (!isCurrent()) return false;
            if (copyBtn) copyBtn.textContent = "Copied!";
            return true;
          }
        } catch {}
        if (!isCurrent()) return false;
        if (copyBtn) copyBtn.textContent = "Copy Markdown";
        return false;
      }

      function downloadReplayMarkdown() {
        if (!latestReplayMd || !latestReplayDoc) return false;
        if (
          typeof Blob !== "function" ||
          typeof URL === "undefined" ||
          !URL ||
          typeof URL.createObjectURL !== "function"
        ) {
          return false;
        }
        const safeKind = latestReplayDoc.kind === "arena" ? "arena" : "swarm";
        const safeId = String(latestReplayDoc.id || "export").replace(/[^a-zA-Z0-9._-]/g, "_");
        const blob = new Blob([latestReplayMd], { type: "text/markdown;charset=utf-8" });
        const objUrl = URL.createObjectURL(blob);
        try {
          const link = document.createElement("a");
          link.href = objUrl;
          link.download = "headrace-" + safeKind + "-" + safeId + ".md";
          if (document.body && typeof document.body.append === "function") {
            document.body.append(link);
          }
          if (typeof link.click === "function") {
            link.click();
          }
          if (typeof link.remove === "function") {
            link.remove();
          }
          return true;
        } finally {
          if (typeof URL.revokeObjectURL === "function") {
            if (typeof setTimeout === "function") {
              setTimeout(() => {
                try {
                  URL.revokeObjectURL(objUrl);
                } catch {}
              }, 1000);
            } else {
              URL.revokeObjectURL(objUrl);
            }
          }
        }
      }

      replayOn(document.getElementById("swarm-replay-btn"), "click", () => {
        if (activeReplaySwarmId) {
          void openReplay("swarm", activeReplaySwarmId);
        }
      });
      replayOn(document.getElementById("arena-replay-btn"), "click", () => {
        if (activeReplayArenaId) {
          void openReplay("arena", activeReplayArenaId);
        }
      });
      replayOn(document.getElementById("replay-close-btn"), "click", () => {
        closeReplayModal();
      });
      replayOn(document.getElementById("replay-copy-md-btn"), "click", () => {
        void copyReplayMarkdown();
      });
      replayOn(document.getElementById("replay-download-md-btn"), "click", () => {
        downloadReplayMarkdown();
      });
      replayOn(document.getElementById("replay-modal"), "click", (ev) => {
        const root = document.getElementById("replay-modal");
        if (ev && ev.target === root) {
          closeReplayModal();
        }
      });

      if (typeof document.addEventListener === "function") {
        document.addEventListener("keydown", (ev) => {
          if (ev && ev.key === "Escape") {
            closeReplayModal();
          }
        });
      }

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceReplayUi = {
          setActiveSwarm,
          setActiveArena,
          openReplay,
          closeReplayModal,
          clearReplayModal,
          copyReplayMarkdown,
          downloadReplayMarkdown,
          getLatestReplay: () => ({ doc: latestReplayDoc, markdown: latestReplayMd }),
        };
      }
    })();`;
}
