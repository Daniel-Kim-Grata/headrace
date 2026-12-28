import { describe, expect, it } from "vitest";
import { lookupModelSpec } from "../src/index.js";

describe("which models can read images", () => {
  it.each([
    ["qwen2.5vl:7b", true],
    ["qwen/qwen3-vl-235b", true],
    ["llava:13b", true],
    ["llama3.2-vision", true],
    ["gemma3:12b", true],
    ["gpt-6", true],
    ["gpt-4.1", true],
    ["gpt-4", false],
    ["claude-next", true],
    ["llama3.3:70b", false],
    ["openai/gpt-oss-120b", false],
    ["o3-mini", false],
    ["devlab-7b", false],
  ])("%s: %s", (model, sees) => {
    expect(lookupModelSpec(model).capabilities.includes("vision")).toBe(sees);
  });
});
