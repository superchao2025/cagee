import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";
import { activityParts, activitySummary, chatBlocks, liveActivity, liveLines, stepKind, stepState, subagentDetail, type ChatBlock, type ChatTool } from "../src/core/chatGroups";
import { mergeUpdate, type ChatEntry, type ChatItem } from "../src/core/chats";

const origin = { agent: "claude" } as const;

const user: ChatItem = { ...origin, at: 1, type: "user", text: "做点事" };

const call = (id: string, kind: string, extra: Record<string, unknown> = {}): SessionUpdate =>
  ({ sessionUpdate: "tool_call", toolCallId: id, title: id, kind, status: "completed", ...extra }) as SessionUpdate;

const read = (id: string, file: string, extra: Record<string, unknown> = {}) => call(id, "read", { locations: [{ path: file }], ...extra });

const edit = (id: string, file: string, oldText: string, newText: string, extra: Record<string, unknown> = {}) =>
  call(id, "edit", { content: [{ type: "diff", path: file, oldText, newText }], ...extra });

const run = (id: string, command: string, extra: Record<string, unknown> = {}) => call(id, "execute", { rawInput: { command }, ...extra });

const chunk = (value: string, sessionUpdate = "agent_message_chunk"): SessionUpdate =>
  ({ sessionUpdate, content: { type: "text", text: value } }) as SessionUpdate;

function merge(updates: SessionUpdate[]): ChatItem[] {
  const items: ChatItem[] = [user];
  for (const update of updates) mergeUpdate(items, update, origin, 1);
  return items;
}

const entries = (items: ChatItem[]): ChatEntry[] => items.map((item, seq) => ({ seq, item }));

const groupItems = (block: ChatBlock) => (block.type === "item" ? [] : block.entries.map((entry) => entry.item));

const summary = (updates: SessionUpdate[], active = false) => activitySummary(merge(updates).slice(1), active);

describe("对话活动分组", () => {
  it("两段回复之间的工具和思考并成一组，回复和提示结束当前组", () => {
    const blocks = chatBlocks(
      entries(merge([chunk("想想", "agent_thought_chunk"), read("r1", "/p/a.ts"), run("c1", "ls"), chunk("看完了"), read("r2", "/p/b.ts")])),
    );
    expect(blocks.map((block) => [block.type, block.seq, groupItems(block).length])).toEqual([
      ["item", 0, 0],
      ["activity", 1, 3],
      ["item", 4, 0],
      ["activity", 5, 1],
    ]);
  });

  it("汇总文案按改动、浏览、搜索、命令排列，行数只算成功的改动", () => {
    expect(
      summary([
        edit("e1", "/p/chatView.ts", "a\n", "b\nc\n"),
        read("r1", "/p/x.ts"),
        call("s1", "search"),
        call("s2", "search"),
        edit("e2", "/p/chatView.ts", "z\n", "", { status: "failed" }),
      ]),
    ).toEqual({ text: "修改了 chatView.ts，浏览 1 个文件，搜索 2 次", added: 2, removed: 1 });
    expect(summary([read("r1", "/p/chatView.ts"), read("r2", "/p/chatView.ts"), call("s1", "search"), run("c1", "ls")]).text).toBe(
      "浏览了 chatView.ts，搜索 1 次，执行 1 条命令",
    );
    expect(summary([edit("e1", "/p/new.ts", "", "1\n")]).text).toBe("新建了 new.ts");
    expect(summary([call("d1", "delete", { locations: [{ path: "/p/a" }, { path: "/p/b" }] })]).text).toBe("删除了 2 个文件");
    expect(summary([call("m1", "other"), call("f1", "fetch")]).text).toBe("访问了 1 个网页，调用 1 次工具");
  });

  it("只有一条命令时写说明，进行中用进行时且不带行数", () => {
    expect(summary([run("c1", "npm test", { rawInput: { command: "npm test", description: "跑单元测试" } })]).text).toBe("执行了 跑单元测试");
    expect(summary([run("c1", "npm test\necho ok")]).text).toBe("执行了 npm test");
    expect(summary([edit("e1", "/p/a.ts", "a\n", "b\n"), edit("e2", "/p/b.ts", "a\n", "b\n")], true)).toEqual({
      text: "正在修改 2 个文件",
      added: 0,
      removed: 0,
    });
  });

  it("并行的命令各占一行，最多三条", () => {
    const running = [1, 2, 3, 4].map((index) => run(`c${index}`, `job ${index}`, { status: "in_progress" }));
    const items = merge(running).slice(1);
    expect(liveLines(items)).toEqual({ lines: ["job 1", "job 2", "job 3"], more: 1 });
    expect(liveLines(merge([run("c1", "ls"), read("r1", "/p/a.ts", { status: "pending" })]).slice(1))).toEqual({ lines: ["浏览 a.ts"], more: 0 });
  });

  it("进行中的活动给出当前动作和各类操作", () => {
    const done = [edit("e1", "/p/a.ts", "a\n", "b\n"), run("c1", "ls")];
    const thinking = merge([...done, chunk("**先看看**\n\n再检查 `a.ts`", "agent_thought_chunk")]).slice(1);
    expect(activityParts(thinking, true)).toEqual([
      { kind: "edit", text: "修改 a.ts" },
      { kind: "execute", text: "执行 1 条命令" },
    ]);
    expect(liveActivity(thinking)).toMatchObject({ kind: "think", title: "正在思考", detail: "再检查 a.ts" });
    expect(liveActivity(merge([run("c1", "npm test", { status: "in_progress" })]).slice(1))).toMatchObject({ title: "正在执行", detail: "npm test", mono: true });
    expect(liveActivity(merge([read("r1", "/p/a.ts", { status: "pending" })]).slice(1))).toMatchObject({ kind: "read", title: "正在浏览", detail: "a.ts" });
    const many = merge([1, 2, 3, 4].map((index) => run(`c${index}`, `job ${index}`, { status: "in_progress" }))).slice(1);
    expect(liveActivity(many)).toMatchObject({ title: "正在执行 4 条命令", commands: ["job 1", "job 2", "job 3"], more: 1 });
    expect(stepKind(merge([edit("e1", "/p/new.ts", "", "1\n")])[1]!)).toBe("create");
  });

  it("回合结束后没跑完的标已中断", () => {
    const items = merge([run("c1", "sleep 9", { status: "in_progress" }), run("c2", "sleep 8", { status: "in_progress" })]).slice(1);
    expect(activitySummary(items, false).text).toBe("已中断 2 条命令");
    expect(stepState(items[0] as ChatTool, false)).toBe("已中断");
    expect(stepState(items[0] as ChatTool, true)).toBeUndefined();
  });

  it("子代理单独成行，步骤不计入主对话，并行的几个上下排列", () => {
    const launch = (id: string, description: string) =>
      call(id, "think", { status: "in_progress", rawInput: { description, prompt: "查一下" }, _meta: { claudeCode: { toolName: "Agent" } } });
    const child = (parent: string, update: SessionUpdate) => ({ ...update, _meta: { claudeCode: { parentToolUseId: parent } } }) as SessionUpdate;
    const items = merge([
      read("r0", "/p/root.ts"),
      launch("a1", "排查登录"),
      launch("a2", "梳理网关"),
      child("a1", read("r1", "/p/auth.ts", { status: "in_progress" })),
      child("a2", call("s1", "search")),
      child("a1", chunk("过程里说的话")),
      run("c1", "ls"),
    ]);
    const blocks = chatBlocks(entries(items));
    expect(blocks.map((block) => block.type)).toEqual(["item", "activity", "subagent", "subagent", "activity"]);
    expect(items.some((item) => item.type === "assistant")).toBe(false);

    const [, , first, second] = blocks as Extract<ChatBlock, { type: "subagent" }>[];
    expect(subagentDetail(first!.item, first!.entries, true)).toBe("正在浏览 auth.ts");
    expect(subagentDetail(second!.item, second!.entries, false)).toBe("搜索了 1 次");
  });

  it("有子代理时隐藏调度调用，没有时照常显示", () => {
    const control = call("spawn", "other", { rawInput: { receiverThreadIds: ["x"] } });
    const agent = call("task", "other", { rawInput: { _toolName: "task", description: "查", prompt: "p" } });
    expect(chatBlocks(entries(merge([control]))).map((block) => block.type)).toEqual(["item", "activity"]);
    expect(chatBlocks(entries(merge([control, agent]))).map((block) => block.type)).toEqual(["item", "subagent"]);
  });
});
