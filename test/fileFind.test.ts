import { describe, expect, it } from "vitest";
import { collectHits, firstHitFrom } from "../src/renderer/fileFind";

describe("当前文件查找", () => {
  it("默认忽略大小写，打开后区分大小写", () => {
    const text = "Alpha alpha ALPHA";
    expect(collectHits(text, { text: "alpha", caseSensitive: false, wholeWord: false, regex: false }).hits).toHaveLength(3);
    expect(collectHits(text, { text: "alpha", caseSensitive: true, wholeWord: false, regex: false }).hits).toEqual([
      { start: 6, end: 11 },
    ]);
  });

  it("全字匹配不会命中单词内部", () => {
    const text = "cat catalog cat_1 cat";
    expect(collectHits(text, { text: "cat", caseSensitive: true, wholeWord: true, regex: false }).hits).toEqual([
      { start: 0, end: 3 },
      { start: 18, end: 21 },
    ]);
  });

  it("支持正则，非法表达式返回错误", () => {
    expect(collectHits("a1 b22", { text: "\\d+", caseSensitive: true, wholeWord: false, regex: true }).hits).toEqual([
      { start: 1, end: 2 },
      { start: 4, end: 6 },
    ]);
    expect(collectHits("abc", { text: "(", caseSensitive: true, wholeWord: false, regex: true }).error).toBeTruthy();
  });

  it("从光标位置选择下一个匹配，末尾则回到第一项", () => {
    const hits = [
      { start: 2, end: 4 },
      { start: 8, end: 10 },
    ];
    expect(firstHitFrom(hits, 0)).toBe(0);
    expect(firstHitFrom(hits, 3)).toBe(1);
    expect(firstHitFrom(hits, 10)).toBe(0);
  });
});
