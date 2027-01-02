import { describe, expect, it } from "vitest";
import { choiceCategory, choiceName, optionLabel } from "../src/renderer/chatLabels";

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

  it("Cursor 的模型参数各有名称", () => {
    const thinking = { id: "thinking", name: "Thinking", category: "thought_level" };
    const fast = { id: "fast", name: "Fast", category: "model_config" };
    expect(optionLabel(thinking).label).toBe("思考");
    expect(optionLabel({ id: "context", name: "Context", category: "model_config" }).label).toBe("上下文长度");
    expect(optionLabel(fast).label).toBe("快速模式");
    expect(choiceName("Fast\u200b\u200b", choiceCategory(fast), "true")).toBe("开");
    expect(choiceName("Off", choiceCategory(thinking), "false")).toBe("关");
    expect(choiceName("256K", "model_config", "256k")).toBe("256K");
  });
});
