/**
 * Safe HTML, responsive dark-mode CSS, and pure-DOM inline JS fragments for the
 * Cockpit Routing Simulator Quick-Profiles Picker (`#route-profiles-bar`) and
 * Quick Action Route profile selector (`#qa-route-profile-select`).
 *
 * Uses strictly safe DOM creation APIs compatible with browsers and minimal node:vm harnesses.
 */

export function renderProfilesStylesCss(): string {
  return `
    #route-profiles-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin-bottom: 10px;
      padding: 8px 10px;
      background: #0e131d;
      border: 1px solid var(--border);
      border-radius: 8px;
      max-width: 100%;
      min-width: 0;
    }
    #route-profile-select {
      flex: 1 1 200px;
      min-width: 0;
      max-width: 100%;
    }
    #qa-route-profile-select {
      min-width: 0;
      max-width: 100%;
    }
    #route-profile-badge {
      max-width: 100%;
      overflow-wrap: anywhere;
    }
    @media (max-width: 720px) {
      #route-profiles-bar {
        flex-direction: column;
        align-items: stretch;
      }
      #route-profile-select,
      #qa-route-profile-select,
      #route-profile-apply-btn,
      #route-profile-clear-btn {
        width: 100%;
        flex: 0 0 auto;
      }
    }
  `;
}

export function renderRouteProfilePickerHtml(): string {
  return `<div id="route-profiles-bar">
        <select id="route-profile-select" aria-label="Named Routing Profile">
          <option value="">-- Named Routing Profile --</option>
        </select>
        <button class="secondary small" id="route-profile-apply-btn" type="button">Apply Profile</button>
        <button class="secondary small" id="route-profile-clear-btn" type="button">Clear</button>
        <span class="badge muted-badge" id="route-profile-badge" style="display:none;"></span>
      </div>`;
}

export function renderQaRouteProfileSelectHtml(): string {
  return `<select id="qa-route-profile-select" aria-label="Quick Route Named Profile">
          <option value="">No profile</option>
        </select>`;
}

export function renderProfilesScriptJs(): string {
  return `(function () {
      let profilesLoadSeq = 0;
      let activeProfilesAbort = null;
      let profilesList = [];
      let activeRouteProfileId = "";
      let activeQaRouteProfileId = "";

      function isUnsafeKey(id) {
        return id === "__proto__" || id === "constructor" || id === "prototype";
      }

      function findProfileById(id) {
        if (typeof id !== "string" || !id || isUnsafeKey(id)) return null;
        for (let i = 0; i < profilesList.length; i += 1) {
          const item = profilesList[i];
          if (item && item.id === id) return item;
        }
        return null;
      }

      function abortActiveProfilesFetch() {
        if (activeProfilesAbort) {
          try {
            activeProfilesAbort.abort();
          } catch {}
          activeProfilesAbort = null;
        }
      }

      function formatProfileOptionLabel(profile) {
        const id = String(profile.id || "");
        const preset = typeof profile.preset === "string" && profile.preset ? profile.preset : "balanced";
        const tag = profile.source === "builtin" ? "built-in" : "user";
        let label = id + " (" + preset + " · " + tag + ")";
        if (profile.requireZeroDataRetention === true) {
          label += " [ZDR]";
        }
        if (typeof profile.description === "string" && profile.description.trim()) {
          label += " — " + profile.description.trim();
        }
        return label;
      }

      function updateRouteProfileBadge(profile) {
        const badge = document.getElementById("route-profile-badge");
        if (!badge) return;
        if (!profile) {
          badge.textContent = "";
          badge.style.display = "none";
          return;
        }
        const parts = ["Profile: " + String(profile.id)];
        if (typeof profile.preset === "string" && profile.preset) {
          parts.push(profile.preset);
        }
        if (profile.requireZeroDataRetention === true) {
          parts.push("ZDR");
        }
        badge.textContent = parts.join(" · ");
        badge.style.display = "inline-flex";
      }

      function populateProfileSelect(selId, placeholderText, currentValue) {
        const sel = document.getElementById(selId);
        if (!sel || typeof sel.replaceChildren !== "function") return "";
        sel.replaceChildren();

        const placeholder = document.createElement("option");
        placeholder.value = "";
        placeholder.textContent = placeholderText;
        sel.append(placeholder);

        let matched = false;
        for (let i = 0; i < profilesList.length; i += 1) {
          const p = profilesList[i];
          if (!p || typeof p.id !== "string" || !p.id || isUnsafeKey(p.id)) continue;
          const opt = document.createElement("option");
          opt.value = p.id;
          opt.textContent = formatProfileOptionLabel(p);
          sel.append(opt);
          if (p.id === currentValue) {
            matched = true;
          }
        }

        const nextVal = matched ? currentValue : "";
        sel.value = nextVal;
        return nextVal;
      }

      function renderProfilesOptions() {
        const routeSel = document.getElementById("route-profile-select");
        const prevRoute = activeRouteProfileId || (routeSel && typeof routeSel.value === "string" ? routeSel.value : "");
        const nextRoute = populateProfileSelect(
          "route-profile-select",
          "-- Named Routing Profile (" + String(profilesList.length) + ") --",
          prevRoute
        );
        if (!nextRoute) {
          activeRouteProfileId = "";
          updateRouteProfileBadge(null);
        } else if (activeRouteProfileId) {
          updateRouteProfileBadge(findProfileById(activeRouteProfileId));
        }

        const qaSel = document.getElementById("qa-route-profile-select");
        const prevQa = activeQaRouteProfileId || (qaSel && typeof qaSel.value === "string" ? qaSel.value : "");
        activeQaRouteProfileId = populateProfileSelect(
          "qa-route-profile-select",
          "No profile",
          prevQa
        );
      }

      function setSelectValueIfSupported(selectEl, nextValue) {
        if (!selectEl || typeof nextValue !== "string" || !nextValue) return false;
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

      function applyRouteProfile() {
        const sel = document.getElementById("route-profile-select");
        const chosenId = sel && typeof sel.value === "string" ? sel.value : "";
        const profile = findProfileById(chosenId);
        if (!profile) {
          clearRouteProfileSelection();
          return;
        }

        setSelectValueIfSupported(document.getElementById("route-preset"), profile.preset);
        setSelectValueIfSupported(document.getElementById("route-class"), profile.taskClass);
        setSelectValueIfSupported(document.getElementById("route-weight"), profile.weight);

        activeRouteProfileId = profile.id;
        updateRouteProfileBadge(profile);
        if (typeof runRoute === "function") {
          void runRoute();
        }
      }

      function clearRouteProfileSelection() {
        activeRouteProfileId = "";
        const sel = document.getElementById("route-profile-select");
        if (sel) sel.value = "";
        updateRouteProfileBadge(null);
        if (typeof runRoute === "function") {
          void runRoute();
        }
      }

      function handleQaProfileChange() {
        const qaSel = document.getElementById("qa-route-profile-select");
        const chosenId = qaSel && typeof qaSel.value === "string" ? qaSel.value : "";
        const profile = findProfileById(chosenId);
        if (!profile) {
          activeQaRouteProfileId = "";
          return;
        }
        activeQaRouteProfileId = profile.id;
        setSelectValueIfSupported(document.getElementById("qa-route-preset"), profile.preset);
        setSelectValueIfSupported(document.getElementById("qa-route-class"), profile.taskClass);
        setSelectValueIfSupported(document.getElementById("qa-route-weight"), profile.weight);
      }

      function clearProfilesView() {
        profilesLoadSeq += 1;
        abortActiveProfilesFetch();
        profilesList = [];
        activeRouteProfileId = "";
        activeQaRouteProfileId = "";

        const sel = document.getElementById("route-profile-select");
        if (sel && typeof sel.replaceChildren === "function") {
          sel.replaceChildren();
          const opt = document.createElement("option");
          opt.value = "";
          opt.textContent = "-- Named Routing Profile --";
          sel.append(opt);
          sel.value = "";
        }

        const qaSel = document.getElementById("qa-route-profile-select");
        if (qaSel && typeof qaSel.replaceChildren === "function") {
          qaSel.replaceChildren();
          const opt = document.createElement("option");
          opt.value = "";
          opt.textContent = "No profile";
          qaSel.append(opt);
          qaSel.value = "";
        }

        updateRouteProfileBadge(null);
      }

      async function loadProfiles() {
        const reqSeq = (profilesLoadSeq += 1);
        const reqSession = typeof sessionSeq === "number" ? sessionSeq : 0;

        abortActiveProfilesFetch();
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        activeProfilesAbort = controller;

        try {
          let res;
          if (typeof fetchJsonSafe === "function") {
            res = await fetchJsonSafe(
              "/api/profiles",
              controller ? { signal: controller.signal } : {},
              false
            );
          } else {
            try {
              const opts = controller ? { signal: controller.signal } : {};
              if (typeof authHeaders === "function") {
                opts.headers = authHeaders({}, false);
              }
              const raw = await fetch("/api/profiles", opts);
              const data = await raw.json().catch(() => null);
              if (!raw.ok) {
                res = {
                  ok: false,
                  status: raw.status,
                  data,
                  error:
                    data && typeof data === "object" && typeof data.error === "string"
                      ? data.error
                      : "Request failed (HTTP " + String(raw.status) + ")",
                };
              } else {
                res = { ok: true, status: raw.status, data, error: null };
              }
            } catch (err) {
              res = {
                ok: false,
                status: 0,
                data: null,
                error: err && err.message ? err.message : String(err),
              };
            }
          }

          if (reqSeq !== profilesLoadSeq) return null;
          if (typeof sessionSeq === "number" && reqSession !== sessionSeq) return null;

          if (res.status === 401) {
            if (typeof handleAuthExpired === "function") {
              handleAuthExpired("Gateway session expired (HTTP 401). Unlock again.");
            }
            return null;
          }

          if (!res.ok || !res.data || typeof res.data !== "object") {
            return null;
          }

          const rawList = Array.isArray(res.data.profiles)
            ? res.data.profiles
            : Array.isArray(res.data)
              ? res.data
              : [];
          const nextProfiles = [];
          for (let i = 0; i < rawList.length; i += 1) {
            const p = rawList[i];
            if (!p || typeof p !== "object" || Array.isArray(p)) continue;
            if (typeof p.id !== "string" || !p.id.trim() || isUnsafeKey(p.id.trim())) continue;
            nextProfiles.push(p);
          }

          profilesList = nextProfiles;
          renderProfilesOptions();
          return profilesList;
        } finally {
          if (activeProfilesAbort === controller) {
            activeProfilesAbort = null;
          }
        }
      }

      function getActiveRouteProfileId() {
        return activeRouteProfileId;
      }

      function getActiveQaRouteProfileId() {
        if (activeQaRouteProfileId) return activeQaRouteProfileId;
        const qaSel = document.getElementById("qa-route-profile-select");
        const val = qaSel && typeof qaSel.value === "string" ? qaSel.value : "";
        return findProfileById(val) ? val : "";
      }

      const applyBtn = document.getElementById("route-profile-apply-btn");
      if (applyBtn && typeof applyBtn.addEventListener === "function") {
        applyBtn.addEventListener("click", () => {
          applyRouteProfile();
        });
      }

      const clearBtn = document.getElementById("route-profile-clear-btn");
      if (clearBtn && typeof clearBtn.addEventListener === "function") {
        clearBtn.addEventListener("click", () => {
          clearRouteProfileSelection();
        });
      }

      const qaSelEl = document.getElementById("qa-route-profile-select");
      if (qaSelEl && typeof qaSelEl.addEventListener === "function") {
        qaSelEl.addEventListener("change", () => {
          handleQaProfileChange();
        });
      }

      if (typeof globalThis !== "undefined") {
        globalThis.__headraceProfilesUi = {
          loadProfiles,
          clearProfilesView,
          getActiveRouteProfileId,
          getActiveQaRouteProfileId,
        };
      }
    })();`;
}
