import { spawn } from "node:child_process";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatEntry, ChatItem } from "../src/core/chats";
import type { request } from "../src/core/api";
import type { ChatStart } from "../src/core/daemon";
import { ChatFiles, type ChatAttachment } from "../src/main/chatFiles";
import { Chats, type ChatEvent, type ChatLive } from "../src/main/chats";
import { tempDir } from "./helpers";

const FAKE = path.join(__dirname, "fixtures", "fakeAcpAgent.mjs");

interface Record_ {
  sessionId: string;
  agent: string;
  nativeId?: string;
  seenSeq: number;
}

/** 内存里的守护进程：只实现对话客户端用到的接口。 */
function fakeDaemon() {
  const records: Record_[] = [];
  const history = new Map<string, ChatItem[]>();
  const titles: string[] = [];
  const adapters = { ready: true, installs: [] as string[] };
  const quota = { exhausted: false };
  const api = (async (_method: string, route: string, body: any) => {
    if (route === "/chats/adapters") return { ready: adapters.ready };
    if (route === "/chats/adapters/install") {
      adapters.installs.push(body.agent);
      adapters.ready = true;
      return {};
    }
    if (route === "/chats/start") {
      const chainId: string = body.chainId ?? `chat-${records.length + 1}`;
      let record = records.find((item) => item.agent === body.agent);
      if (!record) records.push((record = { sessionId: records.length ? `s${records.length + 1}` : chainId, agent: body.agent, seenSeq: 0 }));
      return {
        sessionId: record.sessionId,
        chainId,
        agent: body.agent,
        cli: body.cli,
        cwd: "/tmp",
        accountId: "acc",
        accountName: "A",
        remoteCommand: "fake",
        nativeId: record.nativeId,
        seenSeq: record.seenSeq,
        additionalDirectories: [],
      } satisfies ChatStart;
    }
    if (route === "/chats/items") return (history.get(body.chainId) ?? []).map((item, seq) => ({ seq, item }));
    if (route === "/chats/save") {
      const items = history.get(body.chainId) ?? [];
      for (const entry of body.entries as ChatEntry[]) items[entry.seq] = structuredClone(entry.item);
      history.set(body.chainId, items);
      return {};
    }
    if (route === "/chats/session") {
      const record = records.find((item) => item.sessionId === body.sessionId)!;
      if (body.nativeId) record.nativeId = body.nativeId;
      if (body.seenSeq !== undefined) record.seenSeq = body.seenSeq;
      if (body.title) titles.push(body.title);
      return {};
    }
    if (route === "/sessions/limited") return quota.exhausted;
    throw new Error(route);
  }) as unknown as typeof request;
  return { api, records, history, titles, adapters, quota };
}

const instances: Chats[] = [];
afterEach(async () => {
  for (const chats of instances.splice(0)) await chats.releaseAll();
});

function setup(agentArgs: string[] = []) {
  const daemon = fakeDaemon();
  const events: ChatEvent[] = [];
  const shared = tempDir();
  const chats = new Chats({
    api: daemon.api,
    emit: (event) => events.push(structuredClone(event)),
    spawn: () => spawn(process.execPath, [FAKE, ...agentArgs], { stdio: ["pipe", "pipe", "pipe"], detached: true }),
    logFile: `${tempDir()}/acp.log`,
    attachments: new ChatFiles(() => shared),
  });
  instances.push(chats);
  return { ...daemon, events, chats };
}

async function until<T>(read: () => T | undefined, timeout = 5_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("等待超时");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const lives = (events: ChatEvent[]) => events.flatMap((event) => (event.type === "live" ? [event.live] : []));
const ready = (events: ChatEvent[], after = 0) => until(() => lives(events.slice(after)).find((live): live is ChatLive => live?.status === "ready"));
const textsOf = async (chats: Chats, chainId: string) =>
  (await chats.open(chainId)).entries.map(({ item }) => `${item.type}:${"text" in item ? item.text : item.type === "tool" ? item.status : ""}`);

const message = { agent: "cursor" as const, cwd: "/tmp" };

describe("对话客户端", () => {
  it("建立会话、显示回复、记录历史，且不把读写文件和终端交给 agent", async () => {
    const { chats, events, records, titles } = setup();
    const chainId = await chats.send({ ...message, text: "能力" });
    const live = await ready(events);
    expect(live.modes).toMatchObject({ current: "agent" });
    expect(live.images).toBe(true);
    const items = await textsOf(chats, chainId);
    expect(items).toEqual(["user:能力", expect.stringMatching(/^assistant:\{.*\}$/)]);
    const caps = JSON.parse(items[1]!.slice("assistant:".length)) as { fs?: Record<string, boolean>; terminal?: boolean };
    expect(caps.fs?.readTextFile || caps.fs?.writeTextFile || caps.terminal).toBeFalsy();
    expect(records[0]).toMatchObject({ nativeId: expect.stringMatching(/^native-/), seenSeq: 2 });
    expect(titles).toEqual(["能力"]);
  });

  it("权限请求交给界面决定", async () => {
    const { chats, events } = setup();
    const chainId = await chats.send({ ...message, text: "需要权限" });
    const permission = await until(() => lives(events).flatMap((live) => live?.permissions ?? [])[0]);
    expect(permission).toMatchObject({ title: "删除文件", input: "rm a", options: [{ optionId: "yes" }, { optionId: "no" }] });
    expect(chats.activity()).toEqual([{ chainId, busy: true, waiting: true }]);
    chats.permission(chainId, permission.id, "no");
    await ready(events);
    expect(await textsOf(chats, chainId)).toContain("assistant:结果：no");
  });

  it("停止当前回复", async () => {
    const { chats, events } = setup();
    const chainId = await chats.send({ ...message, text: "等待一下" });
    await until(() => events.find((event) => event.type === "items" && event.entries.some((entry) => "text" in entry.item && entry.item.text === "开始等待")));
    await expect(chats.send({ ...message, chainId, text: "又一条" })).rejects.toThrow(/还没有结束/);
    await chats.cancel(chainId);
    await ready(events);
    expect(await textsOf(chats, chainId)).toContain("notice:已停止。");
  });

  it("进程释放后续接原会话，重放的历史不会重复", async () => {
    const { chats, events } = setup();
    const chainId = await chats.send({ ...message, text: "第一句" });
    await ready(events);
    await chats.release(chainId);
    const mark = events.length;
    await chats.send({ ...message, chainId, text: "第二句" });
    await ready(events, mark);
    expect(await textsOf(chats, chainId)).toEqual(["user:第一句", "assistant:收到：第一句", "user:第二句", "assistant:收到：第二句"]);
  });

  it("续接失败时新开会话并带上之前的记录", async () => {
    const { chats, events, records } = setup();
    const chainId = await chats.send({ ...message, text: "第一句" });
    await ready(events);
    await chats.release(chainId);
    records[0]!.nativeId = "missing";
    const mark = events.length;
    await chats.send({ ...message, chainId, text: "第二句" });
    await ready(events, mark);
    const reply = (await textsOf(chats, chainId)).at(-1)!;
    expect(reply).toContain("[cagee 交接]");
    expect(reply).toContain("## Cursor\n收到：第一句");
    expect(records[0]!.nativeId).not.toBe("missing");
  });

  it("同一对话换工具时交接之前的内容，首次使用先装适配器", async () => {
    const { chats, events, adapters } = setup();
    adapters.ready = false;
    const chainId = await chats.send({ ...message, text: "第一句" });
    await ready(events);
    // Cursor 自带 ACP，不需要适配器。
    expect(adapters.installs).toEqual([]);
    const mark = events.length;
    await chats.send({ ...message, agent: "codex", chainId, text: "接着做" });
    await ready(events, mark);
    expect(adapters.installs).toEqual(["codex"]);
    expect(await textsOf(chats, chainId)).toContainEqual(expect.stringMatching(/^notice:首次使用/));
    const reply = (await textsOf(chats, chainId)).at(-1)!;
    expect(reply).toMatch(/^assistant:收到：\[cagee 交接\]/);
    expect(reply).toContain("## 用户\n第一句");
    expect(reply.endsWith("接着做")).toBe(true);
  });

  it("换工具后不用发消息就读上文接手", async () => {
    const { chats, events } = setup();
    const chainId = await chats.send({ ...message, text: "第一句" });
    await ready(events);
    const mark = events.length;
    await chats.send({ ...message, agent: "codex", chainId, text: "", takeover: true });
    await ready(events, mark);
    const items = await textsOf(chats, chainId);
    expect(items.filter((item) => item.startsWith("user:"))).toEqual(["user:第一句"]);
    expect(items[2]).toMatch(/^notice:换用 Codex 接手.*OpenAI/);
    expect(items.at(-1)).toContain("## 用户\n第一句");
    expect(items.at(-1)).toContain("现在由你接手");
    // 已经在用的工具不用再接手一次。
    await chats.send({ ...message, agent: "codex", chainId, text: "", takeover: true });
    expect(await textsOf(chats, chainId)).toEqual(items);
  });

  it("agent 退出时把原因记进对话", async () => {
    const { chats, events } = setup();
    const chainId = await chats.send({ ...message, text: "崩溃" });
    await until(() => (events.some((event) => event.type === "live" && event.live === null) ? true : undefined));
    const last = (await textsOf(chats, chainId)).at(-1)!;
    expect(last).toMatch(/^notice:/);
    expect(last).toContain("fake agent crashed");
  });

  it("额度确认用完时通知界面", async () => {
    const { chats, events, quota } = setup();
    quota.exhausted = true;
    const chainId = await chats.send({ ...message, text: "额度" });
    const limited = await until(() => events.find((event) => event.type === "limited"));
    expect(limited).toMatchObject({ chainId, agent: "cursor", accountId: "acc" });
    expect((await textsOf(chats, chainId)).at(-1)).toMatch(/^notice:/);
  });

  it("只发附件也能开始对话，agent 拿到路径，消息里的链接能定位", async () => {
    const { chats, events, titles } = setup();
    const attachment = (await chats.attachments.attachData("日志.txt", Buffer.from("boom"))) as Extract<ChatAttachment, { type: "file" }>;
    const chainId = await chats.send({ ...message, text: "", files: [attachment.id] });
    await ready(events);
    const [user, reply] = (await chats.open(chainId)).entries.map((entry) => entry.item);
    const file = (user as Extract<ChatItem, { type: "user" }>).files![0]!;
    expect(file).toMatchObject({ id: attachment.id, name: "日志.txt", size: 4 });
    expect((reply as Extract<ChatItem, { type: "assistant" }>).text).toContain(`- ${file.agentPath}`);
    expect(titles).toEqual(["日志.txt"]);
    expect(await chats.filePath(chainId, file.id)).toBe(file.path);
    await expect(chats.filePath(chainId, "nope")).rejects.toThrow(/已经不存在/);
  });

  it("工具不支持图片时只发送文字", async () => {
    const { chats, events } = setup(["--no-image"]);
    const chainId = await chats.send({ ...message, text: "看图", images: [{ mimeType: "image/png", data: "AAAA" }] });
    await ready(events);
    const items = await textsOf(chats, chainId);
    expect(items).toContainEqual(expect.stringContaining("不支持图片"));
    expect(items.at(-1)).toBe("assistant:收到：看图");
  });
});
