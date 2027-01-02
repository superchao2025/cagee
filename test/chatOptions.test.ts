import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { ChatOptions, forModel, isVariantSetup, ordered, splitVariant, withoutParams, withPicks, type ChatOption, type ChatSetup } from "../src/main/chatOptions";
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

  it("新对话默认全部放行，旧对话里的旧默认档只换一次", () => {
    const file = `${tempDir()}/options.json`;
    const codex = (value: string): ChatSetup => ({
      options: [{ id: "mode", name: "Mode", category: "mode", value, choices: ["read-only", "agent", "agent-full-access"].map((item) => ({ value: item, name: item })) }],
    });
    fs.writeFileSync(file, JSON.stringify({ tools: { "codex:": { ...codex("agent"), at: 1 } }, chats: { "c1|codex:": codex("agent"), "c2|codex:": codex("read-only") } }));
    const store = new ChatOptions(file);
    const level = (from: ChatOptions, id: string) => from.view(id, "codex:")!.options[0]!.value;
    expect(["", "c1", "c2"].map((id) => level(store, id))).toEqual(["agent-full-access", "agent-full-access", "read-only"]);
    store.saveChat("c1", "codex:", codex("agent"));
    expect(level(new ChatOptions(file), "c1")).toBe("agent");
  });

  it("忽略失效的值，模型先套用", () => {
    expect(withPicks(setup, { model: "gone" })).toEqual(setup);
    expect(ordered(setup, { effort: "a", model: "b" })[0]![0]).toBe("model");
  });

  const effort: ChatOption = { id: "effort", name: "Effort", category: "thought_level", value: "low", choices: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] };
  const context: ChatOption = { id: "context", name: "Context", category: "model_config", value: "a", choices };
  const mode: ChatOption = { id: "mode", name: "Mode", category: "mode", value: "a", choices };
  const current: ChatSetup = { options: [mode, { id: "model", name: "Model", category: "model", value: "a", choices }, effort] };
  const catalog = { a: [effort], b: [context] };

  it("换模型时换成那个模型的参数", () => {
    expect(forModel(current, "b", catalog).options.map((item) => [item.id, item.value])).toEqual([["mode", "a"], ["model", "b"], ["context", "a"]]);
    expect(forModel(current, "a", catalog)).toBe(current);
    expect(forModel(current, "gone", catalog)).toBe(current);
    expect(withoutParams({ model: "a", effort: "high", mode: "b" }, catalog)).toEqual({ model: "a", mode: "b" });
  });

  it("旧写法的模型拆成模型和参数", () => {
    expect(splitVariant({ model: "b[context=1m,fast=true]" }, "model")).toEqual({ context: "1m", fast: "true", model: "b" });
    expect(splitVariant({ model: "default[]" }, "model")).toEqual({ model: "default" });
    const old: ChatSetup = { options: [{ ...mode, value: "b" }, { id: "model", name: "Model", category: "model", value: "a[effort=high]", choices: [{ value: "a[effort=high]", name: "A" }] }] };
    expect(isVariantSetup(old)).toBe(true);
    const store = new ChatOptions();
    store.saveChat("c1", "cursor:cursor", old);
    store.saveTool("cursor:cursor", current);
    store.saveCatalog("cursor:cursor", catalog);
    expect(store.view("c1", "cursor:cursor")!.options.map((item) => item.value)).toEqual(["b", "a", "high"]);
  });
});
