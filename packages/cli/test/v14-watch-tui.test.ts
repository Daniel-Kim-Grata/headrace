import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  HeadraceStore,
  type HostInfraHealthSnapshot,
  type LocalTelemetrySnapshot,
  QuotaAlertEngine,
  computePoolRunwayReport,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CliRuntimeDeps,
  WATCH_VIEW_TABS,
  type WatchSnapshot,
  type WatchViewTab,
  createInitialWatchTuiState,
  parseWatchKeyEvents,
  parseWatchTabFlag,
  reduceWatchKeyEvent,
  renderWatchFrame,
  renderWatchInlineKeybar,
  renderWatchTabBar,
  runCli,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "headrace-v14-watch-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function execCli(
  argv: string[],
  options?: {
    signal?: AbortSignal;
    deps?: CliRuntimeDeps;
    onRaw?: (chunk: string) => void;
  },
): Promise<{ code: number; out: string; err: string; outLines: string[]; rawOut: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const rawChunks: string[] = [];
  const code = await runCli(
    argv,
    {
      stdout: (line) => outLines.push(line),
      stderr: (line) => errLines.push(line),
      stdoutRaw: (chunk) => {
        rawChunks.push(chunk);
        options?.onRaw?.(chunk);
      },
      signal: options?.signal,
    },
    options?.deps,
  );
  return {
    code,
    out: outLines.join("\n"),
    err: errLines.join("\n"),
    outLines,
    rawOut: rawChunks.join(""),
  };
}

function assertStrictSgrClosure(rendered: string): void {
  const esc = String.fromCharCode(0x1b);
  for (const line of rendered.split("\n")) {
    let openStyle = false;
    let idx = 0;
    while (idx < line.length) {
      if (line[idx] === esc) {
        expect(line[idx + 1]).toBe("[");
        let j = idx + 2;
        while (j < line.length) {
          const ch = line[j];
          if (ch === undefined || !((ch >= "0" && ch <= "9") || ch === ";")) break;
          j += 1;
        }
        expect(line[j]).toBe("m");
        const seq = line.slice(idx, j + 1);
        openStyle = seq !== `${esc}[0m` && seq !== `${esc}[m`;
        idx = j + 1;
        continue;
      }
      idx += 1;
    }
    expect(openStyle).toBe(false);
  }
}

function makeRichV14Telemetry(nowMs: number): LocalTelemetrySnapshot {
  const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();
  return {
    capturedAt: new Date(nowMs).toISOString(),
    providers: [
      {
        provider: "antigravity",
        adapterKind: "agy_cli",
        accountId: "antigravity-host",
        label: "Antigravity (Host)",
        installed: true,
        authenticated: true,
        planTier: "ultra",
        planGroup: "agy:ultra-main",
        models: ["gemini-2.5-pro", "claude-sonnet-4-6", "gpt-5.4"],
        quotaPools: {
          gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
          "3p": { label: "Claude and GPT models", modelPatterns: ["claude-*", "gpt-*"] },
        },
        windows: [
          {
            kind: "burst_5h",
            poolId: "gemini",
            remainingFraction: 0.92,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(90 * 60_000),
          },
          {
            kind: "daily",
            poolId: "gemini",
            remainingFraction: 0.85,
            windowDurationMs: 86_400_000,
            resetsAt: iso(8 * 3_600_000),
          },
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.86,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(16 * 3_600_000),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.04,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(3.5 * 3_600_000),
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.14,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(5.5 * 86_400_000),
          },
        ],
        activeSessions: [],
        usage: [],
        useHostHome: true,
        advisories: [],
      },
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-max-1",
        label: "Claude Max #1",
        installed: true,
        authenticated: true,
        planTier: "max_20x",
        planGroup: "anthropic:sub-111111",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.0,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(45 * 60_000),
          },
          {
            kind: "weekly",
            remainingFraction: 0.18,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(3 * 86_400_000),
          },
        ],
        activeSessions: [],
        usage: [],
        useHostHome: true,
        advisories: [],
      },
      {
        provider: "openai",
        adapterKind: "codex_cli",
        accountId: "codex-pro",
        label: "Codex Pro",
        installed: true,
        authenticated: true,
        planTier: "pro",
        models: ["gpt-5.4", "gpt-5.3-codex"],
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.72,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(3 * 3_600_000),
          },
          {
            kind: "weekly",
            remainingFraction: 0.68,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(4.5 * 86_400_000),
          },
        ],
        activeSessions: [],
        usage: [],
        useHostHome: true,
        advisories: [],
      },
      {
        provider: "google",
        adapterKind: "gemini_cli",
        accountId: "gemini-pro-1",
        label: "Gemini CLI #1",
        installed: true,
        authenticated: true,
        planTier: "pro",
        models: ["gemini-2.5-pro"],
        windows: [
          {
            kind: "daily",
            remainingFraction: 0.6,
            windowDurationMs: 86_400_000,
            resetsAt: iso(12 * 3_600_000),
          },
        ],
        activeSessions: [],
        usage: [],
        useHostHome: true,
        advisories: [],
      },
      {
        provider: "openai",
        adapterKind: "codex_cli",
        accountId: "codex-backup-1",
        label: "Codex Backup #1",
        installed: true,
        authenticated: true,
        planTier: "plus",
        models: ["gpt-5.4"],
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.52,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(4 * 86_400_000),
          },
        ],
        activeSessions: [],
        usage: [],
        useHostHome: false,
        advisories: [],
      },
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-backup-2",
        label: "Claude Backup #2",
        installed: true,
        authenticated: true,
        planTier: "max_5x",
        models: ["claude-sonnet-4-6"],
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.77,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(5 * 86_400_000),
          },
        ],
        activeSessions: [],
        usage: [],
        useHostHome: false,
        advisories: [],
      },
      {
        provider: "openai",
        adapterKind: "codex_cli",
        accountId: "codex-backup-3",
        label: "Codex Backup #3",
        installed: true,
        authenticated: true,
        planTier: "plus",
        models: ["gpt-5.3-codex"],
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.44,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(3 * 86_400_000),
          },
        ],
        activeSessions: [],
        usage: [],
        useHostHome: false,
        advisories: [],
      },
      {
        provider: "local",
        adapterKind: "ollama",
        accountId: "ollama-local",
        label: "Ollama (Local)",
        installed: true,
        authenticated: true,
        planTier: "local-free",
        models: ["qwen2.5-coder:32b"],
        windows: [],
        activeSessions: [],
        usage: [],
        advisories: [],
      },
    ],
    activeSessions: [
      {
        provider: "openai",
        accountLabel: "Codex Pro (alice@example.com)",
        sessionId: "sess-active-1",
        cwd: "/Users/alice/projects/headrace",
        model: "gpt-5.4",
        status: "active",
        updatedAt: iso(-15_000),
        source: "codex_rollout",
      },
    ],
    stalledSessions: [
      {
        sessionId: "sess-stalled-1",
        tool: "claude",
        cwd: "/Users/alice/secret-org/billing-api",
        lastActivityAt: iso(-300_000),
        stopReason: "rate_limited",
        detail: "Hit 5h burst cap on /Users/alice/secret-org/billing-api for alice@example.com",
        recommendedAccountId: "codex-pro",
        recommendedModelId: "gpt-5.4",
      },
    ],
    usageByModel: [
      {
        provider: "anthropic",
        accountLabel: "Claude Max #1",
        model: "claude-opus-4-6",
        inputTokens: 120_000,
        outputTokens: 18_500,
        estimatedCostUsd: 3.185,
        turns: 14,
        windowHours: 24,
      },
      {
        provider: "openai",
        accountLabel: "Codex Pro",
        model: "gpt-5.4",
        inputTokens: 85_000,
        outputTokens: 12_000,
        estimatedCostUsd: 1.42,
        turns: 9,
        windowHours: 24,
      },
    ],
    usageByRepo: [
      {
        repo: "headrace",
        inputTokens: 150_000,
        outputTokens: 20_000,
        totalTokens: 170_000,
        estimatedCostUsd: 3.25,
        turns: 16,
        sessions: 2,
        activeSessions: 1,
        stalledSessions: 0,
        providers: ["openai", "anthropic"],
        topModels: ["claude-opus-4-6", "gpt-5.4"],
        byProvider: [],
        windowHours: 24,
      },
      {
        repo: "billing-api",
        inputTokens: 55_000,
        outputTokens: 10_500,
        totalTokens: 65_500,
        estimatedCostUsd: 1.355,
        turns: 7,
        sessions: 1,
        activeSessions: 0,
        stalledSessions: 1,
        providers: ["anthropic"],
        topModels: ["claude-opus-4-6"],
        byProvider: [],
        windowHours: 24,
      },
    ],
    totalEstimatedCostUsd: 4.605,
    ollamaModels: [{ name: "qwen2.5-coder:32b", sizeBytes: 19 * 1024 ** 3 }],
    ollamaLoadedModels: [
      {
        name: "qwen2.5-coder:32b",
        sizeBytes: 19 * 1024 ** 3,
        sizeVramBytes: 18.4 * 1024 ** 3,
      },
    ],
    advisories: [],
  };
}

function makeRichInfra(nowMs: number): HostInfraHealthSnapshot {
  return {
    capturedAt: new Date(nowMs).toISOString(),
    overallStatus: "ok",
    checks: [
      { name: "cli:agy", category: "cli", status: "ok", summary: "agy available" },
      { name: "cli:claude", category: "cli", status: "ok", summary: "claude available" },
      { name: "cli:codex", category: "cli", status: "ok", summary: "codex available" },
      { name: "agswitch", category: "account_switch", status: "ok", summary: "profile: work" },
      { name: "work-radar", category: "worktrees", status: "warn", summary: "2 dirty worktrees" },
      { name: "agent-sync", category: "sync", status: "ok", summary: "6 OK, 0 warn" },
    ],
    hostHeadroom: {
      platform: "darwin",
      arch: "arm64",
      cpuCount: 12,
      loadAvg1m: 1.5,
      totalMemoryMb: 36864,
      freeMemoryMb: 20480,
      usedMemoryPercent: 44,
      diskTotalGb: 500,
      diskAvailableGb: 180.2,
      diskUsedPercent: 64,
      swapUsedMb: 128,
      swapTotalMb: 2048,
    },
  };
}

function seedActiveAlerts(store: HeadraceStore, telemetry: LocalTelemetrySnapshot, nowMs: number) {
  store.initDirs();
  const runway = computePoolRunwayReport({
    accounts: [],
    telemetry,
    windowHours: 24,
    nowMs,
  });
  const engine = new QuotaAlertEngine({ store, homeDir: store.homeDir });
  return engine.evaluate(runway, { nowMs, persist: true });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.4.0 Pillar 1: Watch TUI key parser, reducer, 5-tab renderer, and interactive TTY loop", () => {
  it("parses single keys, coalesced chunks, and CSI/SS3 escape sequences safely without misfiring 'a' or 'c'", () => {
    // Single-key commands (both lower & upper case + Ctrl-C + Buffer)
    expect(parseWatchKeyEvents("q")).toEqual([{ type: "quit" }]);
    expect(parseWatchKeyEvents("Q")).toEqual([{ type: "quit" }]);
    expect(parseWatchKeyEvents("\u0003")).toEqual([{ type: "quit" }]);
    expect(parseWatchKeyEvents("rR")).toEqual([{ type: "refresh" }, { type: "refresh" }]);
    expect(parseWatchKeyEvents("sS")).toEqual([{ type: "sync" }, { type: "sync" }]);
    expect(parseWatchKeyEvents("aA")).toEqual([{ type: "ack_alerts" }, { type: "ack_alerts" }]);
    expect(parseWatchKeyEvents("cC")).toEqual([{ type: "toggle_color" }, { type: "toggle_color" }]);
    expect(parseWatchKeyEvents("?")).toEqual([{ type: "toggle_keybar" }]);
    expect(parseWatchKeyEvents("12345")).toEqual([
      { type: "select_tab", tab: "all" },
      { type: "select_tab", tab: "quotas" },
      { type: "select_tab", tab: "burn" },
      { type: "select_tab", tab: "alerts" },
      { type: "select_tab", tab: "sessions" },
    ]);

    // Coalesced chunk
    expect(parseWatchKeyEvents(Buffer.from("2c?", "utf8"))).toEqual([
      { type: "select_tab", tab: "quotas" },
      { type: "toggle_color" },
      { type: "toggle_keybar" },
    ]);

    // CRITICAL: CSI arrow keys & function keys NEVER misfire 'a', 'c', '1', '5', or 'q'
    expect(parseWatchKeyEvents("\x1b[A")).toEqual([]); // Up arrow MUST NOT trigger ack_alerts ('A')
    expect(parseWatchKeyEvents("\x1b[B")).toEqual([]); // Down arrow
    expect(parseWatchKeyEvents("\x1b[C")).toEqual([{ type: "next_tab" }]); // Right arrow MUST NOT trigger toggle_color ('C')
    expect(parseWatchKeyEvents("\x1b[D")).toEqual([{ type: "prev_tab" }]); // Left arrow
    expect(parseWatchKeyEvents("\x1b[1;5C")).toEqual([{ type: "next_tab" }]);
    expect(parseWatchKeyEvents("\x1b[1;5D")).toEqual([{ type: "prev_tab" }]);
    expect(parseWatchKeyEvents("\x1b[15~")).toEqual([]); // F5 MUST NOT trigger tab 1 or 5
    expect(parseWatchKeyEvents("\x1b[3~")).toEqual([]); // Delete MUST NOT trigger tab 3
    expect(parseWatchKeyEvents("\x1b[H\x1b[F")).toEqual([]); // Home/End
    expect(parseWatchKeyEvents("\x1b[<0;12;5M")).toEqual([]); // SGR mouse sequence
    expect(parseWatchKeyEvents("\x1b[15")).toEqual([]); // Truncated CSI

    // SS3 application-mode cursor & F1-F4 keys
    expect(parseWatchKeyEvents("\x1bOA")).toEqual([]); // Up SS3 MUST NOT trigger 'a'
    expect(parseWatchKeyEvents("\x1bOB")).toEqual([]);
    expect(parseWatchKeyEvents("\x1bOC")).toEqual([{ type: "next_tab" }]); // Right SS3
    expect(parseWatchKeyEvents("\x1bOD")).toEqual([{ type: "prev_tab" }]); // Left SS3
    expect(parseWatchKeyEvents("\x1bOP\x1bOQ\x1bOR\x1bOS")).toEqual([]); // F1-F4 MUST NOT trigger q/r/s!
    expect(parseWatchKeyEvents("\x1bO")).toEqual([]); // Truncated SS3

    // OSC & Alt+key sequences
    expect(parseWatchKeyEvents("\x1b]0;title with a c q\x07")).toEqual([]);
    expect(parseWatchKeyEvents("\x1ba\x1bc\x1bq")).toEqual([]);
    expect(parseWatchKeyEvents("\x1b")).toEqual([]);

    // Mixed CSI + valid single keys in one chunk
    expect(parseWatchKeyEvents("\x1b[A\x1b[C\x1b[15~4r")).toEqual([
      { type: "next_tab" },
      { type: "select_tab", tab: "alerts" },
      { type: "refresh" },
    ]);

    // parseWatchTabFlag validation
    expect(parseWatchTabFlag(undefined)).toEqual({ ok: true, value: "all" });
    expect(parseWatchTabFlag("1")).toEqual({ ok: true, value: "all" });
    expect(parseWatchTabFlag("quotas")).toEqual({ ok: true, value: "quotas" });
    expect(parseWatchTabFlag(" 3 ")).toEqual({ ok: true, value: "burn" });
    expect(parseWatchTabFlag("ALERTS")).toEqual({ ok: true, value: "alerts" });
    expect(parseWatchTabFlag("5")).toEqual({ ok: true, value: "sessions" });
    expect(parseWatchTabFlag(true).ok).toBe(false);
    expect(parseWatchTabFlag("0").ok).toBe(false);
    expect(parseWatchTabFlag("6").ok).toBe(false);
    expect(parseWatchTabFlag("invalid").ok).toBe(false);
  });

  it("reduces TUI state cleanly with single-flight guards and renders all 5 tabs with strict SGR closure across widths", async () => {
    // Reducer checks
    let state = createInitialWatchTuiState({ initialTab: "all", color: true });
    expect(state).toMatchObject({
      activeTab: "all",
      color: true,
      showKeybar: false,
      syncInFlight: false,
      ackInFlight: false,
    });

    // Selecting already-active tab is a no-op
    const sameRes = reduceWatchKeyEvent(state, { type: "select_tab", tab: "all" });
    expect(sameRes.effect).toBeUndefined();

    // Cycling tabs forward and backward wraps around all 5 tabs
    const prevWrap = reduceWatchKeyEvent(state, { type: "prev_tab" });
    expect(prevWrap.nextState.activeTab).toBe("sessions");
    expect(prevWrap.effect).toBe("rerender");
    const nextWrap = reduceWatchKeyEvent(prevWrap.nextState, { type: "next_tab" });
    expect(nextWrap.nextState.activeTab).toBe("all");
    expect(nextWrap.effect).toBe("rerender");

    // Color & keybar toggles
    const toggledColor = reduceWatchKeyEvent(state, { type: "toggle_color" });
    expect(toggledColor.nextState.color).toBe(false);
    expect(toggledColor.effect).toBe("rerender");
    const toggledKeybar = reduceWatchKeyEvent(toggledColor.nextState, { type: "toggle_keybar" });
    expect(toggledKeybar.nextState.showKeybar).toBe(true);
    expect(toggledKeybar.effect).toBe("rerender");

    // Single-flight sync & ack guards
    const syncStart = reduceWatchKeyEvent(state, { type: "sync" });
    expect(syncStart.effect).toBe("sync");
    expect(syncStart.nextState.syncInFlight).toBe(true);
    const syncDup = reduceWatchKeyEvent(syncStart.nextState, { type: "sync" });
    expect(syncDup.effect).toBe("rerender");
    expect(syncDup.nextState.syncInFlight).toBe(true);

    const ackStart = reduceWatchKeyEvent(state, { type: "ack_alerts" });
    expect(ackStart.effect).toBe("ack_alerts");
    expect(ackStart.nextState.ackInFlight).toBe(true);
    const ackDup = reduceWatchKeyEvent(ackStart.nextState, { type: "ack_alerts" });
    expect(ackDup.effect).toBe("rerender");
    expect(ackDup.nextState.ackInFlight).toBe(true);

    state = nextWrap.nextState;
    expect(reduceWatchKeyEvent(state, { type: "refresh" }).effect).toBe("refresh");
    expect(reduceWatchKeyEvent(state, { type: "quit" }).effect).toBe("quit");

    // Tab bar & inline keybar pure render checks
    const tabBarPlain = renderWatchTabBar("alerts", {
      color: false,
      width: 100,
      unackedAlerts: 3,
    });
    expect(tabBarPlain).not.toContain("\x1b");
    expect(tabBarPlain).toContain("[4:Alerts(3)]");

    const tabBarColorNarrow = renderWatchTabBar("sessions", {
      color: true,
      width: 60,
      unackedAlerts: 2,
    });
    assertStrictSgrClosure(tabBarColorNarrow);

    const compactKeybar = renderWatchInlineKeybar({ color: false, width: 100, expanded: false });
    expect(compactKeybar).toHaveLength(1);
    expect(compactKeybar[0]).not.toContain("\x1b");
    const expandedKeybar = renderWatchInlineKeybar({ color: true, width: 72, expanded: true });
    expect(expandedKeybar.length).toBeGreaterThanOrEqual(2);
    assertStrictSgrClosure(expandedKeybar.join("\n"));

    // Collect real local WatchSnapshot with rich data & active alerts
    const home = makeTempDir();
    const plistDir = makeTempDir("headrace-v14-plist-");
    const nowMs = Date.parse("2026-12-29T18:00:00.000Z");
    const store = new HeadraceStore(home);
    const telemetry = makeRichV14Telemetry(nowMs);
    const alertEval = seedActiveAlerts(store, telemetry, nowMs);
    expect(alertEval.activeAlerts.length).toBeGreaterThanOrEqual(2);

    store.appendAudit({
      timestamp: new Date(nowMs - 20_000).toISOString(),
      kind: "route",
      summary: "Routed backend_implementation -> codex-pro/gpt-5.4",
      payload: {},
    });

    const jsonRes = await execCli(
      ["watch", "--once", "--home", home, "--plist-dir", plistDir, "--json"],
      {
        deps: {
          nowMs: () => nowMs,
          collectLocalTelemetry: async () => telemetry,
          collectHostInfraHealth: async () => makeRichInfra(nowMs),
          daemon: {
            platform: "linux",
            execFile: async () => ({ stdout: "", stderr: "" }),
            fetch: async () => ({ ok: false, status: 503, text: async () => "" }),
          },
        },
      },
    );
    expect(jsonRes.code).toBe(0);
    const snap = JSON.parse(jsonRes.out) as WatchSnapshot;
    expect(snap.alerts?.summary.unacknowledged).toBeGreaterThanOrEqual(2);
    expect(snap.byRepo?.map((r) => r.repo)).toContain("headrace");
    expect(snap.byRepo?.map((r) => r.repo)).toContain("billing-api");
    expect(snap.usageByModel?.length).toBeGreaterThanOrEqual(2);
    expect(snap.activeSessions?.[0]?.cwd).toBe("headrace");
    expect(snap.stalledSessions?.[0]?.cwd).toBe("billing-api");
    // Zero-PII check on serialized snapshot
    expect(jsonRes.out).not.toContain("/Users/alice");
    expect(jsonRes.out).not.toContain("alice@example.com");

    // Verify all 5 tabs in plain mode (zero \x1b) + expected sections
    const allTabs: WatchViewTab[] = WATCH_VIEW_TABS.map((t) => t.id);
    for (const tab of allTabs) {
      const plain = renderWatchFrame(snap, {
        color: false,
        width: 104,
        tick: 1,
        intervalSec: 5,
        tab,
        showKeybar: true,
        statusMessage: "Sync failed at /Users/alice/secret with sk-ant-secret1234567890",
        statusKind: "warn",
        interactive: true,
      });
      expect(plain).not.toContain("\x1b");
      expect(plain).toContain("[r] refresh  [q] quit");
      expect(plain).toContain("Views:");
      expect(plain).toContain("Actions:");
      expect(plain).not.toContain("/Users/alice");
      expect(plain).not.toContain("alice@example.com");
      expect(plain).not.toContain("sk-ant-secret1234567890");
    }

    // Specific tab content verification
    const allFrame = renderWatchFrame(snap, { color: false, width: 104, tab: "all" });
    expect(allFrame).toContain("1. SUBSCRIPTIONS, DUAL-POOL QUOTAS & OLLAMA VRAM");
    expect(allFrame).toContain("2. QUOTA RUNWAY & ACTION ADVISORIES");
    expect(allFrame).toContain("3. BEST MODEL BY TASK CLASS");
    expect(allFrame).toContain("4. DAEMON & HOST INFRA HEALTH");
    expect(allFrame).toContain("5. RECENT ROUTING & SWARM EVENTS");

    const quotasFrame = renderWatchFrame(snap, { color: false, width: 104, tab: "quotas" });
    expect(quotasFrame).toContain("QUOTAS, DUAL-POOL WINDOWS & OLLAMA VRAM (ALL WINDOWS)");
    expect(quotasFrame).toContain("dy ["); // daily window rendered in full quotas view
    expect(quotasFrame).toContain("QUOTA RUNWAY & ACTION ADVISORIES (ALL)");
    expect(snap.runway.entries.length).toBeGreaterThan(6);
    expect(quotasFrame).toContain("Codex Backup #3"); // uncapped past 6 entries

    const burnFrame = renderWatchFrame(snap, { color: false, width: 104, tab: "burn" });
    expect(burnFrame).toContain("TOKEN & USD BURN BY MODEL");
    expect(burnFrame).toContain("claude-opus-4-6");
    expect(burnFrame).toContain("PER-REPO SPEND ATTRIBUTION");
    expect(burnFrame).toContain("headrace");
    expect(burnFrame).toContain("billing-api");
    expect(burnFrame).toContain("SPILLOVER SAVINGS & PAYG AVOIDANCE");

    const alertsFrame = renderWatchFrame(snap, { color: false, width: 104, tab: "alerts" });
    expect(alertsFrame).toContain("PROACTIVE QUOTA ALERTS");
    expect(alertsFrame).toContain("[CRIT]");
    expect(alertsFrame).toContain("[ACTIVE]");
    expect(alertsFrame).toContain("[a] ack all active alerts");

    const sessionsFrame = renderWatchFrame(snap, { color: false, width: 104, tab: "sessions" });
    expect(sessionsFrame).toContain("ACTIVE & STALLED SESSIONS");
    expect(sessionsFrame).toContain("repo=headrace");
    expect(sessionsFrame).toContain("repo=billing-api");
    expect(sessionsFrame).toContain("[rate_limited]");
    expect(sessionsFrame).toContain("handoff codex-pro/gpt-5.4");
    expect(sessionsFrame).toContain("HOST INFRASTRUCTURE & DAEMON HEALTH");
    expect(sessionsFrame).toContain("RECENT ROUTING & SWARM EVENTS");

    // Strict SGR closure invariant across widths 60, 72, 80, 104 on ALL 5 tabs!
    for (const tab of allTabs) {
      for (const width of [60, 72, 80, 104]) {
        const colored = renderWatchFrame(snap, {
          color: true,
          width,
          tick: 2,
          intervalSec: 5,
          tab,
          showKeybar: true,
          statusMessage: "Sync complete: +1 added, ~2 updated",
          statusKind: "ok",
          interactive: true,
        });
        expect(colored).toContain("\x1b[");
        assertStrictSgrClosure(colored);
      }
    }
  });

  it("handles interactive TTY instant tab switching, color/keybar toggles, single-flight local s sync & a ack, CSI safety, and clean teardown", async () => {
    const home = makeTempDir();
    const plistDir = makeTempDir("headrace-v14-tty-plist-");
    const nowMs = Date.parse("2026-12-29T18:00:00.000Z");
    const store = new HeadraceStore(home);
    const telemetry = makeRichV14Telemetry(nowMs);
    seedActiveAlerts(store, telemetry, nowMs);

    const rawModeHistory: boolean[] = [];
    const fakeStdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode(mode: boolean) {
        rawModeHistory.push(mode);
      },
    });

    let telemetryCollectCalls = 0;
    let resolveSlowSync: (() => void) | undefined;
    let syncBlockedOnce = false;
    let sleepCalls = 0;

    const deps: CliRuntimeDeps = {
      nowMs: () => nowMs,
      watchStdin: fakeStdin,
      watchStdoutIsTty: true,
      watchEnv: { NO_COLOR: "1" },
      collectLocalTelemetry: async () => {
        telemetryCollectCalls += 1;
        // On call #2 (triggered by 's' sync), pause briefly so we can verify duplicate 's' single-flight guard!
        if (telemetryCollectCalls === 2 && !syncBlockedOnce) {
          syncBlockedOnce = true;
          await new Promise<void>((resolve) => {
            resolveSlowSync = resolve;
          });
        }
        return telemetry;
      },
      collectHostInfraHealth: async () => makeRichInfra(nowMs),
      daemon: {
        platform: "linux",
        execFile: async () => ({ stdout: "", stderr: "" }),
        fetch: async () => ({ ok: false, status: 503, text: async () => "" }),
      },
      sleep: async (_ms, sig) => {
        sleepCalls += 1;
        await new Promise<void>((resolve) => {
          const onAbort = () => resolve();
          sig?.addEventListener("abort", onAbort, { once: true });

          if (sleepCalls === 1) {
            setImmediate(async () => {
              // 1. Instant tab switching via 2, 3, Right arrow (4=alerts), Left arrow (3=burn), 5, 1
              //    PLUS '?' keybar toggle & 'c' color toggle — ALL without extra telemetry collection!
              fakeStdin.write("2");
              fakeStdin.write("3");
              fakeStdin.write("\x1b[C"); // Right arrow -> tab 4 (alerts), NOT color toggle
              fakeStdin.write("\x1b[A"); // Up arrow -> ignored, MUST NOT ack alerts!
              fakeStdin.write("5");
              fakeStdin.write("?"); // show keybar
              fakeStdin.write("c"); // toggle color ON (from NO_COLOR initial false -> true)
              fakeStdin.write("c"); // toggle color back OFF
              await new Promise((r) => setImmediate(r));

              // Still only 1 telemetry collect call — tab/color/keybar switches are instantaneous!
              expect(telemetryCollectCalls).toBe(1);

              // Verify Up arrow did NOT ack alerts!
              const beforeAck = new QuotaAlertEngine({ store, homeDir: store.homeDir }).list({
                status: "open",
              });
              expect(beforeAck.summary.unacknowledged).toBeGreaterThanOrEqual(2);

              // 2. Press 's' twice rapidly to verify single-flight local sync + pool persistence
              fakeStdin.write("s");
              fakeStdin.write("s");
              await new Promise((r) => setImmediate(r));
              expect(telemetryCollectCalls).toBe(2); // single-flight: NOT 3!
              resolveSlowSync?.();
            });
          } else if (sleepCalls === 2) {
            setImmediate(async () => {
              // 3. Press 'a' on Alerts tab to acknowledge all active alerts locally
              fakeStdin.write("4");
              fakeStdin.write("a");
            });
          } else {
            setImmediate(() => {
              // 4. Press Ctrl-C (\u0003) to quit cleanly
              fakeStdin.write("\u0003");
            });
          }
        });
      },
    };

    const res = await execCli(
      ["watch", "--interval", "30", "--home", home, "--plist-dir", plistDir],
      { deps },
    );
    expect(res.code).toBe(0);
    expect(rawModeHistory).toEqual([true, false]);
    expect(res.rawOut.startsWith("\x1b[?25l")).toBe(true);
    expect(res.rawOut.endsWith("\x1b[?25h")).toBe(true);

    // Tab switches, keybar, color toggle, single-flight sync toast, and alert ack toast all rendered
    expect(res.rawOut).toContain("QUOTAS, DUAL-POOL WINDOWS & OLLAMA VRAM (ALL WINDOWS)");
    expect(res.rawOut).toContain("TOKEN & USD BURN BY MODEL");
    expect(res.rawOut).toContain("PROACTIVE QUOTA ALERTS");
    expect(res.rawOut).toContain("ACTIVE & STALLED SESSIONS");
    expect(res.rawOut).toContain("Sync already in progress...");
    expect(res.rawOut).toContain("Sync complete:");
    expect(res.rawOut).toContain("Acknowledged");
    expect(res.rawOut).toContain("active alert(s)");

    // Local sync persisted pool accounts and local ack persisted acknowledged alerts!
    expect(store.loadPool().length).toBeGreaterThanOrEqual(3);
    const afterAck = new QuotaAlertEngine({ store, homeDir: store.homeDir }).list({
      status: "open",
    });
    expect(afterAck.summary.unacknowledged).toBe(0);
    expect(afterAck.summary.acknowledged).toBeGreaterThanOrEqual(2);
  });

  it("restores terminal synchronously and idempotently on SIGINT and SIGTERM", async () => {
    const home = makeTempDir();
    const plistDir = makeTempDir("headrace-v14-sig-plist-");
    const nowMs = Date.parse("2026-12-29T18:00:00.000Z");

    for (const sigName of ["SIGINT", "SIGTERM"] as const) {
      const beforeSigint = process.listenerCount("SIGINT");
      const beforeSigterm = process.listenerCount("SIGTERM");
      const beforeExit = process.listenerCount("exit");
      const beforeResize = process.stdout.listenerCount("resize");

      const rawModeHistory: boolean[] = [];
      const fakeStdin = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode(mode: boolean) {
          rawModeHistory.push(mode);
        },
      });
      const res = await execCli(
        ["watch", "--interval", "30", "--home", home, "--plist-dir", plistDir],
        {
          deps: {
            nowMs: () => nowMs,
            watchStdin: fakeStdin,
            watchStdoutIsTty: true,
            watchEnv: { NO_COLOR: "1" },
            collectLocalTelemetry: async () => makeRichV14Telemetry(nowMs),
            collectHostInfraHealth: async () => makeRichInfra(nowMs),
            daemon: {
              platform: "linux",
              execFile: async () => ({ stdout: "", stderr: "" }),
              fetch: async () => ({ ok: false, status: 503, text: async () => "" }),
            },
            sleep: async (_ms, sig) => {
              await new Promise<void>((resolve) => {
                sig?.addEventListener("abort", () => resolve(), { once: true });
                setImmediate(() => {
                  process.emit(sigName);
                });
              });
            },
          },
        },
      );
      expect(res.code).toBe(0);
      expect(rawModeHistory).toEqual([true, false]);
      expect(res.rawOut.startsWith("\x1b[?25l")).toBe(true);
      expect(res.rawOut.endsWith("\x1b[?25h")).toBe(true);
      // Ensure cursor restore sequence is emitted AT MOST ONCE (idempotent!)
      expect(res.rawOut.split("\x1b[?25h")).toHaveLength(2);
      // Ensure zero leaked process/stdout listeners
      expect(process.listenerCount("SIGINT")).toBe(beforeSigint);
      expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm);
      expect(process.listenerCount("exit")).toBe(beforeExit);
      expect(process.stdout.listenerCount("resize")).toBe(beforeResize);
    }
  });

  it("supports gateway mode s sync & a ack with loopback admin token, graceful 403 toast, --tab alerts, and non-TTY fallback", async () => {
    const tmpDir = makeTempDir();
    const home = path.join(tmpDir, "home");
    fs.mkdirSync(path.join(home, "vault"), { recursive: true });
    const authSecret = "b".repeat(64);
    const adminSecret = "a".repeat(64);
    fs.writeFileSync(path.join(home, "vault", "gateway-auth.token"), `${authSecret}\n`, {
      mode: 0o600,
    });
    fs.writeFileSync(path.join(home, "vault", "gateway-admin.token"), `${adminSecret}\n`, {
      mode: 0o600,
    });

    let rejectAdmin = false;
    const hitMethodsAndPaths: string[] = [];
    const seenAdminHeaders: Array<string | undefined> = [];

    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${authSecret}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const method = req.method ?? "GET";
      hitMethodsAndPaths.push(`${method} ${pathname}`);

      if (method === "POST" && pathname === "/api/telemetry/sync") {
        seenAdminHeaders.push(req.headers["x-headrace-admin-token"] as string | undefined);
        if (rejectAdmin || req.headers["x-headrace-admin-token"] !== adminSecret) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: `Admin token required (rejected ${adminSecret})` }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            syncedAt: "2026-12-29T18:00:00.000Z",
            addedAccountIds: ["new-acc-1"],
            updatedAccountIds: ["codex-gw", "claude-gw"],
            skippedAccountIds: [],
            totalPoolAccounts: 3,
          }),
        );
        return;
      }

      if (method === "POST" && pathname === "/api/alerts/ack-all") {
        seenAdminHeaders.push(req.headers["x-headrace-admin-token"] as string | undefined);
        if (rejectAdmin || req.headers["x-headrace-admin-token"] !== adminSecret) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Admin access disabled in cli_only mode" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ acknowledgedCount: 2 }));
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      if (pathname === "/health") {
        res.end(JSON.stringify({ service: "headrace-gateway", status: "ok", version: "1.4.0" }));
        return;
      }
      if (pathname === "/api/pool/status") {
        res.end(JSON.stringify({ accounts: [] }));
        return;
      }
      if (pathname === "/api/usage") {
        res.end(
          JSON.stringify({
            totals: {
              localEstimatedCostUsd: 2.1,
              estimatedRescuedSpilloverUsd: 0.5,
              estimatedAvoidedPaygUsd: 1.2,
            },
            byModel: [
              {
                provider: "openai",
                accountLabel: "Codex GW",
                model: "gpt-5.4",
                inputTokens: 50_000,
                outputTokens: 8_000,
                estimatedCostUsd: 2.1,
                turns: 6,
              },
            ],
            byRepo: [
              {
                repo: "headrace",
                inputTokens: 50_000,
                outputTokens: 8_000,
                totalTokens: 58_000,
                estimatedCostUsd: 2.1,
                turns: 6,
                sessions: 1,
                activeSessions: 1,
                stalledSessions: 0,
                providers: ["openai"],
                topModels: ["gpt-5.4"],
                byProvider: [],
              },
            ],
            liveQuotas: [],
            activeSessions: [
              {
                provider: "openai",
                accountLabel: "Codex GW",
                sessionId: "gw-sess-1",
                cwd: "/Users/bob/code/headrace",
                model: "gpt-5.4",
                status: "active",
                updatedAt: "2026-12-29T18:00:00.000Z",
                source: "codex_rollout",
              },
            ],
            stalledSessions: [],
            ollamaLoadedModels: [],
          }),
        );
        return;
      }
      if (pathname === "/api/infra") {
        res.end(JSON.stringify(makeRichInfra(Date.parse("2026-12-29T18:00:00.000Z"))));
        return;
      }
      if (pathname === "/api/swarms") {
        res.end(JSON.stringify({ swarms: [] }));
        return;
      }
      if (pathname === "/api/audit") {
        res.end(JSON.stringify({ entries: [] }));
        return;
      }
      if (pathname === "/api/alerts") {
        res.end(
          JSON.stringify({
            capturedAt: "2026-12-29T18:00:00.000Z",
            thresholds: {
              warnRemainingPercent: 20,
              criticalRemainingPercent: 5,
              surplusHoursThreshold: 18,
              surplusMinRemainingPercent: 25,
              reemitCooldownMs: 3_600_000,
            },
            alerts: [
              {
                id: "alrt-gw-1",
                episodeKey: "claude-max-1:default:burst_5h",
                kind: "low_quota_critical",
                severity: "critical",
                status: "active",
                accountId: "claude-max-1",
                accountLabel: "Claude Max #1",
                provider: "anthropic",
                windowKind: "burst_5h",
                remainingPercent: 3,
                hoursUntilReset: 1.5,
                projectedHoursToExhaustion: 0.2,
                projectedRemainingAtResetPercent: 0,
                paceStatus: "burning_fast",
                title: "Claude Max #1 burst_5h critically low (3%)",
                message: "Remaining quota at 3%",
                recommendedAction: "Shift work to Codex GW",
                firstTriggeredAt: "2026-12-29T17:55:00.000Z",
                lastSeenAt: "2026-12-29T18:00:00.000Z",
                occurrenceCount: 1,
              },
            ],
            summary: {
              totalActive: 1,
              unacknowledged: 1,
              critical: 1,
              warning: 0,
              info: 0,
              acknowledged: 0,
              resolvedHistory: 0,
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp address");
    const gwUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Invalid --tab fails cleanly with exit code 1
      const badTab = await execCli(["watch", "--once", "--tab", "nope", "--home", home]);
      expect(badTab.code).toBe(1);
      expect(badTab.err).toContain("--tab");

      // 2. Non-TTY `--once --tab alerts --gateway <url>` fetches /api/alerts cleanly and never calls setRawMode
      let rawModeCalledOnNonTty = false;
      const nonTtyStdin = Object.assign(new PassThrough(), {
        isTTY: false,
        setRawMode() {
          rawModeCalledOnNonTty = true;
        },
      });
      const onceAlerts = await execCli(
        ["watch", "--once", "--tab", "alerts", "--gateway", gwUrl, "--home", home],
        {
          deps: {
            nowMs: () => Date.parse("2026-12-29T18:00:00.000Z"),
            watchStdin: nonTtyStdin,
            watchStdoutIsTty: false,
            watchEnv: { NO_COLOR: "1" },
          },
        },
      );
      expect(onceAlerts.code).toBe(0);
      expect(rawModeCalledOnNonTty).toBe(false);
      expect(onceAlerts.rawOut).toBe("");
      expect(onceAlerts.out).toContain("PROACTIVE QUOTA ALERTS");
      expect(onceAlerts.out).toContain("Claude Max #1");
      expect(onceAlerts.out).toContain("Shift work to Codex GW");
      expect(onceAlerts.out).not.toContain("\x1b");
      expect(onceAlerts.out).not.toContain(authSecret);
      expect(onceAlerts.out).not.toContain(adminSecret);
      expect(hitMethodsAndPaths).toContain("GET /api/alerts");

      // 3. Non-TTY continuous mode (piped stdout) NEVER calls setRawMode or emits cursor escapes
      const pipedAbort = new AbortController();
      const pipedRes = await execCli(
        ["watch", "--interval", "2", "--tab", "burn", "--gateway", gwUrl, "--home", home],
        {
          signal: pipedAbort.signal,
          deps: {
            nowMs: () => Date.parse("2026-12-29T18:00:00.000Z"),
            watchStdin: nonTtyStdin,
            watchStdoutIsTty: false,
            watchEnv: { NO_COLOR: "1" },
            sleep: async () => {
              pipedAbort.abort();
            },
          },
        },
      );
      expect(pipedRes.code).toBe(0);
      expect(rawModeCalledOnNonTty).toBe(false);
      expect(pipedRes.rawOut).not.toContain("\x1b[?25l");
      expect(pipedRes.out).toContain("TOKEN & USD BURN BY MODEL");
      expect(pipedRes.out).toContain("headrace");
      expect(pipedRes.out).not.toContain("/Users/bob");

      // 4. Interactive TTY gateway mode: 's' -> POST /api/telemetry/sync & 'a' -> POST /api/alerts/ack-all
      const gwStdin = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode() {},
      });
      let gwSleepCount = 0;
      const gwTtyRes = await execCli(
        ["watch", "--interval", "30", "--gateway", gwUrl, "--home", home],
        {
          deps: {
            nowMs: () => Date.parse("2026-12-29T18:00:00.000Z"),
            watchStdin: gwStdin,
            watchStdoutIsTty: true,
            watchEnv: { NO_COLOR: "1" },
            sleep: async (_ms, sig) => {
              gwSleepCount += 1;
              await new Promise<void>((resolve) => {
                sig?.addEventListener("abort", () => resolve(), { once: true });
                if (gwSleepCount === 1) {
                  setImmediate(() => gwStdin.write("s"));
                } else if (gwSleepCount === 2) {
                  setImmediate(() => gwStdin.write("a"));
                } else {
                  setImmediate(() => gwStdin.write("q"));
                }
              });
            },
          },
        },
      );
      expect(gwTtyRes.code).toBe(0);
      expect(hitMethodsAndPaths).toContain("POST /api/telemetry/sync");
      expect(hitMethodsAndPaths).toContain("POST /api/alerts/ack-all");
      expect(seenAdminHeaders).toEqual([adminSecret, adminSecret]);
      expect(gwTtyRes.rawOut).toContain("Sync complete: +1 added, ~2 updated");
      expect(gwTtyRes.rawOut).toContain("Acknowledged 2 active alert(s)");
      expect(gwTtyRes.rawOut).not.toContain(authSecret);
      expect(gwTtyRes.rawOut).not.toContain(adminSecret);

      // 5. Gateway HTTP 403 on 's' and 'a' produces graceful scrubbed toast without crashing
      rejectAdmin = true;
      const deniedStdin = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode() {},
      });
      const deniedRes = await execCli(
        ["watch", "--interval", "30", "--gateway", gwUrl, "--home", home],
        {
          deps: {
            nowMs: () => Date.parse("2026-12-29T18:00:00.000Z"),
            watchStdin: deniedStdin,
            watchStdoutIsTty: true,
            watchEnv: { NO_COLOR: "1" },
            sleep: async (_ms, sig) => {
              await new Promise<void>((resolve) => {
                sig?.addEventListener("abort", () => resolve(), { once: true });
                setImmediate(async () => {
                  deniedStdin.write("s");
                  await new Promise((r) => setTimeout(r, 40));
                  deniedStdin.write("a");
                  await new Promise((r) => setTimeout(r, 40));
                  deniedStdin.write("q");
                });
              });
            },
          },
        },
      );
      expect(deniedRes.code).toBe(0);
      expect(deniedRes.rawOut).toContain("Sync denied (HTTP 403)");
      expect(deniedRes.rawOut).toContain("Alert ack denied (HTTP 403)");
      expect(deniedRes.rawOut).not.toContain(adminSecret);
      expect(deniedRes.rawOut).not.toContain(authSecret);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
