import { describe, expect, it } from "vitest";
import { parseClaudeModels, parseCodexModels, parseCursorModels } from "../src/guest/models";

describe("CLI 模型列表", () => {
  it("解析 Cursor models 输出", () => {
    const text = [
      "Available models",
      "",
      "auto - Auto (default)",
      "composer-2.5 - Composer 2.5",
      "claude-opus-5-high - Claude Opus 5 1M  (current)",
      "Tip: use --model <id>",
    ].join("\n");
    expect(parseCursorModels(text)).toEqual([
      { id: "auto", name: "Auto" },
      { id: "composer-2.5", name: "Composer 2.5" },
      { id: "claude-opus-5-high", name: "Claude Opus 5 1M" },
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
