import { benchmark } from "./routing-replay.mjs";

const args = process.argv.slice(2);
if (args.length === 0) {
  console.log("Synthetic replay. Expired and remaining are quota units, one per served task.");
  console.table(
    benchmark().scenarios.flatMap((s) =>
      s.runs.map((r) => ({
        scenario: s.name,
        policy: r.policy,
        ...r.summary,
      })),
    ),
  );
} else if (args.length === 1 && args[0] === "--json") {
  console.log(JSON.stringify(benchmark(), null, 2));
} else {
  console.error("Usage: node examples/routing-benchmark.mjs [--json]");
  process.exitCode = 1;
}
