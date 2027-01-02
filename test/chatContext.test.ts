import { describe, expect, it } from "vitest";
import { compactCommand, compactedText, parseChatContext, tokenLabel } from "../src/core/chatContext";

describe("上下文", () => {
  it("从工具的命令里找压缩命令", () => {
    expect(compactCommand([{ name: "review" }, { name: "compact" }])).toBe("compact");
    expect(compactCommand([{ name: "/compress" }])).toBe("compress");
    expect(compactCommand([{ name: "summarize" }])).toBeUndefined();
  });

  it("只保存有效的用量和命令", () => {
    expect(parseChatContext({ usage: { used: 1, size: 2 }, compact: "compact", extra: 1 })).toEqual({ usage: { used: 1, size: 2 }, compact: "compact" });
    expect(parseChatContext({ usage: { used: 1, size: 0 }, compact: "rm -rf" })).toEqual({});
    expect(parseChatContext(undefined)).toBeUndefined();
  });

  it("显示用量和压缩结果", () => {
    expect([tokenLabel(900), tokenLabel(84_300), tokenLabel(1_000_000)]).toEqual(["900", "84K", "1M"]);
    expect(compactedText({ used: 80, size: 100 }, undefined)).toBe("上下文已压缩。");
    expect(compactedText(undefined, { used: 20, size: 100 })).toBe("上下文已压缩，当前占用 20%。");
  });
});
