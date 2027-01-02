import { describe, expect, it } from "vitest";
import { ChatOptions, ordered, withPicks, type ChatSetup } from "../src/main/chatOptions";
import { tempDir } from "./helpers";

const choices = [{ value: "a", name: "A" }, { value: "b", name: "B" }];
const setup: ChatSetup = {
  options: [
    { id: "effort", name: "Effort", value: "a", choices },
    { id: "model", name: "Model", category: "model", value: "a", choices },
  ],
};

describe("对话配置缓存", () => {
  it("重启后还在，对话自己的配置优先", () => {
    const file = `${tempDir()}/options.json`;
    const store = new ChatOptions(file);
    store.saveTool("codex:", setup);
    store.saveChat("c1", "codex:", withPicks(setup, { model: "b" }));
    const again = new ChatOptions(file);
    expect(again.view("", "codex:")).toEqual(setup);
    expect(again.view("c1", "codex:")!.options[1]!.value).toBe("b");
    expect(again.view("c1", "claude:")).toBeUndefined();
  });

  it("忽略失效的值，模型先套用", () => {
    expect(withPicks(setup, { model: "gone" })).toEqual(setup);
    expect(ordered(setup, { effort: "a", model: "b" })[0]![0]).toBe("model");
  });
});
