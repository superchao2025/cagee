import { describe, expect, it } from "vitest";
import { choiceCategory, choiceName } from "../src/renderer/chatLabels";

describe("对话选项名称", () => {
  it("各工具的默认模型和默认强度都叫默认", () => {
    expect(choiceName("Default (recommended)", "model", "default")).toBe("默认");
    expect(choiceName("Auto", "model", "default[]")).toBe("默认");
    expect(choiceName("Default", "thought_level", "default")).toBe("默认");
    expect(choiceName("Auto", "thought_level", "auto")).toBe("默认");
    expect(choiceName("Medium (default)", "thought_level", "medium")).toBe("中（默认）");
  });

  it("其余模型保留原名，强度译成中文，权限模式不受影响", () => {
    expect(choiceName("Opus 5.6", "model", "opus")).toBe("Opus 5.6");
    expect(choiceName("Extra High", "thought_level", "extra-high")).toBe("超高");
    expect(choiceName("Auto", "mode", "auto")).toBe("自动判断");
    expect(choiceCategory({ id: "reasoning_effort", name: "Effort" })).toBe("thought_level");
  });
});
