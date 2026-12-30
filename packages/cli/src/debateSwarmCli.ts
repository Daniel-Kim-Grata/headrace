import type {
  ModelFamily,
  SwarmRunRecord,
  SwarmTopology,
  SwarmWorkerResult,
  SwarmWorkerSpec,
} from "@headrace/core";
import { anonymizeDebaterLabel } from "@headrace/sandboxes";

const WORKER_ROUND_SLOT_REGEX = /^debate-r(\d+)-d(\d+)$/;

function inferRoundFromWorkerId(workerId: string): number | undefined {
  const match = WORKER_ROUND_SLOT_REGEX.exec(workerId);
  return match ? Number(match[1]) : undefined;
}

function inferSlotFromWorkerId(workerId: string): number | undefined {
  const match = WORKER_ROUND_SLOT_REGEX.exec(workerId);
  return match ? Number(match[2]) : undefined;
}

export function parseDebateRoundsFlag(
  raw: string | boolean | undefined,
  mode: SwarmTopology,
): { ok: true; rounds?: number } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true };
  }
  if (mode !== "debate") {
    return { ok: false, error: "Flag '--rounds' is only supported with '--mode debate'." };
  }
  if (typeof raw !== "string" || !/^[1-4]$/.test(raw.trim())) {
    return { ok: false, error: "Flag '--rounds' must be an integer between 1 and 4." };
  }
  return { ok: true, rounds: Number(raw.trim()) };
}

export function buildDebateWorkersWithModels(
  goal: string,
  requestedModels: readonly string[],
): SwarmWorkerSpec[] {
  return requestedModels.slice(0, 8).map((modelId, idx) => {
    const slot = idx + 1;
    const label = anonymizeDebaterLabel(slot);
    return {
      id: `debater-${slot}`,
      role: "researcher" as const,
      title: `${label} (${modelId})`,
      prompt: goal,
      taskClass: "architecture_planning" as const,
      weight: "medium" as const,
      preferredModel: modelId,
      debaterSlot: slot,
      readOnly: true,
    };
  });
}

export function formatDebateWorkerLine(result: SwarmWorkerResult): string {
  const roundNum = result.round ?? inferRoundFromWorkerId(result.workerId);
  const slotNum = result.debaterSlot ?? inferSlotFromWorkerId(result.workerId);
  const roundTag = roundNum !== undefined ? `[R${roundNum}]` : "[R?]";
  const debaterLabel = slotNum !== undefined ? anonymizeDebaterLabel(slotNum) : result.workerId;
  const target = result.accountId
    ? `${result.accountId}/${result.modelId ?? "?"}`
    : (result.modelId ?? "unassigned");
  const fam = result.family ? ` [${result.family}]` : "";
  const dur =
    typeof result.durationMs === "number" && Number.isFinite(result.durationMs)
      ? ` ${result.durationMs}ms`
      : "";
  return `  • ${roundTag.padEnd(4)} ${debaterLabel.padEnd(10)} ${result.status.padEnd(10)} ${target}${fam}${dur}`;
}

export function formatDebateSwarmFooter(record: SwarmRunRecord): string[] {
  const perRound = new Map<number, { total: number; completed: number; skipped: number }>();
  const families = new Set<ModelFamily>();

  for (const r of record.results) {
    const roundNum = r.round ?? inferRoundFromWorkerId(r.workerId) ?? 1;
    const stats = perRound.get(roundNum) ?? { total: 0, completed: 0, skipped: 0 };
    stats.total += 1;
    if (r.status === "completed") {
      stats.completed += 1;
      if (r.family) families.add(r.family);
    } else if (r.status === "skipped") {
      stats.skipped += 1;
    }
    perRound.set(roundNum, stats);
  }

  if (record.synthesis?.status === "completed" && record.synthesis.family) {
    families.add(record.synthesis.family);
  }

  const roundNumbers = [...perRound.keys()].sort((a, b) => a - b);
  const plannedRounds =
    record.spec.debateRounds ?? (roundNumbers.length > 0 ? Math.max(...roundNumbers) : 1);
  const roundsCompleted = roundNumbers.filter(
    (rn) => (perRound.get(rn)?.completed ?? 0) > 0,
  ).length;

  const survivorsSummary = roundNumbers
    .map((rn) => {
      const s = perRound.get(rn) ?? { total: 0, completed: 0, skipped: 0 };
      const suffix = s.completed === 0 && s.skipped === s.total ? " skipped" : "";
      return `R${rn}: ${s.completed}/${s.total}${suffix}`;
    })
    .join(", ");

  const familyList = [...families].join(", ") || "none";
  return [
    "─".repeat(96),
    `Debate Summary · rounds completed: ${roundsCompleted}/${plannedRounds} · survivors: ${survivorsSummary || "none"} · families: [${familyList}]`,
  ];
}
