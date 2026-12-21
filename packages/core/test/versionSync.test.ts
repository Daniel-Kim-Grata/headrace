import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HEADRACE_VERSION } from "../src/index.js";

describe("Workspace release version and OSS manifest hygiene", () => {
  it("keeps HEADRACE_VERSION synced across root and all 5 workspace package.json manifests", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const manifestPaths = [
      path.join(repoRoot, "package.json"),
      path.join(repoRoot, "packages/core/package.json"),
      path.join(repoRoot, "packages/adapters/package.json"),
      path.join(repoRoot, "packages/sandboxes/package.json"),
      path.join(repoRoot, "packages/gateway/package.json"),
      path.join(repoRoot, "packages/cli/package.json"),
    ];

    for (const filePath of manifestPaths) {
      const pkg = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
        version: string;
        license: string;
        repository?: { url?: string };
        dependencies?: Record<string, string>;
      };
      expect(pkg.version).toBe(HEADRACE_VERSION);
      expect(pkg.license).toBe("Apache-2.0");
      expect(pkg.repository?.url).toBe("git+https://github.com/Daniel-Kim-Grata/headrace.git");

      for (const [depName, depVer] of Object.entries(pkg.dependencies ?? {})) {
        if (depName.startsWith("@headrace/")) {
          expect(depVer).toBe(HEADRACE_VERSION);
        }
      }
    }
  });
});
