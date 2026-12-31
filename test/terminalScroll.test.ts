import { describe, expect, it } from "vitest";
import { atBufferBottom, holdOrWrite, pinAfterWheel, wheelLines } from "../src/renderer/terminalScroll";

describe("会话终端滚动", () => {
  it("视口到达缓冲区底部才算到底", () => {
    expect(atBufferBottom(12, 12)).toBe(true);
    expect(atBufferBottom(11, 12)).toBe(false);
  });

  it("向上滚或尚未到底时停止跟随", () => {
    expect(pinAfterWheel(true, true, -3, false)).toBe(false);
    expect(pinAfterWheel(true, false, 4, false)).toBe(false);
    expect(pinAfterWheel(false, true, 4, false)).toBe(false);
    expect(pinAfterWheel(true, true, 4, false)).toBe(true);
    expect(pinAfterWheel(true, true, -4, true)).toBe(true);
  });

  it("离开底部时先攒输出，回到底部再一次写出", () => {
    expect(holdOrWrite(false, "ab", "cd")).toEqual({ held: "abcd", write: "" });
    expect(holdOrWrite(true, "abcd", "ef")).toEqual({ held: "", write: "abcdef" });
    expect(holdOrWrite(false, "abcd", "ef", 4)).toEqual({ held: "cdef", write: "" });
  });

  it("触控板像素位移累计满一行才滚动", () => {
    expect(wheelLines(8, 0, 16, 40, 0)).toEqual({ lines: 0, carry: 0.5 });
    expect(wheelLines(8, 0, 16, 40, 0.5)).toEqual({ lines: 1, carry: 0 });
    expect(wheelLines(-20, 0, 16, 40, 0)).toEqual({ lines: -1, carry: -0.25 });
    expect(wheelLines(2, 1, 16, 40, 0.4)).toEqual({ lines: 2, carry: 0.4 });
    expect(wheelLines(-1, 2, 16, 40, 0)).toEqual({ lines: -40, carry: 0 });
  });
});
