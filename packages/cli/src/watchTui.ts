export type WatchViewTab = "all" | "quotas" | "burn" | "alerts" | "sessions";

export interface WatchViewTabSpec {
  readonly key: "1" | "2" | "3" | "4" | "5";
  readonly id: WatchViewTab;
  readonly label: string;
}

export const WATCH_VIEW_TABS: readonly WatchViewTabSpec[] = [
  { key: "1", id: "all", label: "All" },
  { key: "2", id: "quotas", label: "Quotas+Runway" },
  { key: "3", id: "burn", label: "Burn+Repos" },
  { key: "4", id: "alerts", label: "Alerts" },
  { key: "5", id: "sessions", label: "Sessions+Infra" },
] as const;

export type WatchKeyAction =
  | { type: "quit" }
  | { type: "refresh" }
  | { type: "sync" }
  | { type: "ack_alerts" }
  | { type: "toggle_color" }
  | { type: "toggle_keybar" }
  | { type: "select_tab"; tab: WatchViewTab }
  | { type: "next_tab" }
  | { type: "prev_tab" };

export interface WatchTuiState {
  activeTab: WatchViewTab;
  color: boolean;
  showKeybar: boolean;
  statusMessage?: string;
  statusKind?: "info" | "ok" | "warn" | "error";
  syncInFlight: boolean;
  ackInFlight: boolean;
}

const ANSI_ESC = String.fromCharCode(0x1b);

export function stripAnsiCodes(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === ANSI_ESC && text[i + 1] === "[") {
      let j = i + 2;
      while (j < text.length) {
        const ch = text[j];
        if (ch === undefined || !((ch >= "0" && ch <= "9") || ch === ";")) break;
        j += 1;
      }
      if (j < text.length && text[j] === "m") {
        i = j + 1;
        continue;
      }
    }
    out += text[i] ?? "";
    i += 1;
  }
  return out;
}

export function truncateAnsiText(text: string, maxVisibleLen: number): string {
  if (maxVisibleLen <= 0) return "";
  if (stripAnsiCodes(text).length <= maxVisibleLen) return text;

  const targetVisible = maxVisibleLen <= 1 ? maxVisibleLen : maxVisibleLen - 1;
  let out = "";
  let visible = 0;
  let hasOpenStyle = false;
  let i = 0;

  while (i < text.length && visible < targetVisible) {
    if (text[i] === ANSI_ESC && text[i + 1] === "[") {
      let j = i + 2;
      while (j < text.length) {
        const ch = text[j];
        if (ch === undefined || !((ch >= "0" && ch <= "9") || ch === ";")) break;
        j += 1;
      }
      if (j < text.length && text[j] === "m") {
        const seq = text.slice(i, j + 1);
        out += seq;
        hasOpenStyle = seq !== `${ANSI_ESC}[0m` && seq !== `${ANSI_ESC}[m`;
        i = j + 1;
        continue;
      }
    }
    out += text[i] ?? "";
    visible += 1;
    i += 1;
  }

  if (hasOpenStyle) {
    out += `${ANSI_ESC}[0m`;
  }
  return maxVisibleLen <= 1 ? out : `${out}…`;
}

export function parseWatchTabFlag(
  raw: string | boolean | undefined,
): { ok: true; value: WatchViewTab } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: "all" };
  if (typeof raw !== "string") {
    return {
      ok: false,
      error: "Flag '--tab' must be one of: all, quotas, burn, alerts, sessions (or 1-5).",
    };
  }
  const normalized = raw.trim().toLowerCase();
  const byKey = WATCH_VIEW_TABS.find((t) => t.key === normalized || t.id === normalized);
  if (!byKey) {
    return {
      ok: false,
      error: `Invalid '--tab' value '${raw}'. Expected: all, quotas, burn, alerts, sessions (or 1-5).`,
    };
  }
  return { ok: true, value: byKey.id };
}

/**
 * Byte/char-safe raw TTY input parser.
 * Recognizes single-key commands (q/Q/Ctrl-C, r/R, s/S, a/A, c/C, ?, 1-5) and
 * parses complete CSI (`\x1b[...`), SS3 (`\x1bO...`), and OSC (`\x1b]...`) escape
 * sequences FIRST so arrow keys (`\x1b[A` Up, `\x1b[C` Right) and function keys
 * (`\x1b[15~`, `\x1bOQ`) NEVER misfire single-character bindings (`a`, `c`, `1`, `5`, `q`).
 * Maps Left (`\x1b[D` / `\x1bOD`) -> `prev_tab` and Right (`\x1b[C` / `\x1bOC`) -> `next_tab`.
 */
export function parseWatchKeyEvents(chunk: Buffer | string): WatchKeyAction[] {
  const str = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
  const actions: WatchKeyAction[] = [];
  let i = 0;

  while (i < str.length) {
    const code = str.charCodeAt(i);

    // Handle ESC sequences BEFORE matching any single-character keys.
    if (code === 0x1b) {
      const next = str[i + 1];

      // CSI sequence: ESC [ <param bytes 0x30..0x3f>* <intermediate 0x20..0x2f>* <final 0x40..0x7e>
      if (next === "[") {
        let j = i + 2;
        while (j < str.length) {
          const b = str.charCodeAt(j);
          if (b >= 0x30 && b <= 0x3f) {
            j += 1;
          } else {
            break;
          }
        }
        const paramEnd = j;
        while (j < str.length) {
          const b = str.charCodeAt(j);
          if (b >= 0x20 && b <= 0x2f) {
            j += 1;
          } else {
            break;
          }
        }
        if (j < str.length) {
          const finalCode = str.charCodeAt(j);
          if (finalCode >= 0x40 && finalCode <= 0x7e) {
            const params = str.slice(i + 2, paramEnd);
            const hasIntermediates = j > paramEnd;
            const finalChar = str[j];
            if (!hasIntermediates && (params === "" || /^1(;\d+)?$/.test(params))) {
              if (finalChar === "C") {
                actions.push({ type: "next_tab" });
              } else if (finalChar === "D") {
                actions.push({ type: "prev_tab" });
              }
            }
            i = j + 1;
            continue;
          }
        }
        // Truncated/malformed CSI at end of chunk: discard remainder safely.
        i = str.length;
        continue;
      }

      // SS3 sequence: ESC O <single byte> (application-mode arrows & F1-F4)
      if (next === "O") {
        if (i + 2 < str.length) {
          const ss3Final = str[i + 2];
          if (ss3Final === "C") {
            actions.push({ type: "next_tab" });
          } else if (ss3Final === "D") {
            actions.push({ type: "prev_tab" });
          }
          i += 3;
        } else {
          i = str.length;
        }
        continue;
      }

      // OSC sequence: ESC ] ... (BEL | ESC \)
      if (next === "]") {
        let j = i + 2;
        while (j < str.length) {
          if (str.charCodeAt(j) === 0x07) {
            j += 1;
            break;
          }
          if (str.charCodeAt(j) === 0x1b && str[j + 1] === "\\") {
            j += 2;
            break;
          }
          j += 1;
        }
        i = j;
        continue;
      }

      // Alt+<char> sequence (consume pair if next char is not another ESC) or lone ESC.
      if (next !== undefined && next !== ANSI_ESC) {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    const ch = str[i];
    switch (ch) {
      case "\u0003":
      case "q":
      case "Q":
        actions.push({ type: "quit" });
        break;
      case "r":
      case "R":
        actions.push({ type: "refresh" });
        break;
      case "s":
      case "S":
        actions.push({ type: "sync" });
        break;
      case "a":
      case "A":
        actions.push({ type: "ack_alerts" });
        break;
      case "c":
      case "C":
        actions.push({ type: "toggle_color" });
        break;
      case "?":
        actions.push({ type: "toggle_keybar" });
        break;
      case "1":
        actions.push({ type: "select_tab", tab: "all" });
        break;
      case "2":
        actions.push({ type: "select_tab", tab: "quotas" });
        break;
      case "3":
        actions.push({ type: "select_tab", tab: "burn" });
        break;
      case "4":
        actions.push({ type: "select_tab", tab: "alerts" });
        break;
      case "5":
        actions.push({ type: "select_tab", tab: "sessions" });
        break;
      default:
        break;
    }
    i += 1;
  }

  return actions;
}

export function createInitialWatchTuiState(options: {
  initialTab?: WatchViewTab;
  color: boolean;
  showKeybar?: boolean;
}): WatchTuiState {
  return {
    activeTab: options.initialTab ?? "all",
    color: options.color,
    showKeybar: options.showKeybar ?? false,
    syncInFlight: false,
    ackInFlight: false,
  };
}

export function reduceWatchKeyEvent(
  state: WatchTuiState,
  action: WatchKeyAction,
): {
  nextState: WatchTuiState;
  effect?: "quit" | "refresh" | "sync" | "ack_alerts" | "rerender";
} {
  switch (action.type) {
    case "quit":
      return { nextState: state, effect: "quit" };

    case "refresh":
      return { nextState: state, effect: "refresh" };

    case "sync":
      if (state.syncInFlight) {
        return {
          nextState: {
            ...state,
            statusMessage: "Sync already in progress...",
            statusKind: "info",
          },
          effect: "rerender",
        };
      }
      return {
        nextState: {
          ...state,
          syncInFlight: true,
          statusMessage: "Syncing local telemetry...",
          statusKind: "info",
        },
        effect: "sync",
      };

    case "ack_alerts":
      if (state.ackInFlight) {
        return {
          nextState: {
            ...state,
            statusMessage: "Alert acknowledgement already in progress...",
            statusKind: "info",
          },
          effect: "rerender",
        };
      }
      return {
        nextState: {
          ...state,
          ackInFlight: true,
          statusMessage: "Acknowledging active alerts...",
          statusKind: "info",
        },
        effect: "ack_alerts",
      };

    case "toggle_color":
      return {
        nextState: {
          ...state,
          color: !state.color,
        },
        effect: "rerender",
      };

    case "toggle_keybar":
      return {
        nextState: {
          ...state,
          showKeybar: !state.showKeybar,
        },
        effect: "rerender",
      };

    case "select_tab":
      if (state.activeTab === action.tab) {
        return { nextState: state };
      }
      return {
        nextState: {
          ...state,
          activeTab: action.tab,
        },
        effect: "rerender",
      };

    case "next_tab": {
      const idx = WATCH_VIEW_TABS.findIndex((t) => t.id === state.activeTab);
      const safeIdx = idx >= 0 ? idx : 0;
      const nextTab = WATCH_VIEW_TABS[(safeIdx + 1) % WATCH_VIEW_TABS.length] ?? WATCH_VIEW_TABS[0];
      if (!nextTab) return { nextState: state };
      return {
        nextState: {
          ...state,
          activeTab: nextTab.id,
        },
        effect: "rerender",
      };
    }

    case "prev_tab": {
      const idx = WATCH_VIEW_TABS.findIndex((t) => t.id === state.activeTab);
      const safeIdx = idx >= 0 ? idx : 0;
      const prevTab =
        WATCH_VIEW_TABS[(safeIdx - 1 + WATCH_VIEW_TABS.length) % WATCH_VIEW_TABS.length] ??
        WATCH_VIEW_TABS[0];
      if (!prevTab) return { nextState: state };
      return {
        nextState: {
          ...state,
          activeTab: prevTab.id,
        },
        effect: "rerender",
      };
    }
  }
}

export function renderWatchTabBar(
  activeTab: WatchViewTab,
  options: { color: boolean; width: number; unackedAlerts?: number },
): string {
  const safeWidth = Math.max(40, Math.floor(options.width));
  const unacked =
    typeof options.unackedAlerts === "number" &&
    Number.isFinite(options.unackedAlerts) &&
    options.unackedAlerts > 0
      ? Math.floor(options.unackedAlerts)
      : 0;

  const segments = WATCH_VIEW_TABS.map((spec) => {
    const alertBadge = spec.id === "alerts" && unacked > 0 ? `(${unacked})` : "";
    const text = `${spec.key}:${spec.label}${alertBadge}`;
    if (spec.id === activeTab) {
      return options.color ? `${ANSI_ESC}[1;36m[${text}]${ANSI_ESC}[0m` : `[${text}]`;
    }
    if (spec.id === "alerts" && unacked > 0) {
      return options.color ? `${ANSI_ESC}[33m${text}${ANSI_ESC}[0m` : text;
    }
    return options.color ? `${ANSI_ESC}[2m${text}${ANSI_ESC}[0m` : text;
  });

  const prefix = options.color ? `${ANSI_ESC}[2mTabs:${ANSI_ESC}[0m ` : "Tabs: ";
  return truncateAnsiText(`${prefix}${segments.join("  ")}`, safeWidth);
}

export function renderWatchInlineKeybar(options: {
  color: boolean;
  width: number;
  expanded: boolean;
}): string[] {
  const safeWidth = Math.max(40, Math.floor(options.width));
  const styleKey = (key: string): string =>
    options.color ? `${ANSI_ESC}[1;36m${key}${ANSI_ESC}[0m` : key;
  const styleDim = (text: string): string =>
    options.color ? `${ANSI_ESC}[2m${text}${ANSI_ESC}[0m` : text;

  if (!options.expanded) {
    const compact = `${styleDim("Keys:")} ${styleKey("[1-5/←→]")} tabs  ${styleKey("[r]")} refresh  ${styleKey("[s]")} sync  ${styleKey("[a]")} ack  ${styleKey("[c]")} color  ${styleKey("[?]")} keys  ${styleKey("[q]")} quit`;
    return [truncateAnsiText(compact, safeWidth)];
  }

  const line1 = `${styleDim("Views:")}   ${styleKey("[1]")} All  ${styleKey("[2]")} Quotas+Runway  ${styleKey("[3]")} Burn+Repos  ${styleKey("[4]")} Alerts  ${styleKey("[5]")} Sessions+Infra  ${styleKey("[←/→]")} Cycle`;
  const line2 = `${styleDim("Actions:")} ${styleKey("[r]")} Refresh  ${styleKey("[s]")} Sync local telemetry  ${styleKey("[a]")} Ack active alerts  ${styleKey("[c]")} Color  ${styleKey("[?]")} Hide keys  ${styleKey("[q/Ctrl-C]")} Quit`;
  return [truncateAnsiText(line1, safeWidth), truncateAnsiText(line2, safeWidth)];
}
