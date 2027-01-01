/**
 * Safe, zero-dependency HTML/CSS/JS fragment for the Headrace v1.3.0 Multi-Round Debate
 * Swarm controls inside the Cockpit Dashboard.
 */

export function renderDebateStylesCss(): string {
  return `
    #swarm-rounds-wrap {
      align-items: center;
      gap: 6px;
    }
    #swarm-rounds {
      width: 68px;
    }
    .debate-round-badge {
      background: rgba(245, 158, 11, 0.16);
      color: #fbbf24;
      border: 1px solid rgba(245, 158, 11, 0.35);
    }
  `;
}

export function renderDebateControlsHtml(): string {
  return `<span id="swarm-rounds-wrap" style="display:none; align-items:center; gap:6px;"><label class="acc-sub" for="swarm-rounds">Rounds (1-4):</label><input id="swarm-rounds" type="number" min="1" max="4" value="2" aria-label="Debate Rounds" style="width:68px;" /></span>`;
}

export function renderDebateScriptJs(): string {
  return `(function () {
      function parseDebateRoundsValue() {
        const input = document.getElementById("swarm-rounds");
        const raw = input && input.value !== undefined ? Number(input.value) : 2;
        if (!Number.isFinite(raw)) return 2;
        const floored = Math.floor(raw);
        if (floored < 1) return 1;
        if (floored > 4) return 4;
        return floored;
      }

      function syncDebateControls() {
        const topoEl = document.getElementById("swarm-topology");
        const wrapEl = document.getElementById("swarm-rounds-wrap");
        if (!wrapEl) return false;
        const isDebate = Boolean(topoEl && topoEl.value === "debate");
        wrapEl.style.display = isDebate ? "inline-flex" : "none";
        return isDebate;
      }

      function getDebateLaunchPatch(topology) {
        if (topology !== "debate") return {};
        return { rounds: parseDebateRoundsValue() };
      }

      const topoEl = document.getElementById("swarm-topology");
      if (topoEl && typeof topoEl.addEventListener === "function") {
        topoEl.addEventListener("change", () => {
          syncDebateControls();
        });
      }

      const roundsEl = document.getElementById("swarm-rounds");
      if (roundsEl && typeof roundsEl.addEventListener === "function") {
        roundsEl.addEventListener("change", () => {
          roundsEl.value = String(parseDebateRoundsValue());
        });
      }

      syncDebateControls();

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceDebateUi = {
          getDebateLaunchPatch,
          syncDebateControls,
        };
      }
    })();`;
}
