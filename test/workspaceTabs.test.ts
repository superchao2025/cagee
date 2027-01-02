import { describe, expect, it } from "vitest";
import {
  activeAfterClose,
  activeTab,
  dropIndex,
  mergeOrder,
  moveTab,
  parseTabId,
  pruneOrder,
  renameFileTabs,
  renameTab,
  tabId,
  visibleTabs,
} from "../src/core/workspaceTabs";

const a = tabId("agent", "a");
const b = tabId("agent", "b");
const file = tabId("file", "/p/src/app.ts");

describe("工作区标签", () => {
  it("收起的对话不显示，重新打开后回到原位置", () => {
    const order = mergeOrder([a, file], [a, b]);
    expect(order).toEqual([a, file, b]);
    expect(visibleTabs(order, [a, b], new Set([a]))).toEqual([file, b]);
    expect(visibleTabs(order, [a, b], new Set())).toEqual([a, file, b]);
  });

  it("图文对话和文件一样打开即显示，删除后清掉", () => {
    const chat = tabId("chat", "c1");
    expect(visibleTabs([chat, a], [], new Set())).toEqual([chat]);
    expect(pruneOrder([chat, file], new Set())).toEqual([file]);
  });

  it("暂时不在的对话保留位置，删除后才清掉", () => {
    const order = [a, file, b];
    expect(visibleTabs(order, [b], new Set())).toEqual([file, b]);
    expect(mergeOrder(order, [b])).toBe(order);
    expect(pruneOrder(order, new Set([b]))).toEqual([file, b]);
  });

  it("会话拿到 ID 后标签换键", () => {
    const pending = tabId("agent", "terminal-1");
    expect(renameTab({ order: [pending, file], active: pending }, pending, a)).toEqual({ order: [a, file], active: a });
    // 目标键已经有位置时，去掉临时的那个。
    expect(renameTab({ order: [a, pending], active: pending }, pending, a)).toEqual({ order: [a], active: a });
  });

  it("目录改名后其下文件标签跟着改", () => {
    const next = renameFileTabs({ order: [file, a], active: file }, "/p/src", "/p/lib");
    expect(next).toEqual({ order: [tabId("file", "/p/lib/app.ts"), a], active: tabId("file", "/p/lib/app.ts") });
    expect(renameFileTabs(next, "/p/li", "/p/x")).toEqual(next);
  });

  it("关闭当前标签后激活右侧邻居，没有则左侧", () => {
    expect(activeAfterClose([a, file, b], file, file)).toBe(b);
    expect(activeAfterClose([a, file], file, file)).toBe(a);
    expect(activeAfterClose([a], a, a)).toBe("");
    expect(activeAfterClose([a, file], a, file)).toBe(file);
    expect(activeTab([a, b], "agent:gone")).toBe(b);
  });

  it("拖动后挪到邻居旁边，收起的标签留在原处", () => {
    const order = [a, b, file];
    expect(moveTab(order, a, file, true)).toEqual([b, file, a]);
    expect(moveTab(order, file, a, false)).toEqual([file, a, b]);
    expect(moveTab(order, file, a, true)).toEqual([a, file, b]);
    expect(moveTab(order, "agent:gone", a, true)).toBe(order);
    expect(moveTab(order, a, "agent:gone", true)).toBe(order);
  });

  it("拖过邻居的中线才换位，宽窄不同也能拖到两端", () => {
    const widths = [200, 100, 150];
    expect(dropIndex(widths, 0, 0)).toBe(0);
    expect(dropIndex(widths, 0, 40)).toBe(0);
    expect(dropIndex(widths, 0, 60)).toBe(1);
    expect(dropIndex(widths, 0, 250)).toBe(2);
    expect(dropIndex(widths, 2, 260)).toBe(2);
    expect(dropIndex(widths, 2, 240)).toBe(1);
    expect(dropIndex(widths, 2, 0)).toBe(0);
    expect(dropIndex(widths, 1, 200)).toBe(1);
  });

  it("键里带冒号也能解析", () => {
    expect(parseTabId(tabId("file", "/p/a:b"))).toEqual({ kind: "file", key: "/p/a:b" });
    expect(parseTabId("other:x")).toBeUndefined();
  });
});
