import {
  type ModelFamily,
  type SwarmWorkerResult,
  type SwarmWorkerSpec,
  compactTextToCharBudget,
  redactPotentialSecrets,
  scrubSensitiveTelemetryText,
} from "@headrace/core";

export const DEFAULT_DEBATE_ROUNDS = 2;
export const MIN_DEBATE_ROUNDS = 1;
export const MAX_DEBATE_ROUNDS = 4;
export const MAX_DEBATE_PEER_DRAFT_CHARS = 4_500;
export const MAX_DEBATE_JUDGE_ENTRY_CHARS = 5_000;

const MIN_DEBATER_COUNT = 1;
const MAX_DEBATER_COUNT = 8;
const STRICT_ANON_LABEL_REGEX = /^Debater [A-Z]$/;
const WORKER_ROUND_SLOT_REGEX = /^debate-r(\d+)-d(\d+)$/;

export interface DebatePeerDraft {
  slot: number;
  anonymousLabel: string;
  family?: ModelFamily;
  output: string;
}

export function normalizeDebateRounds(raw: unknown): number {
  if (raw === undefined) return DEFAULT_DEBATE_ROUNDS;
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw < MIN_DEBATE_ROUNDS ||
    raw > MAX_DEBATE_ROUNDS
  ) {
    throw new Error(
      `Invalid debate rounds: must be an integer between ${MIN_DEBATE_ROUNDS} and ${MAX_DEBATE_ROUNDS}.`,
    );
  }
  return raw;
}

export function anonymizeDebaterLabel(slot: number): string {
  const safeSlot = Number.isFinite(slot) ? Math.floor(slot) : 1;
  const idx = Math.max(1, Math.min(26, safeSlot)) - 1;
  return `Debater ${String.fromCharCode(65 + idx)}`;
}

function resolveSafeAnonymousLabel(slot: number, candidateLabel?: string): string {
  if (typeof candidateLabel === "string" && STRICT_ANON_LABEL_REGEX.test(candidateLabel.trim())) {
    return candidateLabel.trim();
  }
  return anonymizeDebaterLabel(slot);
}

function inferRoundAndSlot(result: SwarmWorkerResult): { round: number; slot: number } {
  const match = WORKER_ROUND_SLOT_REGEX.exec(result.workerId);
  const parsedRound = match ? Number(match[1]) : undefined;
  const parsedSlot = match ? Number(match[2]) : undefined;
  const round =
    typeof result.round === "number" && Number.isInteger(result.round) && result.round >= 1
      ? result.round
      : (parsedRound ?? 1);
  const slot =
    typeof result.debaterSlot === "number" &&
    Number.isInteger(result.debaterSlot) &&
    result.debaterSlot >= 1
      ? result.debaterSlot
      : (parsedSlot ?? 0);
  return { round, slot };
}

export function buildDebateRound1Prompt(
  goal: string,
  anonymousLabel: string,
  customTaskPrompt?: string,
): string {
  const cleanGoal = goal.trim();
  const safeLabel = STRICT_ANON_LABEL_REGEX.test(anonymousLabel.trim())
    ? anonymousLabel.trim()
    : anonymizeDebaterLabel(1);
  const trimmedCustom = customTaskPrompt?.trim();
  const includeCustomSection = Boolean(trimmedCustom && trimmedCustom !== cleanGoal);

  const sections: string[] = [
    "# Blind Adversarial Debate — Round 1 (Independent Position)",
    `You are **${safeLabel}** in Round 1 of a blind multi-round adversarial debate. Formulate your independent position without seeing peer drafts. Be concrete, rigorous, and concise.`,
    `# Goal\n${cleanGoal}`,
  ];

  if (includeCustomSection && trimmedCustom) {
    sections.push(`# Assigned Subtask Focus\n${trimmedCustom}`);
  }

  sections.push(
    [
      "# Required Structure",
      "Provide your response using these exact four sections:",
      "1. **Proposal** — concrete solution, architecture, or decision with actionable specifics.",
      "2. **Key Assumptions & Trade-offs** — explicit assumptions, alternatives rejected, and trade-offs accepted.",
      "3. **Risks & Edge Cases** — failure modes, concurrency/security/operational risks, and mitigations.",
      "4. **Verification Criteria** — concrete tests, invariants, or measurable checks that prove correctness.",
    ].join("\n"),
  );

  return sections.join("\n\n");
}

export function buildDebateWorkers(params: {
  goal: string;
  debaterCount: number;
  rounds: number;
  baseWorkers?: readonly SwarmWorkerSpec[];
}): SwarmWorkerSpec[] {
  const cleanGoal = typeof params.goal === "string" ? params.goal.trim() : "";
  if (!cleanGoal) {
    throw new Error("Debate swarm requires a non-empty 'goal'.");
  }
  const rounds = normalizeDebateRounds(params.rounds);
  const baseWorkers =
    params.baseWorkers && params.baseWorkers.length > 0 ? params.baseWorkers : undefined;

  let count: number;
  if (baseWorkers) {
    count = Math.max(MIN_DEBATER_COUNT, Math.min(MAX_DEBATER_COUNT, baseWorkers.length));
  } else {
    if (typeof params.debaterCount !== "number" || !Number.isFinite(params.debaterCount)) {
      throw new Error(
        `Invalid debaterCount: must be a finite number between ${MIN_DEBATER_COUNT} and ${MAX_DEBATER_COUNT}.`,
      );
    }
    count = Math.max(
      MIN_DEBATER_COUNT,
      Math.min(MAX_DEBATER_COUNT, Math.floor(params.debaterCount)),
    );
  }

  const workers: SwarmWorkerSpec[] = [];

  for (let round = 1; round <= rounds; round += 1) {
    const prevRoundIds =
      round > 1
        ? Array.from({ length: count }, (_, idx) => `debate-r${round - 1}-d${idx + 1}`)
        : undefined;

    for (let slot = 1; slot <= count; slot += 1) {
      const base = baseWorkers?.[slot - 1];
      const label = anonymizeDebaterLabel(slot);
      const isRound1 = round === 1;

      const preservedBase: Partial<SwarmWorkerSpec> = {
        ...(base?.preferredModel ? { preferredModel: base.preferredModel } : {}),
        ...(base?.preferredProvider ? { preferredProvider: base.preferredProvider } : {}),
        ...(base?.preferredAccountId ? { preferredAccountId: base.preferredAccountId } : {}),
        ...(base?.effort ? { effort: base.effort } : {}),
        ...(base?.timeoutSec !== undefined ? { timeoutSec: base.timeoutSec } : {}),
        ...(base?.maxTurns !== undefined ? { maxTurns: base.maxTurns } : {}),
      };

      workers.push({
        id: `debate-r${round}-d${slot}`,
        role: isRound1 ? "researcher" : "reviewer",
        round,
        debaterSlot: slot,
        title: isRound1
          ? `Round 1 Draft — ${label}`
          : `Round ${round} Critique & Rebuttal — ${label}`,
        prompt: isRound1
          ? buildDebateRound1Prompt(cleanGoal, label, base?.prompt)
          : `[Pending Round ${round - 1} completion — hydrated dynamically with strictly anonymized peer drafts for ${label} before Round ${round} executes.]\n\nGoal: ${cleanGoal}`,
        taskClass:
          base?.taskClass ?? (isRound1 ? "architecture_planning" : "adversarial_code_review"),
        weight: base?.weight ?? "medium",
        ...(prevRoundIds ? { dependsOn: prevRoundIds } : {}),
        readOnly: true,
        ...preservedBase,
      });
    }
  }

  return workers;
}

export function buildDebateCritiquePrompt(params: {
  goal: string;
  round: number;
  totalRounds: number;
  selfSlot: number;
  selfPriorDraft: string;
  peerDrafts: readonly DebatePeerDraft[];
  selfFamily?: ModelFamily;
}): string {
  const cleanGoal = params.goal.trim();
  const selfLabel = anonymizeDebaterLabel(params.selfSlot);
  const priorRound = Math.max(1, params.round - 1);

  const safeSelfDraft = compactTextToCharBudget(
    redactPotentialSecrets(params.selfPriorDraft),
    MAX_DEBATE_PEER_DRAFT_CHARS,
  ).text;

  // Order peers so cross-family peers appear FIRST (maximizing adversarial friction),
  // without ever exposing any model ID, provider, family name, or account label in the prompt.
  const peerPriority = (peer: DebatePeerDraft): number => {
    if (params.selfFamily && peer.family) {
      return peer.family !== params.selfFamily ? 0 : 2;
    }
    if (params.selfFamily !== undefined && peer.family !== params.selfFamily) {
      return 0;
    }
    return 1;
  };

  const sortedPeers = params.peerDrafts
    .filter((p) => p.slot !== params.selfSlot)
    .slice()
    .sort((a, b) => {
      const pa = peerPriority(a);
      const pb = peerPriority(b);
      if (pa !== pb) return pa - pb;
      return a.slot - b.slot;
    });

  const sections: string[] = [
    `# Blind Adversarial Debate — Round ${params.round} of ${params.totalRounds} (Critique & Rebuttal)`,
    `You are **${selfLabel}**. Peer identities are strictly blinded. Evaluate every proposal purely on technical rigor, factual accuracy, edge-case coverage, and operational safety. Challenge weak assumptions directly and concede points where peers are stronger.`,
    `# Goal\n${cleanGoal}`,
    `# Your Previous Position (${selfLabel}, Round ${priorRound})\n${safeSelfDraft}`,
    `# Anonymized Peer Proposals (Round ${priorRound})`,
  ];

  for (const peer of sortedPeers) {
    const peerLabel = resolveSafeAnonymousLabel(peer.slot, peer.anonymousLabel);
    const peerBody = compactTextToCharBudget(
      redactPotentialSecrets(peer.output),
      MAX_DEBATE_PEER_DRAFT_CHARS,
    ).text;
    sections.push(`## ${peerLabel} (Round ${priorRound})\n${peerBody}`);
  }

  sections.push(
    [
      "# Required Structure",
      "Respond with these exact four sections:",
      "1. **Blind Spots & Flaws in Peer Proposals** — identify concrete errors, missing invariants, or unjustified assumptions in peer arguments (cite peers only as Debater A/B/...).",
      "2. **Edge Cases & Concurrency/Security Risks** — surface failure modes, race conditions, trust-boundary gaps, or operational hazards missed so far.",
      "3. **Rebuttal & Concessions** — defend sound parts of your prior position with evidence, and explicitly adopt peer improvements where warranted.",
      "4. **Revised Position** — state your updated, self-contained recommendation incorporating all valid critiques.",
    ].join("\n"),
  );

  return sections.join("\n\n");
}

export function buildDebateJudgePrompt(params: {
  goal: string;
  totalRounds: number;
  instruction: string;
  allWorkerResults: readonly SwarmWorkerResult[];
}): string {
  const cleanGoal = params.goal.trim();
  const cleanInstruction =
    params.instruction.trim() ||
    "Synthesize the multi-round adversarial debate into a definitive, battle-tested answer.";

  const indexed = params.allWorkerResults.map((result) => {
    const { round, slot } = inferRoundAndSlot(result);
    return { result, round, slot };
  });

  indexed.sort((a, b) => {
    if (a.round !== b.round) return a.round - b.round;
    if (a.slot !== b.slot) return a.slot - b.slot;
    return a.result.workerId.localeCompare(b.result.workerId);
  });

  const roundsMap = new Map<
    number,
    Array<{ result: SwarmWorkerResult; round: number; slot: number }>
  >();
  for (const item of indexed) {
    const bucket = roundsMap.get(item.round) ?? [];
    bucket.push(item);
    roundsMap.set(item.round, bucket);
  }
  const roundNumbers = [...roundsMap.keys()].sort((a, b) => a - b);

  const sections: string[] = [
    `# Goal\n${cleanGoal}`,
    [
      "# Judge / Synthesis Instructions",
      cleanInstruction,
      "",
      `This was a ${params.totalRounds}-round blind adversarial debate. Synthesize the full evolution across rounds and emit these exact four sections:`,
      "1. **Battle-Tested Consensus Answer** — the strongest unified technical recommendation surviving adversarial scrutiny.",
      "2. **Blind Spots & Edge Cases Caught in Debate** — concrete flaws, race conditions, security issues, or edge cases surfaced across rounds.",
      "3. **Dissent Log** — explicit unresolved minority positions or trade-offs, naming which Debater raised them and why you accepted or rejected each.",
      "4. **Provenance & Round Matrix** — attribute key contributions using the revealed mapping below from Debater A/B/... to modelId, family, provider, accountLabel, status, and duration.",
    ].join("\n"),
    "# Round-by-Round Debate Transcript",
  ];

  for (const roundNum of roundNumbers) {
    const entries = roundsMap.get(roundNum) ?? [];
    const roundHeading =
      roundNum === 1
        ? "## Round 1 — Independent Drafts"
        : `## Round ${roundNum} — Critiques & Rebuttals`;
    sections.push(roundHeading);

    for (const { result, slot } of entries) {
      const debaterLabel = slot >= 1 ? anonymizeDebaterLabel(slot) : result.workerId;
      if (result.status === "completed" && result.output) {
        const body = compactTextToCharBudget(
          redactPotentialSecrets(result.output),
          MAX_DEBATE_JUDGE_ENTRY_CHARS,
        ).text;
        sections.push(`### ${debaterLabel} — Round ${roundNum} (${result.status})\n${body}`);
      } else {
        const reason = scrubSensitiveTelemetryText(result.error ?? result.status).slice(0, 240);
        sections.push(
          `### ${debaterLabel} — Round ${roundNum} (${result.status})\n[Unavailable: ${reason}]`,
        );
      }
    }
  }

  // Provenance mapping revealed ONLY at the Judge's final Provenance & Round Matrix section.
  const matrixLines: string[] = [
    "# Provenance & Round Matrix (Judge Reference)",
    "| Debater | Round | Worker ID | Model | Family | Provider | Account | Status | Duration |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const { result, round, slot } of indexed) {
    const debaterLabel = slot >= 1 ? anonymizeDebaterLabel(slot) : result.workerId;
    const safeAccount = result.accountLabel
      ? scrubSensitiveTelemetryText(result.accountLabel)
      : (result.accountId ?? "unassigned");
    const duration =
      typeof result.durationMs === "number" && Number.isFinite(result.durationMs)
        ? `${result.durationMs}ms`
        : "—";
    matrixLines.push(
      `| ${debaterLabel} | R${round} | ${result.workerId} | ${result.modelId ?? "unassigned"} | ${result.family ?? "unknown"} | ${result.provider ?? "unknown"} | ${safeAccount} | ${result.status} | ${duration} |`,
    );
  }

  sections.push(matrixLines.join("\n"));
  return sections.join("\n\n");
}
