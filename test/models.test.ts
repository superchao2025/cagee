import { describe, expect, it } from "vitest";
import { parseClaudeModels, parseCodexModels, parseGrokModels } from "../src/guest/models";

describe("CLI 模型列表", () => {
  it("解析 grok models 输出", () => {
    const text = ["You are logged in.", "", "Default model: grok-5", "", "Available models:", "  * grok-5 (default)", "  - composer-2.5", "  - grok-5"].join("\n");
    expect(parseGrokModels(text)).toEqual([
      { id: "grok-5", name: "grok-5" },
      { id: "composer-2.5", name: "composer-2.5" },
    ]);
  });

  it("解析 Claude initialize 的模型，并去掉 default", () => {
    expect(
      parseClaudeModels({
        models: [
          { value: "default", displayName: "Default (recommended)" },
          { value: "sonnet[1m]", displayName: "Sonnet (1M context)" },
          { value: "haiku", displayName: "Haiku" },
        ],
      }),
    ).toEqual([
      { id: "sonnet[1m]", name: "Sonnet (1M context)" },
      { id: "haiku", name: "Haiku" },
    ]);
  });

  it("解析 Codex debug models，只保留可见项", () => {
    expect(
      parseCodexModels({
        models: [
          { slug: "gpt-reserve", display_name: "GPT-Reserve", visibility: "hide" },
          { slug: "gpt-5.6-luna", display_name: "GPT-5.6-Luna", visibility: "list" },
        ],
      }),
    ).toEqual([{ id: "gpt-5.6-luna", name: "GPT-5.6-Luna" }]);
  });
});
