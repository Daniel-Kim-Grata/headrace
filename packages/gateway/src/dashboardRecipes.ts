/**
 * Safe HTML, CSS, and pure-DOM inline JS fragments for the Cockpit Swarm Mission Control
 * Reusable Parameterized Swarm Recipes picker and editor (`#swarm-recipes-bar`).
 * Uses strictly safe DOM creation APIs compatible with browsers and minimal node:vm harnesses.
 */

export function renderRecipesStylesCss(): string {
  return `
    .recipes-bar {
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      margin-bottom: 14px;
      display: grid;
      gap: 10px;
    }
    .recipes-head-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    #swarm-recipe-select {
      flex: 1 1 240px;
      min-width: 200px;
    }
    .recipes-desc {
      margin: 0;
      line-height: 1.45;
    }
    .recipes-vars-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 8px;
    }
    .recipes-var-field {
      display: grid;
      gap: 4px;
    }
    .recipes-save-box {
      margin-bottom: 0;
    }
    .recipes-status {
      margin: 0;
    }
  `;
}

export function renderRecipesPickerHtml(): string {
  return `<div class="recipes-bar" id="swarm-recipes-bar">
        <div class="recipes-head-row">
          <span class="badge memory">RECIPES</span>
          <select id="swarm-recipe-select" aria-label="Swarm Recipe">
            <option value="">-- Select a Swarm Recipe --</option>
          </select>
          <button class="secondary small" id="swarm-recipe-apply-btn" disabled>Apply to Form</button>
          <button class="small" id="swarm-recipe-run-btn" disabled>Run Recipe</button>
          <button class="danger small" id="swarm-recipe-delete-btn" style="display:none;">Delete Recipe</button>
        </div>
        <div class="acc-sub recipes-desc" id="swarm-recipe-desc">Choose a built-in or saved recipe to prefill or run a multi-model swarm.</div>
        <div class="recipes-vars-grid" id="swarm-recipe-vars" style="display:none;"></div>
        <div class="out recipes-status" id="swarm-recipe-status" style="display:none;"></div>
        <details class="post-box recipes-save-box" id="recipe-save-box" style="display:none;">
          <summary>+ Save Current Swarm Setup as Reusable Recipe</summary>
          <div class="controls">
            <input id="recipe-save-id" placeholder="Recipe ID (e.g. my-pr-check)" aria-label="New Recipe ID" />
            <input id="recipe-save-name" placeholder="Display Name (e.g. My PR Check)" aria-label="New Recipe Name" />
          </div>
          <div class="controls">
            <input id="recipe-save-desc" placeholder="Short description (optional)" aria-label="New Recipe Description" />
            <input id="recipe-save-goal-tpl" placeholder="Goal template (e.g. Review {{workspace}}: {{goal}})" aria-label="New Recipe Goal Template" />
            <button class="small" id="recipe-save-btn">Save Recipe</button>
          </div>
        </details>
      </div>`;
}

export function renderRecipesScriptJs(): string {
  return `(function () {
      let recipesLoadSeq = 0;
      let recipesActionSeq = 0;
      let recipesLoadAbort = null;
      let recipesList = [];
      let recipeVarInputs = [];
      let selectedRecipeId = "";
      let recipesBusy = false;

      function recipesEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function recipesCanMutate() {
        return typeof canMutateAdmin === "function" ? canMutateAdmin() : false;
      }

      function setRecipeStatus(msg) {
        const out = document.getElementById("swarm-recipe-status");
        if (!out) return;
        if (!msg) {
          out.textContent = "";
          out.style.display = "none";
          return;
        }
        out.textContent = msg;
        out.style.display = "block";
      }

      function findSelectedRecipe() {
        const sel = document.getElementById("swarm-recipe-select");
        const id = sel && typeof sel.value === "string" ? sel.value : selectedRecipeId;
        if (!id) return null;
        for (let i = 0; i < recipesList.length; i += 1) {
          if (recipesList[i] && recipesList[i].id === id) {
            return recipesList[i];
          }
        }
        return null;
      }

      function syncAdminState() {
        const editable = recipesCanMutate();
        const selected = findSelectedRecipe();
        const saveBox = document.getElementById("recipe-save-box");
        const saveBtn = document.getElementById("recipe-save-btn");
        const delBtn = document.getElementById("swarm-recipe-delete-btn");
        const applyBtn = document.getElementById("swarm-recipe-apply-btn");
        const runBtn = document.getElementById("swarm-recipe-run-btn");

        if (saveBox) {
          saveBox.style.display = editable ? "" : "none";
        }
        if (saveBtn) {
          saveBtn.disabled = !editable || recipesBusy;
        }
        if (delBtn) {
          const canDelete = Boolean(editable && selected && selected.source === "user");
          delBtn.style.display = canDelete ? "" : "none";
          delBtn.disabled = !canDelete || recipesBusy;
        }
        if (applyBtn) {
          applyBtn.disabled = !selected || recipesBusy;
        }
        if (runBtn) {
          runBtn.disabled = !selected || recipesBusy;
        }
      }

      function renderSelectedRecipe() {
        const sel = document.getElementById("swarm-recipe-select");
        selectedRecipeId = sel && typeof sel.value === "string" ? sel.value : "";
        const selected = findSelectedRecipe();
        const descEl = document.getElementById("swarm-recipe-desc");
        const varsWrap = document.getElementById("swarm-recipe-vars");

        recipeVarInputs = [];
        if (varsWrap && typeof varsWrap.replaceChildren === "function") {
          varsWrap.replaceChildren();
        }

        if (!selected) {
          if (descEl) {
            descEl.textContent =
              "Choose a built-in or saved recipe to prefill or run a multi-model swarm.";
          }
          if (varsWrap) varsWrap.style.display = "none";
          syncAdminState();
          return;
        }

        const metaParts = [selected.topology, "preset=" + selected.preset];
        if (Array.isArray(selected.workers) && selected.workers.length > 0) {
          metaParts.push(String(selected.workers.length) + " workers");
        } else if (selected.topology === "debate") {
          metaParts.push(
            String(selected.fanoutCount || 3) + " debaters x " + String(selected.debateRounds || 2) + " rounds"
          );
        }
        if (descEl) {
          descEl.textContent =
            (selected.description ? selected.description + " · " : "") + "[" + metaParts.join(" · ") + "]";
        }

        const vars = Array.isArray(selected.variables) ? selected.variables : [];
        if (varsWrap) {
          if (vars.length === 0) {
            varsWrap.style.display = "none";
          } else {
            varsWrap.style.display = "grid";
            for (let i = 0; i < vars.length; i += 1) {
              const v = vars[i];
              if (!v || typeof v.name !== "string") continue;
              const field = recipesEl("div", "recipes-var-field");
              const lbl = recipesEl("label", "acc-sub", v.name + (v.required ? " *" : ""));
              const inp = document.createElement("input");
              inp.setAttribute("type", "text");
              inp.setAttribute("aria-label", "Recipe variable " + v.name);
              inp.setAttribute("data-recipe-var", v.name);
              inp.placeholder =
                v.name === "goal"
                  ? (v.description || "Goal") + " (defaults to Swarm Goal below)"
                  : v.description || v.name;
              inp.value = typeof v.defaultValue === "string" ? v.defaultValue : "";
              field.append(lbl, inp);
              varsWrap.append(field);
              recipeVarInputs.push({
                name: v.name,
                required: Boolean(v.required),
                defaultValue: typeof v.defaultValue === "string" ? v.defaultValue : "",
                inputEl: inp,
              });
            }
          }
        }
        syncAdminState();
      }

      function renderRecipeOptions() {
        const sel = document.getElementById("swarm-recipe-select");
        if (!sel || typeof sel.replaceChildren !== "function") return;
        const prevValue = selectedRecipeId || (typeof sel.value === "string" ? sel.value : "");
        sel.replaceChildren();

        const placeholderOpt = document.createElement("option");
        placeholderOpt.value = "";
        placeholderOpt.textContent = "-- Select a Swarm Recipe (" + String(recipesList.length) + ") --";
        sel.append(placeholderOpt);

        let stillPresent = false;
        for (let i = 0; i < recipesList.length; i += 1) {
          const r = recipesList[i];
          if (!r || typeof r.id !== "string") continue;
          const opt = document.createElement("option");
          opt.value = r.id;
          const badge = r.source === "builtin" ? "[built-in]" : "[user]";
          opt.textContent = String(r.name || r.id) + " " + badge;
          sel.append(opt);
          if (r.id === prevValue) stillPresent = true;
        }

        sel.value = stillPresent ? prevValue : "";
        renderSelectedRecipe();
      }

      async function loadRecipes() {
        if (recipesLoadAbort && typeof recipesLoadAbort.abort === "function") {
          try { recipesLoadAbort.abort(); } catch {}
          recipesLoadAbort = null;
        }
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        recipesLoadAbort = controller;
        const reqSeq = ++recipesLoadSeq;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;

        const res = await fetchJsonSafe(
          "/api/recipes",
          controller ? { signal: controller.signal } : undefined
        );
        if (recipesLoadAbort === controller) {
          recipesLoadAbort = null;
        }
        if (reqSeq !== recipesLoadSeq) return false;
        if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return false;

        if (res.status === 401) {
          if (typeof handleAuthExpired === "function") {
            handleAuthExpired("Gateway authentication required (HTTP 401).");
          }
          return false;
        }
        if (!res.ok) {
          setRecipeStatus(res.error || "Failed to load swarm recipes.");
          return false;
        }
        recipesList = res.data && Array.isArray(res.data.recipes) ? res.data.recipes : [];
        setRecipeStatus("");
        renderRecipeOptions();
        return true;
      }

      function applySelectedRecipe() {
        const selected = findSelectedRecipe();
        if (!selected) return;
        if (
          typeof globalThis !== "undefined" &&
          globalThis.__headraceSwarmHost &&
          typeof globalThis.__headraceSwarmHost.applyRecipeToForm === "function"
        ) {
          globalThis.__headraceSwarmHost.applyRecipeToForm(selected);
        }
        const swarmGoalEl = document.getElementById("swarm-goal");
        for (let i = 0; i < recipeVarInputs.length; i += 1) {
          const ref = recipeVarInputs[i];
          if (ref && ref.name === "goal" && ref.inputEl) {
            const val = String(ref.inputEl.value || "").trim();
            if (val && swarmGoalEl && !String(swarmGoalEl.value || "").trim()) {
              swarmGoalEl.value = val;
            }
          }
        }
        setRecipeStatus("Applied recipe '" + selected.id + "' to Swarm Mission Control.");
      }

      async function runSelectedRecipe() {
        const selected = findSelectedRecipe();
        if (!selected || recipesBusy) return;
        const vars = {};
        const swarmGoalEl = document.getElementById("swarm-goal");
        const fallbackGoal = swarmGoalEl && typeof swarmGoalEl.value === "string"
          ? swarmGoalEl.value.trim()
          : "";

        for (let i = 0; i < recipeVarInputs.length; i += 1) {
          const ref = recipeVarInputs[i];
          if (!ref || !ref.inputEl) continue;
          let val = typeof ref.inputEl.value === "string" ? ref.inputEl.value.trim() : "";
          if (!val && ref.name === "goal" && fallbackGoal) {
            val = fallbackGoal;
          }
          if (!val && ref.defaultValue) {
            val = ref.defaultValue;
          }
          if (val) {
            vars[ref.name] = val;
          }
        }

        const dryRunEl = document.getElementById("swarm-dry-run");
        const dryRun = Boolean(dryRunEl && dryRunEl.checked);
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const reqAction = ++recipesActionSeq;
        recipesBusy = true;
        syncAdminState();
        setRecipeStatus((dryRun ? "Planning" : "Launching") + " recipe '" + selected.id + "'...");

        try {
          const res = await fetchJsonSafe(
            "/api/recipes/" + encodeURIComponent(selected.id) + "/run",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ vars, dryRun }),
            },
            !dryRun
          );
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return;
          if (reqAction !== recipesActionSeq) return;
          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return;
          }
          if (!res.ok) {
            setRecipeStatus("Recipe run error: " + (res.error || "failed"));
            return;
          }
          if (
            typeof globalThis !== "undefined" &&
            globalThis.__headraceSwarmHost &&
            typeof globalThis.__headraceSwarmHost.adoptLaunchedSwarmResult === "function"
          ) {
            globalThis.__headraceSwarmHost.adoptLaunchedSwarmResult(res.data);
          }
          setRecipeStatus(
            (res.data && res.data.dryRun ? "Dry-run planned" : "Launched") +
              " recipe '" +
              selected.id +
              "' (" +
              String((res.data && res.data.swarmId) || "ok") +
              ")."
          );
        } finally {
          if (
            (typeof sessionSeq !== "number" || reqSession === sessionSeq) &&
            reqAction === recipesActionSeq
          ) {
            recipesBusy = false;
            syncAdminState();
          }
        }
      }

      async function deleteSelectedRecipe() {
        const selected = findSelectedRecipe();
        if (!selected || selected.source !== "user" || !recipesCanMutate() || recipesBusy) return;
        const deletedId = selected.id;
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const reqAction = ++recipesActionSeq;
        recipesBusy = true;
        syncAdminState();
        try {
          const res = await fetchJsonSafe(
            "/api/recipes/" + encodeURIComponent(deletedId),
            { method: "DELETE" },
            true
          );
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return;
          if (reqAction !== recipesActionSeq) return;
          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return;
          }
          if (!res.ok) {
            setRecipeStatus("Delete error: " + (res.error || "failed"));
            return;
          }
          selectedRecipeId = "";
          const reloaded = await loadRecipes();
          if (
            !reloaded ||
            (typeof sessionSeq === "number" && reqSession !== sessionSeq) ||
            reqAction !== recipesActionSeq
          ) {
            return;
          }
          setRecipeStatus("Deleted user recipe '" + deletedId + "'.");
        } finally {
          if (
            (typeof sessionSeq !== "number" || reqSession === sessionSeq) &&
            reqAction === recipesActionSeq
          ) {
            recipesBusy = false;
            syncAdminState();
          }
        }
      }

      async function saveCurrentRecipe() {
        if (!recipesCanMutate() || recipesBusy) {
          setRecipeStatus("Admin authorization required to save recipes.");
          return;
        }
        const idEl = document.getElementById("recipe-save-id");
        const nameEl = document.getElementById("recipe-save-name");
        const descEl = document.getElementById("recipe-save-desc");
        const tplEl = document.getElementById("recipe-save-goal-tpl");
        const topoEl = document.getElementById("swarm-topology");
        const presetEl = document.getElementById("swarm-preset");
        const parEl = document.getElementById("swarm-parallel");
        const cfEl = document.getElementById("swarm-cross-family");
        const roundsEl = document.getElementById("swarm-rounds");
        const swarmGoalEl = document.getElementById("swarm-goal");

        const id = idEl && typeof idEl.value === "string" ? idEl.value.trim() : "";
        const name = nameEl && typeof nameEl.value === "string" ? nameEl.value.trim() : "";
        const description = descEl && typeof descEl.value === "string" ? descEl.value.trim() : "";
        let goalTemplate = tplEl && typeof tplEl.value === "string" ? tplEl.value.trim() : "";
        if (!goalTemplate && swarmGoalEl && typeof swarmGoalEl.value === "string") {
          goalTemplate = swarmGoalEl.value.trim();
        }
        if (!goalTemplate) {
          goalTemplate = "{{goal}}";
        }
        if (!id || !name) {
          setRecipeStatus("Provide Recipe ID and Display Name to save a recipe.");
          return;
        }

        const topology = (topoEl && topoEl.value) || "fanout";
        const preset = (presetEl && presetEl.value) || "balanced";
        const maxParallelNum = parEl ? Math.floor(Number(parEl.value)) : 3;
        const maxParallel =
          Number.isFinite(maxParallelNum) && maxParallelNum >= 1 && maxParallelNum <= 8
            ? maxParallelNum
            : 3;
        const crossFamily = cfEl ? Boolean(cfEl.checked) : true;

        const varRe = /\\{\\{\\s*([a-zA-Z][a-zA-Z0-9_-]{0,31})\\s*\\}\\}/g;
        const seenVars = Object.create(null);
        const variables = [];
        let m = varRe.exec(goalTemplate);
        while (m !== null) {
          const vn = m[1];
          if (vn && !seenVars[vn]) {
            seenVars[vn] = true;
            if (vn === "workspace") {
              variables.push({
                name: "workspace",
                description: "Safe workspace or repository identifier",
                required: false,
                defaultValue: "default-workspace",
              });
            } else {
              variables.push({
                name: vn,
                description: "Value for " + vn,
                required: true,
              });
            }
          }
          m = varRe.exec(goalTemplate);
        }

        const payload = {
          id,
          name,
          description,
          topology,
          preset,
          maxParallel,
          crossFamily,
          runSynthesizer: true,
          variables,
          goalTemplate,
        };
        if (topology === "debate") {
          const rNum = roundsEl ? Math.floor(Number(roundsEl.value)) : 2;
          payload.debateRounds =
            Number.isFinite(rNum) && rNum >= 1 && rNum <= 4 ? rNum : 2;
        }

        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;
        const reqAction = ++recipesActionSeq;
        recipesBusy = true;
        syncAdminState();
        try {
          const res = await fetchJsonSafe(
            "/api/recipes",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            },
            true
          );
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return;
          if (reqAction !== recipesActionSeq) return;
          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return;
          }
          if (!res.ok) {
            setRecipeStatus("Save error: " + (res.error || "failed"));
            return;
          }
          if (idEl) idEl.value = "";
          if (nameEl) nameEl.value = "";
          if (descEl) descEl.value = "";
          if (tplEl) tplEl.value = "";
          const savedId = (res.data && res.data.recipe && res.data.recipe.id) || id;
          selectedRecipeId = savedId;
          const reloaded = await loadRecipes();
          if (
            !reloaded ||
            (typeof sessionSeq === "number" && reqSession !== sessionSeq) ||
            reqAction !== recipesActionSeq
          ) {
            return;
          }
          setRecipeStatus("Saved reusable recipe '" + savedId + "'.");
        } finally {
          if (
            (typeof sessionSeq !== "number" || reqSession === sessionSeq) &&
            reqAction === recipesActionSeq
          ) {
            recipesBusy = false;
            syncAdminState();
          }
        }
      }

      function clearRecipesView() {
        recipesLoadSeq += 1;
        recipesActionSeq += 1;
        if (recipesLoadAbort && typeof recipesLoadAbort.abort === "function") {
          try { recipesLoadAbort.abort(); } catch {}
          recipesLoadAbort = null;
        }
        recipesBusy = false;
        recipesList = [];
        recipeVarInputs = [];
        selectedRecipeId = "";

        const sel = document.getElementById("swarm-recipe-select");
        if (sel && typeof sel.replaceChildren === "function") {
          sel.replaceChildren();
          const opt = document.createElement("option");
          opt.value = "";
          opt.textContent = "-- Locked --";
          sel.append(opt);
          sel.value = "";
        }
        const descEl = document.getElementById("swarm-recipe-desc");
        if (descEl) descEl.textContent = "Unlock the gateway to browse and run swarm recipes.";
        const varsWrap = document.getElementById("swarm-recipe-vars");
        if (varsWrap && typeof varsWrap.replaceChildren === "function") {
          varsWrap.replaceChildren();
          varsWrap.style.display = "none";
        }
        for (const fieldId of [
          "recipe-save-id",
          "recipe-save-name",
          "recipe-save-desc",
          "recipe-save-goal-tpl",
        ]) {
          const fieldEl = document.getElementById(fieldId);
          if (fieldEl) fieldEl.value = "";
        }
        setRecipeStatus("");
        syncAdminState();
      }

      const selEl = document.getElementById("swarm-recipe-select");
      if (selEl && typeof selEl.addEventListener === "function") {
        selEl.addEventListener("change", () => {
          setRecipeStatus("");
          renderSelectedRecipe();
        });
      }
      const applyBtn = document.getElementById("swarm-recipe-apply-btn");
      if (applyBtn && typeof applyBtn.addEventListener === "function") {
        applyBtn.addEventListener("click", () => {
          applySelectedRecipe();
        });
      }
      const runBtn = document.getElementById("swarm-recipe-run-btn");
      if (runBtn && typeof runBtn.addEventListener === "function") {
        runBtn.addEventListener("click", () => {
          void runSelectedRecipe();
        });
      }
      const delBtn = document.getElementById("swarm-recipe-delete-btn");
      if (delBtn && typeof delBtn.addEventListener === "function") {
        delBtn.addEventListener("click", () => {
          void deleteSelectedRecipe();
        });
      }
      const saveBtn = document.getElementById("recipe-save-btn");
      if (saveBtn && typeof saveBtn.addEventListener === "function") {
        saveBtn.addEventListener("click", () => {
          void saveCurrentRecipe();
        });
      }

      syncAdminState();

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceRecipesUi = {
          loadRecipes,
          clearRecipesView,
          syncAdminState,
        };
      }
    })();`;
}
