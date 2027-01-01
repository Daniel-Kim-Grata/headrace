/**
 * Safe, zero-dependency HTML fragment and CSP/node:vm-compatible JS controller builders
 * for the Headrace v1.1.0 Cross-Model Live A/B Arena Cockpit UI.
 *
 * Security invariants:
 * - Zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`
 * - Zero `eval`, `new Function`, `localStorage`, `sessionStorage`, `document.cookie`
 * - Zero `querySelector` / `classList` (strict minimal `node:vm` compatibility)
 * - Every `addEventListener`, `scrollIntoView`, and `focus` call is safely guarded
 */

import { renderArenaReplayTriggerHtml } from "./dashboardReplay.js";

export function renderArenaQuickTabHtml(): string {
  return `<button class="secondary small" id="qa-tab-arena">Arena</button>`;
}

export function renderArenaQuickPanelHtml(): string {
  return `<div id="qa-panel-arena" style="display:none;">
        <div class="controls" style="margin-bottom:8px;">
          <input id="qa-arena-prompt" type="text" placeholder="Quick A/B Arena prompt across models (Enter to run)..." aria-label="Quick Arena Prompt" />
          <select id="qa-arena-count" aria-label="Quick Arena Contestant Count">
            <option value="2">2 models</option>
            <option value="3" selected>3 models</option>
            <option value="4">4 models</option>
          </select>
          <label class="check"><input type="checkbox" id="qa-arena-dry-run" /> Dry Run</label>
          <button id="qa-arena-run-btn">Run Arena</button>
        </div>
        <div class="out" id="qa-arena-output" style="display:none; max-height:180px; overflow-y:auto;"></div>
      </div>`;
}

export function renderArenaCardHtml(): string {
  return `<section class="card" id="arena-card">
      <div class="dag-head" style="margin-bottom:12px;">
        <h2 style="margin:0;">Cross-Model Live A/B Arena &amp; Quality-vs-Quota Comparator</h2>
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
          <span class="badge family" id="arena-status-pill">idle</span>
          ${renderArenaReplayTriggerHtml()}
          <button class="secondary small" id="arena-refresh-btn">Recent Runs</button>
        </div>
      </div>
      <div class="controls">
        <input id="arena-prompt" type="text" placeholder="Prompt to benchmark side-by-side across models (e.g. Compare lock-free ring buffers vs bounded channels in Rust)" aria-label="Arena Prompt" />
        <select id="arena-class" aria-label="Arena Task Class">
          <option value="backend_implementation">backend_implementation</option>
          <option value="architecture_planning">architecture_planning</option>
          <option value="frontend_ui_design">frontend_ui_design</option>
          <option value="bug_triage_debugging">bug_triage_debugging</option>
          <option value="adversarial_code_review">adversarial_code_review</option>
          <option value="copy_and_scriptwriting">copy_and_scriptwriting</option>
          <option value="quant_math_modeling">quant_math_modeling</option>
          <option value="fast_indexing_grep">fast_indexing_grep</option>
        </select>
        <select id="arena-preset" aria-label="Arena Preset">
          <option value="balanced">balanced</option>
          <option value="drain_first">drain_first</option>
          <option value="quality_first">quality_first</option>
          <option value="conserve_cost">conserve_cost</option>
        </select>
      </div>
      <div class="controls">
        <input id="arena-models" type="text" placeholder="Optional CSV: model1,model2" aria-label="Arena Models CSV" />
        <input id="arena-accounts" type="text" placeholder="Optional CSV: account1,account2:pool" aria-label="Arena Accounts CSV" />
        <select id="arena-count" aria-label="Arena Contestant Count">
          <option value="2">2 contestants</option>
          <option value="3" selected>3 contestants</option>
          <option value="4">4 contestants</option>
        </select>
        <label class="check"><input type="checkbox" id="arena-judge" checked /> Blind 3rd-Family Judge</label>
        <label class="check"><input type="checkbox" id="arena-dry-run" /> Dry Run</label>
        <button id="arena-run-btn">Run Live Arena</button>
      </div>
      <div class="telemetry-strip" id="arena-recent-strip" style="display:none; margin-top:0; margin-bottom:12px;"></div>
      <div class="out" id="arena-action-out" style="display:none; margin-bottom:12px;"></div>
      <div class="telemetry-strip" id="arena-winners-strip" style="display:none; margin-bottom:12px;"></div>
      <div class="table-scroll" id="arena-table-wrap"></div>
      <div class="out" id="arena-judge-out" style="display:none; margin-top:12px;"></div>
      <div class="worker-grid" id="arena-responses-grid" style="margin-top:12px;"></div>
    </section>`;
}

export function renderArenaScriptJs(): string {
  return `(function () {
      let arenaRunSeq = 0;
      let arenaListSeq = 0;
      let activeArenaRunAbort = null;
      let activeArenaListAbort = null;

      function arenaEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function arenaOn(node, eventName, handler) {
        if (node && typeof node.addEventListener === "function") {
          node.addEventListener(eventName, handler);
        }
      }

      function arenaFmtMs(ms) {
        const n = Number(ms);
        if (ms === null || ms === undefined || !Number.isFinite(n)) return "-";
        if (n < 1000) return String(Math.round(n)) + "ms";
        return (n / 1000).toFixed(2) + "s";
      }

      function arenaFmtUsd(usd) {
        const n = Number(usd);
        if (!Number.isFinite(n) || n <= 0) return "$0.0000";
        return "$" + n.toFixed(4);
      }

      function arenaSplitCsv(raw) {
        const text = String(raw || "").trim();
        if (!text) return undefined;
        const parts = text.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
        return parts.length > 0 ? parts : undefined;
      }

      async function arenaApiRequest(url, init, includeAdmin, isCurrent) {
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

      function setArenaStatus(text, cls) {
        const pill = document.getElementById("arena-status-pill");
        if (!pill) return;
        pill.textContent = text;
        pill.className = "badge " + (cls || "family");
      }

      function showArenaMessage(text) {
        const box = document.getElementById("arena-action-out");
        if (!box) return;
        if (!text) {
          box.textContent = "";
          box.style.display = "none";
          return;
        }
        box.textContent = text;
        box.style.display = "block";
      }

      function clearArenaView() {
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceReplayUi &&
          typeof globalThis.__headraceReplayUi.setActiveArena === "function"
        ) {
          globalThis.__headraceReplayUi.setActiveArena("");
        }
        arenaRunSeq += 1;
        arenaListSeq += 1;
        if (activeArenaRunAbort) {
          try { activeArenaRunAbort.abort(); } catch {}
          activeArenaRunAbort = null;
        }
        if (activeArenaListAbort) {
          try { activeArenaListAbort.abort(); } catch {}
          activeArenaListAbort = null;
        }
        setArenaStatus("idle", "family");
        showArenaMessage("");
        const qaOut = document.getElementById("qa-arena-output");
        if (qaOut) {
          qaOut.textContent = "";
          qaOut.style.display = "none";
        }
        const recent = document.getElementById("arena-recent-strip");
        if (recent) {
          if (typeof recent.replaceChildren === "function") recent.replaceChildren();
          recent.style.display = "none";
        }
        const winners = document.getElementById("arena-winners-strip");
        if (winners) {
          if (typeof winners.replaceChildren === "function") winners.replaceChildren();
          winners.style.display = "none";
        }
        const tableWrap = document.getElementById("arena-table-wrap");
        if (tableWrap && typeof tableWrap.replaceChildren === "function") {
          tableWrap.replaceChildren();
        }
        const judgeOut = document.getElementById("arena-judge-out");
        if (judgeOut) {
          judgeOut.textContent = "";
          judgeOut.style.display = "none";
        }
        const respGrid = document.getElementById("arena-responses-grid");
        if (respGrid && typeof respGrid.replaceChildren === "function") {
          respGrid.replaceChildren();
        }
      }

      function renderArenaResult(record) {
        if (!record || typeof record !== "object") return;
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceReplayUi &&
          typeof globalThis.__headraceReplayUi.setActiveArena === "function"
        ) {
          globalThis.__headraceReplayUi.setActiveArena(
            !record.dryRun && record.arenaId ? String(record.arenaId) : "",
          );
        }
        const statusCls =
          record.status === "completed"
            ? "healthy"
            : record.status === "dry_run"
              ? "family"
              : record.status === "partial"
                ? "critical"
                : "throttled";
        setArenaStatus(
          String(record.status || "done") + (record.dryRun ? " (dry-run)" : ""),
          statusCls,
        );

        const winnersStrip = document.getElementById("arena-winners-strip");
        if (winnersStrip) {
          if (typeof winnersStrip.replaceChildren === "function") winnersStrip.replaceChildren();
          const w = record.winners && typeof record.winners === "object" ? record.winners : {};
          const items = [];
          if (w.fastest) {
            items.push({ cls: "healthy", text: "Fastest: " + w.fastest.modelId + " (" + w.fastest.metric + ")" });
          }
          const qual = w.highestQuality || w.bestQuality;
          if (qual) {
            items.push({ cls: "family", text: "Best Quality: " + qual.modelId + " (" + qual.metric + ")" });
          }
          const val = w.bestValue || w.bestQuotaValue;
          if (val) {
            items.push({ cls: "runway-surplus", text: "Best Quota Value: " + val.modelId + " (" + val.metric + ")" });
          }
          if (items.length > 0) {
            for (const item of items) {
              winnersStrip.append(arenaEl("span", "badge " + item.cls, item.text));
            }
            winnersStrip.style.display = "flex";
          } else {
            winnersStrip.style.display = "none";
          }
        }

        const scoreBySlot = new Map();
        if (record.judge && Array.isArray(record.judge.scores)) {
          for (const s of record.judge.scores) {
            if (s && typeof s.contestantIndex === "number") {
              scoreBySlot.set(s.contestantIndex, s);
            }
          }
        }

        const tableWrap = document.getElementById("arena-table-wrap");
        if (tableWrap) {
          if (typeof tableWrap.replaceChildren === "function") tableWrap.replaceChildren();
          const table = arenaEl("table", "data-table");
          const thead = arenaEl("thead");
          const headRow = arenaEl("tr");
          const cols = [
            "Slot",
            "Account / Model",
            "Family",
            "Status",
            "TTFT",
            "Wall",
            "Tok/s",
            "Tokens",
            "API Eq.",
            "Quota Impact",
            "Judge",
          ];
          for (const col of cols) {
            headRow.append(arenaEl("th", "", col));
          }
          thead.append(headRow);
          table.append(thead);

          const tbody = arenaEl("tbody");
          const contestants = Array.isArray(record.contestants) ? record.contestants : [];
          for (const c of contestants) {
            const tr = arenaEl("tr");
            tr.append(arenaEl("td", "", "#" + String((c.slotIndex || 0) + 1)));
            tr.append(arenaEl("td", "", String(c.accountId || "") + " / " + String(c.modelId || "")));
            tr.append(arenaEl("td", "", String(c.family || "")));
            tr.append(arenaEl("td", "", String(c.status || "")));
            tr.append(arenaEl("td", "", arenaFmtMs(c.ttftMs)));
            tr.append(arenaEl("td", "", arenaFmtMs(c.durationMs)));
            tr.append(
              arenaEl(
                "td",
                "",
                typeof c.tokensPerSec === "number" && Number.isFinite(c.tokensPerSec)
                  ? c.tokensPerSec.toFixed(1)
                  : "-",
              ),
            );
            const totTok = c.usage && typeof c.usage.totalTokens === "number" ? c.usage.totalTokens : 0;
            tr.append(arenaEl("td", "", totTok > 0 ? String(totTok) : "-"));
            tr.append(arenaEl("td", "", arenaFmtUsd(c.estimatedApiEquivalentUsd)));
            const qi = c.quotaImpact && typeof c.quotaImpact === "object" ? c.quotaImpact : {};
            let qiTxt = String(qi.billingKind || "");
            if (qi.billingKind === "api_payg") {
              qiTxt = "PAYG";
            } else if (qi.billingKind === "local_free") {
              qiTxt = "local (free)";
            } else if (typeof qi.afterRemainingPercent === "number") {
              const pfx = qi.poolId ? String(qi.poolId) + " " : "";
              qiTxt = pfx + qi.afterRemainingPercent.toFixed(0) + "%" + (qi.rescuedSpillover ? " SURPLUS" : "");
            }
            tr.append(arenaEl("td", "", qiTxt));
            const sc = scoreBySlot.get(c.slotIndex);
            tr.append(
              arenaEl(
                "td",
                "",
                sc && typeof sc.overallScore === "number"
                  ? sc.overallScore.toFixed(1) + "/10 (" + String(sc.label || "") + ")"
                  : "-",
              ),
            );
            tbody.append(tr);
          }
          table.append(tbody);
          tableWrap.append(table);
        }

        const judgeOut = document.getElementById("arena-judge-out");
        if (judgeOut) {
          if (record.judge && typeof record.judge === "object") {
            const j = record.judge;
            const lines = [];
            const kindLabel = j.judgeCrossFamily ? "3rd-family blind judge" : "blind judge";
            lines.push(
              "Blind Judge [" +
                String(j.status || "unknown") +
                "] " +
                (j.judgeModelId ? String(j.judgeModelId) + " (" + String(j.judgeFamily || "unknown") + ", " + kindLabel + ")" : kindLabel),
            );
            if (j.verdictSummary) {
              lines.push("Verdict: " + String(j.verdictSummary));
            }
            if (Array.isArray(j.scores) && j.scores.length > 0) {
              for (const s of j.scores) {
                lines.push(
                  "  Candidate " +
                    String(s.label || "?") +
                    " (" +
                    String(s.modelId || "") +
                    "): overall " +
                    Number(s.overallScore || 0).toFixed(1) +
                    "/10 [acc=" +
                    Number(s.accuracy || 0).toFixed(1) +
                    ", comp=" +
                    Number(s.completeness || 0).toFixed(1) +
                    ", clar=" +
                    Number(s.clarity || 0).toFixed(1) +
                    ", conc=" +
                    Number(s.conciseness || 0).toFixed(1) +
                    "]" +
                    (s.rationale ? " - " + String(s.rationale) : ""),
                );
              }
            }
            judgeOut.textContent = lines.join("\\n");
            judgeOut.style.display = "block";
          } else {
            judgeOut.textContent = "";
            judgeOut.style.display = "none";
          }
        }

        const respGrid = document.getElementById("arena-responses-grid");
        if (respGrid) {
          if (typeof respGrid.replaceChildren === "function") respGrid.replaceChildren();
          const contestants = Array.isArray(record.contestants) ? record.contestants : [];
          for (const c of contestants) {
            const box = arenaEl("div", "runway-row");
            const head = arenaEl(
              "div",
              "runway-action",
              "[" + String((c.slotIndex || 0) + 1) + "] " + String(c.accountId || "") + " / " + String(c.modelId || "") + " (" + String(c.status || "") + ")",
            );
            const bodyText =
              c.status === "completed"
                ? String(c.output || "")
                : c.status === "dry_run"
                  ? "Dry run preview - no upstream call executed."
                  : "Error: " + String(c.error || "failed");
            const body = arenaEl("pre", "runway-action-sub", bodyText);
            box.append(head);
            box.append(body);
            respGrid.append(box);
          }
        }
      }

      async function loadArenaById(arenaId) {
        const seq = (arenaRunSeq += 1);
        if (activeArenaRunAbort) {
          try { activeArenaRunAbort.abort(); } catch {}
          activeArenaRunAbort = null;
        }
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeArenaRunAbort = controller;
        try {
          const res = await arenaApiRequest(
            "/api/arena/" + encodeURIComponent(arenaId),
            {
              method: "GET",
              ...(controller ? { signal: controller.signal } : {}),
            },
            false,
            () => seq === arenaRunSeq,
          );
          if (seq !== arenaRunSeq) return;
          if (!res.ok) {
            showArenaMessage(res.error || "Failed to load arena run.");
            return;
          }
          showArenaMessage("");
          renderArenaResult(res.data);
        } finally {
          if (activeArenaRunAbort === controller) {
            activeArenaRunAbort = null;
          }
        }
      }

      async function loadRecentArenas() {
        const seq = (arenaListSeq += 1);
        if (activeArenaListAbort) {
          try { activeArenaListAbort.abort(); } catch {}
          activeArenaListAbort = null;
        }
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeArenaListAbort = controller;
        try {
          const res = await arenaApiRequest(
            "/api/arena?limit=10",
            {
              method: "GET",
              ...(controller ? { signal: controller.signal } : {}),
            },
            false,
            () => seq === arenaListSeq,
          );
          if (seq !== arenaListSeq) return;
          if (!res.ok || !res.data || !Array.isArray(res.data.runs)) {
            return;
          }
          const strip = document.getElementById("arena-recent-strip");
          if (!strip) return;
          if (typeof strip.replaceChildren === "function") strip.replaceChildren();
          if (res.data.runs.length === 0) {
            strip.style.display = "none";
            return;
          }
          strip.append(arenaEl("span", "acc-sub", "Recent Arenas:"));
          for (const run of res.data.runs.slice(0, 6)) {
            const btn = arenaEl(
              "button",
              "chip-btn",
              String(run.arenaId || "") + " (" + String(run.status || "") + ")",
            );
            arenaOn(btn, "click", () => {
              void loadArenaById(String(run.arenaId || ""));
            });
            strip.append(btn);
          }
          strip.style.display = "flex";
        } finally {
          if (activeArenaListAbort === controller) {
            activeArenaListAbort = null;
          }
        }
      }

      async function runArenaRequest(payload, outputNode) {
        const seq = (arenaRunSeq += 1);
        if (activeArenaRunAbort) {
          try { activeArenaRunAbort.abort(); } catch {}
          activeArenaRunAbort = null;
        }
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeArenaRunAbort = controller;
        setArenaStatus("running...", "family");
        showArenaMessage("Running cross-model Arena...");
        const includeAdmin = payload.dryRun !== true;
        try {
          const res = await arenaApiRequest(
            "/api/arena",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
              ...(controller ? { signal: controller.signal } : {}),
            },
            includeAdmin,
            () => seq === arenaRunSeq,
          );
          if (seq !== arenaRunSeq) return;
          if (!res.ok) {
            setArenaStatus("error", "throttled");
            const msg = res.error || "Arena request failed.";
            showArenaMessage(msg);
            if (outputNode) {
              outputNode.textContent = msg;
              outputNode.style.display = "block";
            }
            return;
          }
          showArenaMessage("");
          renderArenaResult(res.data);
          if (outputNode) {
            const w = res.data && res.data.winners ? res.data.winners : {};
            const qual = w.highestQuality || w.bestQuality;
            const val = w.bestValue || w.bestQuotaValue;
            const summary =
              "Arena " +
              String(res.data.arenaId || "") +
              " [" +
              String(res.data.status || "") +
              "]" +
              (w.fastest ? " | Fastest: " + w.fastest.modelId : "") +
              (qual ? " | Best Quality: " + qual.modelId : "") +
              (val ? " | Best Value: " + val.modelId : "");
            outputNode.textContent = summary;
            outputNode.style.display = "block";
          }
          if (payload.dryRun !== true) {
            void loadRecentArenas();
          }
        } finally {
          if (activeArenaRunAbort === controller) {
            activeArenaRunAbort = null;
          }
        }
      }

      function runArenaFromCard() {
        const promptInput = document.getElementById("arena-prompt");
        const prompt = promptInput ? String(promptInput.value || "").trim() : "";
        if (!prompt) {
          showArenaMessage("Enter a prompt to run the Cross-Model Arena.");
          return;
        }
        const classSel = document.getElementById("arena-class");
        const presetSel = document.getElementById("arena-preset");
        const countSel = document.getElementById("arena-count");
        const modelsInput = document.getElementById("arena-models");
        const accountsInput = document.getElementById("arena-accounts");
        const judgeCheck = document.getElementById("arena-judge");
        const dryCheck = document.getElementById("arena-dry-run");

        const payload = {
          prompt,
          taskClass: classSel && classSel.value ? String(classSel.value) : "backend_implementation",
          preset: presetSel && presetSel.value ? String(presetSel.value) : "balanced",
          judge: judgeCheck ? Boolean(judgeCheck.checked) : true,
          dryRun: dryCheck ? Boolean(dryCheck.checked) : false,
        };
        const models = arenaSplitCsv(modelsInput ? modelsInput.value : "");
        const accounts = arenaSplitCsv(accountsInput ? accountsInput.value : "");
        if (models) payload.models = models;
        if (accounts) payload.accounts = accounts;
        if (!models && !accounts && countSel && countSel.value) {
          const parsedCount = Number.parseInt(String(countSel.value), 10);
          if (Number.isInteger(parsedCount) && parsedCount >= 2 && parsedCount <= 4) {
            payload.count = parsedCount;
          }
        }
        void runArenaRequest(payload, null);
      }

      function runArenaFromQuickDrawer() {
        const promptInput = document.getElementById("qa-arena-prompt");
        const prompt = promptInput ? String(promptInput.value || "").trim() : "";
        const out = document.getElementById("qa-arena-output");
        if (!prompt) {
          if (out) {
            out.textContent = "Enter a prompt to run a quick Arena.";
            out.style.display = "block";
          }
          return;
        }
        const countSel = document.getElementById("qa-arena-count");
        const dryCheck = document.getElementById("qa-arena-dry-run");
        const parsedCount = countSel ? Number.parseInt(String(countSel.value || "3"), 10) : 3;
        const payload = {
          prompt,
          count: Number.isInteger(parsedCount) && parsedCount >= 2 && parsedCount <= 4 ? parsedCount : 3,
          dryRun: dryCheck ? Boolean(dryCheck.checked) : false,
          judge: true,
        };
        void runArenaRequest(payload, out);
      }

      arenaOn(document.getElementById("arena-run-btn"), "click", runArenaFromCard);
      arenaOn(document.getElementById("arena-refresh-btn"), "click", () => {
        void loadRecentArenas();
      });
      arenaOn(document.getElementById("arena-prompt"), "keydown", (ev) => {
        if (ev && ev.key === "Enter") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          runArenaFromCard();
        }
      });
      arenaOn(document.getElementById("qa-arena-run-btn"), "click", runArenaFromQuickDrawer);
      arenaOn(document.getElementById("qa-arena-prompt"), "keydown", (ev) => {
        if (ev && ev.key === "Enter") {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          runArenaFromQuickDrawer();
        }
      });

      if (typeof document.addEventListener === "function") {
        document.addEventListener("keydown", (ev) => {
          if (!ev || ev.ctrlKey || ev.metaKey || ev.altKey) return;
          const target = ev.target;
          const tag = target && target.tagName ? String(target.tagName).toUpperCase() : "";
          if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
          if (ev.key === "6") {
            if (typeof ev.preventDefault === "function") ev.preventDefault();
            const card = document.getElementById("arena-card");
            if (card && typeof card.scrollIntoView === "function") {
              card.scrollIntoView({ behavior: "smooth", block: "start" });
            }
          }
        });
      }

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceArenaUi = {
          loadRecentArenas,
          loadArenaById,
          renderArenaResult,
          clearArenaView,
          runArenaFromCard,
        };
      }
    })();`;
}
