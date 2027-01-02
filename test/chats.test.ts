import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApi, listenApi, request } from "../src/core/api";
import { handoffText, loadChatItems, mergeUpdate, saveChatItems, toolChanges, type ChatEntry, type ChatItem } from "../src/core/chats";
import { defaultConfig, saveConfig } from "../src/core/config";
import { Daemon } from "../src/core/daemon";
import { Gate } from "../src/core/gateway/gate";
import { ensureDirs } from "../src/core/paths";
import { NoopPortForwarder } from "../src/core/ports";
import { SessionStore } from "../src/core/sessions";
import { EXIT_IP, FakeVm, location, tempDir } from "./helpers";

const origin = { agent: "cursor", cli: "cursor" } as const;

function merge(updates: SessionUpdate[], items: ChatItem[] = []): ChatItem[] {
  for (const update of updates) mergeUpdate(items, update, origin, 1);
  return items;
}

const text = (sessionUpdate: "agent_message_chunk" | "agent_thought_chunk", value: string, messageId?: string): SessionUpdate => ({
  sessionUpdate,
  content: { type: "text", text: value },
  ...(messageId ? { messageId } : {}),
});

describe("对话消息合并", () => {
  it("连续的流式文本接成一条，换类型或换消息时另起一条", () => {
    const items = merge([text("agent_thought_chunk", "想"), text("agent_thought_chunk", "一下"), text("agent_message_chunk", "好"), text("agent_message_chunk", "的", "b")]);
    expect(items.map((item) => [item.type, "text" in item ? item.text : ""])).toEqual([
      ["thought", "想一下"],
      ["assistant", "好"],
      ["assistant", "的"],
    ]);
  });

  it("工具调用按 ID 原地更新，并保留改动内容", () => {
    const items = merge([
      { sessionUpdate: "tool_call", toolCallId: "t1", title: "改 a.ts", kind: "edit", status: "pending", rawInput: { command: "sed" } },
      text("agent_message_chunk", "改好了"),
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
        content: [{ type: "diff", path: "/p/a.ts", oldText: "1", newText: "2" }],
      },
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      type: "tool",
      title: "改 a.ts",
      kind: "edit",
      status: "completed",
      input: "sed",
      content: [{ type: "diff", path: "/p/a.ts", oldText: "1", newText: "2" }],
    });
  });

  it("同一轮的计划清单只保留一份", () => {
    const plan = (status: "pending" | "completed"): SessionUpdate => ({
      sessionUpdate: "plan",
      entries: [{ content: "写测试", priority: "medium", status }],
    });
    const items = merge([plan("pending"), text("agent_message_chunk", "开始"), plan("completed")]);
    expect(items.filter((item) => item.type === "plan")).toEqual([
      expect.objectContaining({ entries: [{ content: "写测试", status: "completed" }] }),
    ]);
  });

  it("与内容无关的更新不产生条目", () => {
    const items: ChatItem[] = [];
    expect(mergeUpdate(items, { sessionUpdate: "current_mode_update", currentModeId: "plan" }, origin)).toBe(-1);
    expect(items).toEqual([]);
  });

  it("交接文本带上对话和改动文件，不带思考过程", () => {
    const items = merge([text("agent_thought_chunk", "内部思考"), text("agent_message_chunk", "已修复")], [{ ...origin, at: 1, type: "user", text: "修一下 bug" }]);
    merge([{ sessionUpdate: "tool_call", toolCallId: "t", title: "编辑", status: "completed", content: [{ type: "diff", path: "/p/b.ts", newText: "x" }] }], items);
    const handoff = handoffText(items);
    expect(handoff).toContain("## 用户\n修一下 bug");
    expect(handoff).toContain("## Cursor\n已修复");
    expect(handoff).toContain("改动文件：/p/b.ts");
    expect(handoff).not.toContain("内部思考");
  });

  it("汇总改过的文件：接得上的改动合并计数，失败的调用不算", () => {
    const edit = (id: string, status: "completed" | "failed", path: string, oldText: string, newText: string): SessionUpdate => ({
      sessionUpdate: "tool_call",
      toolCallId: id,
      title: "编辑",
      kind: "edit",
      status,
      content: [{ type: "diff", path, oldText, newText }],
    });
    const items = merge([
      edit("1", "completed", "/p/a", "x\n", "y\n"),
      edit("2", "completed", "/p/a", "y\n", "y\nz"),
      edit("3", "failed", "/p/b", "", "x"),
      { sessionUpdate: "tool_call", toolCallId: "4", title: "删除", kind: "delete", status: "completed", locations: [{ path: "/p/c" }] },
      { sessionUpdate: "tool_call", toolCallId: "5", title: "读取", kind: "read", status: "completed", locations: [{ path: "/p/d" }] },
    ]);
    expect(toolChanges(items)).toEqual([{ path: "/p/a", added: 2, removed: 1 }, { path: "/p/c" }]);
  });
});

describe("对话历史存储", () => {
  it("按序号覆盖保存", () => {
    const file = `${tempDir()}/cagemate.db`;
    const entry = (seq: number, value: string): ChatEntry => ({ seq, item: { ...origin, at: 1, type: "user", text: value } });
    saveChatItems("c1", [entry(0, "a"), entry(1, "b")], file);
    saveChatItems("c1", [entry(1, "B")], file);
    expect(loadChatItems("c1", file).map((item) => ("text" in item.item ? item.item.text : ""))).toEqual(["a", "B"]);
    expect(loadChatItems("c2", file)).toEqual([]);
  });

  it("对话记录不受终端会话数量上限裁剪", () => {
    const store = new SessionStore(`${tempDir()}/cagemate.db`);
    store.add({ id: "chat", agent: "cursor", cwd: "/p", title: "", accountId: "a", ui: "chat" }, 1);
    for (let i = 0; i < 205; i++) store.add({ id: `t${i}`, agent: "cursor", cwd: "/p", title: "", accountId: "a" }, 10 + i);
    expect(store.get("chat")).toBeDefined();
    expect(store.get("t0")).toBeUndefined();
  });
});

describe("守护进程的对话接口", () => {
  let workspace: string;
  const daemons: Daemon[] = [];
  const purged: { id: string }[] = [];

  beforeEach(() => {
    process.env.CAGEMATE_HOME = tempDir();
    ensureDirs();
    workspace = tempDir("ws-");
    saveConfig({ ...defaultConfig(), workspaces: [workspace] });
    purged.length = 0;
  });
  afterEach(async () => {
    for (const daemon of daemons.splice(0)) await daemon.dispose();
  });

  async function setup() {
    const gate = new Gate();
    const daemon = new Daemon({
      gate,
      vm: new FakeVm(gate),
      probes: {
        sampleExit: async () => EXIT_IP,
        locate: async (_dialer, ip) => location(ip),
        sampleTarget: async (_dialer, host) => ({ url: `https://${host}/`, ip: EXIT_IP, country: "US" }),
      },
      exec: async (command) => {
        const purge = /purge\.js '([^']+)'/.exec(command)?.[1];
        if (!purge) return JSON.stringify({ loggedIn: true, identity: "a", windows: [] });
        const payload = JSON.parse(Buffer.from(purge, "base64").toString("utf8")) as { sessions: { id: string }[] };
        purged.push(...payload.sessions);
        return JSON.stringify({ results: payload.sessions.map((item) => ({ id: item.id, ok: true })) });
      },
      ports: new NoopPortForwarder(),
    });
    daemons.push(daemon);
    const account = daemon.accounts.add("claude", "A");
    daemon.accounts.update(account.id, { loggedIn: true, identity: "a" });
    await daemon.up();
    return { daemon, account };
  }

  it("新建、续接、换标题，并按原生会话 ID 彻底删除", async () => {
    const { daemon, account } = await setup();
    const first = await daemon.startChat({ agent: "claude", cwd: workspace });
    expect(first.chainId).toBe(first.sessionId);
    expect(first.remoteCommand).toContain(`'--account' '${account.id}'`);
    expect(first.remoteCommand).toContain("'--acp'");
    expect(first.nativeId).toBeUndefined();

    const count = daemon.sessions.list().length;
    const probe = await daemon.probeChat({ agent: "claude", cwd: workspace });
    expect(probe.remoteCommand).toContain("'--acp'");
    expect(daemon.sessions.list()).toHaveLength(count);

    daemon.updateChatSession(first.sessionId, { nativeId: "native-1", seenSeq: 3, title: "修 bug", context: { usage: { used: 10, size: 100 }, compact: "compact" } });
    const again = await daemon.startChat({ agent: "claude", cwd: workspace, chainId: first.chainId });
    expect(again).toMatchObject({ sessionId: first.sessionId, nativeId: "native-1", seenSeq: 3, context: { usage: { used: 10, size: 100 }, compact: "compact" } });
    expect(daemon.sessions.get(first.sessionId)?.title).toBe("修 bug");
    await expect(daemon.startSession({ agent: "claude", cwd: workspace, args: [], resume: first.sessionId })).rejects.toThrow(/对话页/);
    await daemon.endSession({ agent: "claude", runId: "00000000-0000-0000-0000-000000000000", sessionId: first.sessionId });
    expect(daemon.sessions.get(first.sessionId)?.ui).toBe("chat");

    daemon.saveChat(first.chainId, [{ seq: 0, item: { agent: "claude", at: 1, type: "user", text: "hi" } }]);
    daemon.setChatOpen(first.chainId, false);
    const result = await daemon.purgeChat(first.chainId);
    expect(result.purged).toEqual([first.sessionId]);
    expect(purged.map((item) => item.id)).toEqual(["native-1"]);
    expect(daemon.chatItems(first.chainId)).toEqual([]);
  });

  it("修改消息时截掉历史，见过旧内容的其他工具重开，换下的会话一并清理", async () => {
    const { daemon, account } = await setup();
    const first = await daemon.startChat({ agent: "claude", cwd: workspace });
    const { chainId } = first;
    daemon.sessions.add({ id: "peer", agent: "codex", ui: "chat", cwd: workspace, title: "", accountId: account.id, chainId, nativeId: "peer-1", seenSeq: 3 });
    daemon.updateChatSession(first.sessionId, { nativeId: "native-1", seenSeq: 3 });
    daemon.saveChat(chainId, [0, 1, 2].map((seq) => ({ seq, item: { agent: "claude", at: seq, type: "user", text: "hi" } as ChatItem })));
    expect(() => daemon.rewindChat(first.sessionId, { seq: -1, nativeId: "x", seenSeq: 0 })).toThrow();
    daemon.rewindChat(first.sessionId, { seq: 1, nativeId: "native-2", seenSeq: 1, title: "新" });
    expect(daemon.chatItems(chainId).map((entry) => entry.seq)).toEqual([0]);
    expect(daemon.sessions.get(first.sessionId)).toMatchObject({ nativeId: "native-2", seenSeq: 1, title: "新", replacedIds: ["native-1"] });
    expect(daemon.sessions.get("peer")?.nativeId).toBeUndefined();
    expect(daemon.sessions.get("peer")).toMatchObject({ seenSeq: 0, replacedIds: ["peer-1"] });
    daemon.setChatOpen(chainId, false);
    await daemon.purgeChat(chainId);
    expect(purged.map((entry) => entry.id).sort()).toEqual(["native-1", "native-2", "peer", "peer-1"]);
  });

  it("历史读写经由控制接口，超过普通请求上限也能保存", async () => {
    const { daemon } = await setup();
    const run = await daemon.startChat({ agent: "claude", cwd: workspace });
    const socket = `${tempDir()}/s`;
    const server = createApi(daemon, async () => {});
    await listenApi(server, socket);
    try {
      const big = "x".repeat(2_000_000);
      await request("POST", "/chats/save", { chainId: run.chainId, entries: [{ seq: 0, item: { agent: "claude", at: 1, type: "user", text: big } }] }, socket);
      const items = await request<ChatEntry[]>("POST", "/chats/items", { chainId: run.chainId }, socket);
      expect(items[0]?.item).toMatchObject({ type: "user", text: big });
    } finally {
      server.close();
    }
  });
});
