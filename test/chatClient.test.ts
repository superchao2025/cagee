import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatEntry, ChatItem } from "../src/core/chats";
import type { request } from "../src/core/api";
import type { ChatStart } from "../src/core/daemon";
import type { GitRepo } from "../src/core/git";
import { ChatFiles, type ChatAttachment } from "../src/main/chatFiles";
import { ChatOptions, GROK_PERMISSION } from "../src/main/chatOptions";
import { ChatPending } from "../src/main/chatPending";
import { Chats, type ChatDeps, type ChatEvent, type ChatLive } from "../src/main/chats";
import { tempDir } from "./helpers";

const FAKE = path.join(__dirname, "fixtures", "fakeAcpAgent.mjs");

interface Record_ {
  sessionId: string;
  agent: string;
  nativeId?: string;
  seenSeq: number;
  context?: ChatStart["context"];
}

/** 内存里的守护进程：只实现对话客户端用到的接口。 */
function fakeDaemon() {
  const records: Record_[] = [];
  const history = new Map<string, ChatItem[]>();
  const titles: string[] = [];
  const adapters = { ready: true, installs: [] as string[], probes: 0 };
  const quota = { exhausted: false, resetAt: 0 };
  const stored: Record<string, string> = {};
  const task = { model: "b", prompt: "配置", starts: [] as any[] };
  const api = (async (_method: string, route: string, body: any) => {
    if (route === "/chats/task") return { label: "启动服务", prompt: task.prompt, model: task.model };
    if (route === "/chats/adapters") return { ready: adapters.ready };
    if (route === "/chats/adapters/install") {
      adapters.installs.push(body.agent);
      adapters.ready = true;
      return {};
    }
    if (route === "/chats/start") {
      task.starts.push(body);
      const chainId: string = body.chainId ?? `chat-${records.length + 1}`;
      let record = records.find((item) => item.agent === body.agent);
      if (!record) records.push((record = { sessionId: records.length ? `s${records.length + 1}` : chainId, agent: body.agent, seenSeq: 0 }));
      return {
        sessionId: record.sessionId,
        chainId,
        agent: body.agent,
        cli: body.cli,
        cwd: body.cwd,
        accountId: "acc",
        accountName: "A",
        remoteCommand: "fake",
        nativeId: record.nativeId,
        seenSeq: record.seenSeq,
        context: record.context,
        additionalDirectories: [],
        rewind: true,
        ...(task.starts[0]?.action ? { builtin: { model: task.model } } : {}),
      } satisfies ChatStart;
    }
    if (route === "/chats/probe") {
      adapters.probes++;
      return { sessionId: "", chainId: "", agent: body.agent, cli: body.cli, cwd: body.cwd, accountId: "acc", accountName: "A", remoteCommand: "fake", seenSeq: 0, additionalDirectories: [] } satisfies ChatStart;
    }
    if (route === "/chats/items") return (history.get(body.chainId) ?? []).map((item, seq) => ({ seq, item }));
    if (route === "/chats/save") {
      const items = history.get(body.chainId) ?? [];
      for (const entry of body.entries as ChatEntry[]) items[entry.seq] = structuredClone(entry.item);
      history.set(body.chainId, items);
      return {};
    }
    if (route === "/chats/texts/save") {
      Object.assign(stored, body.texts);
      return {};
    }
    if (route === "/chats/session") {
      const record = records.find((item) => item.sessionId === body.sessionId)!;
      if (body.nativeId) record.nativeId = body.nativeId;
      if (body.seenSeq !== undefined) record.seenSeq = body.seenSeq;
      if (body.context) record.context = body.context;
      if (body.title) titles.push(body.title);
      return {};
    }
    if (route === "/chats/rewind") {
      history.get(body.sessionId.startsWith("chat-") ? body.sessionId : "chat-1")!.length = body.seq;
      for (const record of records) {
        if (record.sessionId === body.sessionId) Object.assign(record, { nativeId: body.nativeId, seenSeq: body.seenSeq });
        else if (record.seenSeq > body.seq) Object.assign(record, { nativeId: undefined, seenSeq: 0 });
      }
      if (body.title) titles.push(body.title);
      return {};
    }
    if (route === "/sessions/limited") return quota.exhausted;
    if (route === "/status") return { accounts: [{ id: "acc", windows: [{ name: "5h", used: 100, resetsAt: quota.resetAt }] }] };
    throw new Error(route);
  }) as unknown as typeof request;
  return { api, records, history, titles, adapters, quota, stored, task };
}

const instances: Chats[] = [];
afterEach(async () => {
  for (const chats of instances.splice(0)) await chats.releaseAll();
});

function setup(agentArgs: string[] = [], gitRepos?: ChatDeps["gitRepos"], extra: Partial<ChatDeps> = {}) {
  const daemon = fakeDaemon();
  const events: ChatEvent[] = [];
  const shared = tempDir();
  const chats = new Chats({
    api: daemon.api,
    emit: (event) => events.push(structuredClone(event)),
    spawn: () => spawn(process.execPath, [FAKE, ...agentArgs], { stdio: ["pipe", "pipe", "pipe"], detached: true }),
    logFile: `${tempDir()}/acp.log`,
    attachments: new ChatFiles(() => shared),
    gitRepos,
    ...extra,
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

  it("压缩上下文：单独发命令，结果记成一条提示，重启后仍可压缩", async () => {
    const { chats, events, records } = setup();
    const codex = { agent: "codex" as const, cwd: "/tmp" };
    const chainId = await chats.send({ ...codex, text: "占用" });
    expect(await ready(events)).toMatchObject({ compact: "compact", usage: { used: 80, size: 100 } });
    expect(records[0]!.context).toEqual({ usage: { used: 80, size: 100 }, compact: "compact" });
    await chats.release(chainId);
    const after = events.length;
    await chats.send({ ...codex, chainId, text: "", compact: true });
    expect(lives(events.slice(after))[0]).toMatchObject({ compacting: true, usage: { used: 80 } });
    const live = await ready(events, after);
    expect(live.compacting).toBeUndefined();
    expect(await textsOf(chats, chainId)).toEqual(["user:占用", "assistant:好", "notice:上下文已压缩，占用从 80% 降到 20%。"]);
    expect(records[0]).toMatchObject({ seenSeq: 3, context: { usage: { used: 20, size: 100 } } });
  });

  it("Grok 的上下文用量在回合中、回合后、续接和换模型时查询", async () => {
    const { chats, events, records } = setup(["--grok-info", "--config"]);
    const grok = { ...message, cli: "grok" as const };
    const shown = (used: number, size = 100, after = 0) => until(() => lives(events.slice(after)).find((live) => live?.usage?.used === used && live.usage.size === size));
    const chainId = await chats.send({ ...grok, text: "等待一下" });
    expect((await shown(60))!.status).toBe("busy");
    await chats.cancel(chainId);
    expect((await ready(events)).usage).toEqual({ used: 80, size: 100 });
    expect(records[0]!.context).toEqual({ usage: { used: 80, size: 100 }, compact: "compact" });

    await chats.setOption(chainId, "model", "b");
    await until(() => (records[0]!.context?.usage?.size === 200 ? true : undefined));
    await chats.setOption(chainId, "model", "a");
    await until(() => (records[0]!.context?.usage?.size === 100 ? true : undefined));

    // 以前的会话没记过用量，续接时补上。
    await chats.release(chainId);
    records[0]!.context = { compact: "compact" };
    let after = events.length;
    await chats.send({ ...grok, chainId, text: "等待一下" });
    await shown(80, 100, after);
    await shown(60, 100, after);
    await chats.cancel(chainId);
    await ready(events, after);

    after = events.length;
    await chats.send({ ...grok, chainId, text: "", compact: true });
    expect((await ready(events, after)).usage).toBeUndefined();
    expect((await textsOf(chats, chainId)).at(-1)).toBe("notice:上下文已压缩。");
    expect(records[0]!.context).toEqual({ compact: "compact" });

    await chats.release(chainId);
    after = events.length;
    await chats.send({ ...grok, chainId, text: "接着" });
    expect((await ready(events, after)).usage).toEqual({ used: 30, size: 100 });
    expect(lives(events.slice(after)).some((live) => live?.usage?.used === 80)).toBe(false);
  });

  it("压缩时跳过的交接内容留给下一条消息", async () => {
    const { chats, events, records } = setup();
    const claude = { agent: "claude" as const, cwd: "/tmp" };
    const chainId = await chats.send({ ...claude, text: "早先" });
    await ready(events);
    await chats.release(chainId);
    records[0]!.seenSeq = 0;
    let after = events.length;
    await chats.send({ ...claude, chainId, text: "", compact: true });
    await ready(events, after);
    expect(records[0]!.seenSeq).toBe(0);
    after = events.length;
    await chats.send({ ...claude, chainId, text: "接着" });
    await ready(events, after);
    expect((await textsOf(chats, chainId)).at(-1)).toMatch(/Cagemate 交接[\s\S]*早先[\s\S]*接着/);
    expect(records[0]!.seenSeq).toBe(5);
  });

  it("压缩失败、无法续接和晚到的命令列表", async () => {
    const failed = setup(["--compact-fails"]);
    const codex = { agent: "codex" as const, cwd: "/tmp" };
    const chainId = await failed.chats.send({ ...codex, text: "占用" });
    await ready(failed.events);
    const after = failed.events.length;
    await failed.chats.send({ ...codex, chainId, text: "", compact: true });
    await ready(failed.events, after);
    expect((await textsOf(failed.chats, chainId)).at(-1)).toBe("notice:压缩上下文失败：太短");
    await failed.chats.release(chainId);
    failed.records[0]!.nativeId = "missing";
    await failed.chats.send({ ...codex, chainId, text: "", compact: true });
    await until(() => (lives(failed.events).at(-1) === null && failed.history.get(chainId)?.length === 5 ? true : undefined));
    expect(failed.records[0]!.nativeId).toBe("missing");
    await expect(failed.chats.send({ ...message, text: "", compact: true })).rejects.toThrow();

    const late = setup(["--compress"]);
    const grok = { ...message, cli: "grok" as const };
    const other = await late.chats.send({ ...grok, text: "占用" });
    expect((await ready(late.events)).compact).toBeUndefined();
    await late.chats.release(other);
    const mark = late.events.length;
    await late.chats.send({ ...grok, chainId: other, text: "", compact: true });
    expect((await ready(late.events, mark)).compact).toBe("compress");
    expect((await textsOf(late.chats, other)).at(-1)).toContain("上下文已压缩");
  });

  it("Grok 的权限模式默认全部放行，可以预选和随时切换，续接时沿用", async () => {
    const grok = { ...message, cli: "grok" as const };
    const options = new ChatOptions();
    // 旧缓存里没有这一项。
    options.saveTool("cursor:grok", { options: [] });
    const { chats, events } = setup(["--config"], undefined, { options });
    const level = (view: { options: { id: string; value: string }[] } | null) => view?.options.find((item) => item.id === GROK_PERMISSION)?.value;
    const say = async (chainId?: string) => {
      const after = events.length;
      const id = await chats.send({ ...grok, chainId, text: "放行档位" });
      await ready(events, after);
      return { id, said: (await textsOf(chats, id)).at(-1), shown: level((await chats.open(id)).live) };
    };
    expect(level(await chats.setup(grok))).toBe("bypassPermissions");
    await chats.preset(grok, GROK_PERMISSION, "default");
    const first = await say();
    expect(first).toMatchObject({ said: "assistant:ask", shown: "default" });
    const chainId = first.id;
    await expect(chats.setOption(chainId, GROK_PERMISSION, "x")).rejects.toThrow();
    await chats.setOption(chainId, GROK_PERMISSION, "auto");
    await chats.setOption(chainId, "model", "b");
    expect(await say(chainId)).toMatchObject({ said: "assistant:auto", shown: "auto" });
    await chats.release(chainId);
    expect(level(await chats.setup(grok))).toBe("bypassPermissions");
    expect(level(await chats.setup({ ...grok, chainId }))).toBe("auto");
    expect(await say(chainId)).toMatchObject({ said: "assistant:auto", shown: "auto" });
  });

  it("内置任务每次都按设置的模型和全部放行执行，不动新对话草稿的选择", async () => {
    const { chats, events, titles, task } = setup(["--config"]);
    const grok = { agent: "cursor" as const, cli: "grok" as const, cwd: "/tmp" };
    await chats.setup(grok);
    await chats.preset(grok, GROK_PERMISSION, "default");
    const run = async (chainId?: string) => {
      const after = events.length;
      const id = await chats.send({ ...grok, chainId, text: "", task: { action: "start" } });
      const live = await ready(events, after);
      const value = (key: string) => live.options.find((item) => item.id === key)?.value;
      return { id, model: value("model"), level: value(GROK_PERMISSION) };
    };
    const first = await run();
    const chainId = first.id;
    expect(first).toMatchObject({ model: "b", level: "bypassPermissions" });
    expect(task.starts[0]).toMatchObject({ action: "start" });
    expect(titles).toEqual([]);
    expect((await chats.open(chainId)).entries[0]!.item).toMatchObject({ type: "user", text: "配置", task: "启动服务" });
    expect(await textsOf(chats, chainId)).toEqual(["user:配置", "assistant:b/low"]);
    expect((await chats.setup(grok)).options.find((item) => item.id === GROK_PERMISSION)?.value).toBe("default");

    // 工具还在运行。
    await chats.setOption(chainId, "model", "a");
    await chats.setOption(chainId, GROK_PERMISSION, "auto");
    expect(await run(chainId)).toMatchObject({ model: "b", level: "bypassPermissions" });

    // 重新启动。
    await chats.setOption(chainId, GROK_PERMISSION, "auto");
    await chats.release(chainId);
    task.model = "a";
    task.prompt = "放行档位";
    expect(await run(chainId)).toMatchObject({ model: "a", level: "bypassPermissions" });
    expect((await textsOf(chats, chainId)).at(-1)).toBe("assistant:all");

    task.model = "gone";
    task.prompt = "配置";
    expect(await run(chainId)).toMatchObject({ model: "a" });
    expect(await textsOf(chats, chainId)).toContain("notice:当前工具没有提供模型 gone，沿用 a。");
  });

  it("工具没启动时也能看和选配置，发送时先生效，续接时沿用", async () => {
    const { chats, events, records, adapters } = setup(["--config"]);
    const [first] = await Promise.all([chats.setup(message), chats.setup(message)]);
    expect(first.options.map((item) => item.value)).toEqual(["low", "a"]);
    expect(adapters.probes).toBe(1);
    expect(records).toEqual([]);
    expect(events).toEqual([]);
    await expect(chats.preset(message, "model", "x")).rejects.toThrow();
    await chats.preset(message, "model", "b");
    const chainId = await chats.send({ ...message, text: "配置" });
    await ready(events);
    expect(await textsOf(chats, chainId)).toContain("assistant:b/low");
    await chats.release(chainId);

    expect((await chats.setup(message)).options[1]!.value).toBe("a");
    expect((await chats.setup({ ...message, chainId })).options[1]!.value).toBe("b");
    await chats.preset({ ...message, chainId }, "effort", "high");
    const after = events.length;
    await chats.send({ ...message, chainId, text: "配置" });
    await ready(events, after);
    expect((await textsOf(chats, chainId)).at(-1)).toBe("assistant:b/high");
  });

  it("Cursor 的模型参数跟着模型走，旧缓存换成新写法", async () => {
    const options = new ChatOptions();
    const old = { options: [{ id: "model", name: "Model", category: "model", value: "a[effort=high]", choices: [{ value: "a[effort=high]", name: "a" }] }] };
    options.saveTool("cursor:cursor", old);
    options.saveChat("chat-1", "cursor:cursor", old);
    const { chats, events } = setup(["--params"], undefined, { options });
    const shown = (view: { options: { id: string; value: string }[] }) => view.options.map((item) => `${item.id}=${item.value}`);
    expect(shown(await chats.setup(message))).toEqual(["model=a", "effort=low"]);
    await chats.preset(message, "effort", "high");
    expect(shown(await chats.preset(message, "model", "b"))).toEqual(["model=b", "reasoning=medium"]);
    await expect(chats.preset(message, "effort", "high")).rejects.toThrow();
    await chats.preset(message, "reasoning", "max");
    const chainId = await chats.send({ ...message, text: "配置" });
    await ready(events);
    expect(await textsOf(chats, chainId)).toEqual(["user:配置", "assistant:b/max"]);
  });

  it("旧写法记下的 Cursor 模型在续接时还原成模型和参数", async () => {
    const options = new ChatOptions();
    options.saveChat("chat-1", "cursor:cursor", { options: [{ id: "model", name: "Model", category: "model", value: "b[reasoning=max]", choices: [{ value: "b[reasoning=max]", name: "b" }] }] });
    const { chats, events } = setup(["--params"], undefined, { options });
    const chainId = await chats.send({ ...message, text: "配置" });
    await ready(events);
    expect(await textsOf(chats, chainId)).toEqual(["user:配置", "assistant:b/max"]);
  });

  it("预先选的权限模式没生效时不发送", async () => {
    const { chats, events } = setup(["--no-mode"]);
    await chats.setup(message);
    await chats.preset(message, "__mode", "plan");
    const chainId = await chats.send({ ...message, text: "你好" });
    await ready(events);
    expect(await textsOf(chats, chainId)).toEqual(["user:你好", expect.stringContaining("这条消息没有发送")]);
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
    await chats.cancel(chainId);
    await ready(events);
    expect(await textsOf(chats, chainId)).toContain("notice:已停止。");
  });

  const users = async (chats: Chats, chainId: string) => (await textsOf(chats, chainId)).filter((text) => text.startsWith("user:"));
  const queueOf = async (chats: Chats, chainId: string) => (await chats.open(chainId)).queue;
  const gate = (events: ChatEvent[]) => until(() => lives(events).flatMap((live) => live?.permissions ?? [])[0]);
  const started = (events: ChatEvent[]) =>
    until(() => events.find((event) => event.type === "items" && event.entries.some((entry) => "text" in entry.item && entry.item.text === "开始等待")));

  it("回复中发的消息排队，结束后依次发送", async () => {
    const { chats, events } = setup();
    const chainId = await chats.send({ ...message, text: "需要权限" });
    await chats.send({ ...message, chainId, text: "第二" });
    await chats.send({ ...message, chainId, text: "不要了" });
    await chats.send({ ...message, chainId, text: "第三" });
    const queue = await queueOf(chats, chainId);
    expect(queue.items.map((item) => item.text)).toEqual(["第二", "不要了", "第三"]);
    expect(chats.unqueue(chainId, queue.items[1]!.id)).toEqual({ text: "不要了", attachments: [] });
    chats.permission(chainId, (await gate(events)).id, "yes");
    await ready(events);
    expect(await users(chats, chainId)).toEqual(["user:需要权限", "user:第二", "user:第三"]);
    expect((await queueOf(chats, chainId)).items).toEqual([]);
  });

  it("停止后队列暂停，继续时用当前选的工具", async () => {
    const { chats, events, records, history } = setup();
    const chainId = await chats.send({ ...message, text: "等待一下" });
    await started(events);
    await chats.send({ ...message, chainId, text: "又一条" });
    await chats.cancel(chainId);
    await ready(events);
    expect(await queueOf(chats, chainId)).toMatchObject({ paused: true, items: [{ text: "又一条" }] });
    const after = events.length;
    // 清掉记录，免得交接内容里的“等待一下”让新工具也停住。
    await chats.release(chainId);
    history.set(chainId, []);
    await chats.resumeQueue(chainId, "", { agent: "codex" });
    await ready(events, after);
    expect(await users(chats, chainId)).toEqual(["user:又一条"]);
    expect(records.map((record) => record.agent)).toEqual(["cursor", "codex"]);
  });

  it("立即发送会打断当前回复并先发这一条", async () => {
    const { chats, events } = setup();
    const chainId = await chats.send({ ...message, text: "等待一下" });
    await started(events);
    await chats.send({ ...message, chainId, text: "甲" });
    await chats.send({ ...message, chainId, text: "乙" });
    await chats.resumeQueue(chainId, (await queueOf(chats, chainId)).items[1]!.id, { agent: "cursor" });
    await ready(events);
    expect(await users(chats, chainId)).toEqual(["user:等待一下", "user:乙", "user:甲"]);
  });

  it("回复失败时保留队列；换账号后队列接着发", async () => {
    const failed = setup();
    const broken = await failed.chats.send({ ...message, text: "崩溃" });
    await failed.chats.send({ ...message, chainId: broken, text: "留着" });
    await until(() => (lives(failed.events).includes(null) ? true : undefined));
    expect(await queueOf(failed.chats, broken)).toMatchObject({ paused: true, items: [{ text: "留着" }] });

    const { chats, events } = setup();
    const chainId = await chats.send({ ...message, text: "需要权限" });
    const permission = await gate(events);
    await chats.send({ ...message, chainId, text: "接着发" });
    chats.releaseAgent("cursor");
    chats.permission(chainId, permission.id, "yes");
    await ready(events);
    expect(await users(chats, chainId)).toEqual(["user:需要权限", "user:接着发"]);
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
    expect(reply).toContain("[Cagemate 交接]");
    expect(reply).toContain("## Grok\n收到：第一句");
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
    expect(reply).toMatch(/^assistant:收到：\[Cagemate 交接\]/);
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
    quota.resetAt = Date.now() + 3_600_000;
    const chainId = await chats.send({ ...message, text: "额度" });
    const limited = await until(() => events.find((event) => event.type === "limited"));
    expect(limited).toMatchObject({ chainId, agent: "cursor", accountId: "acc" });
    expect((await textsOf(chats, chainId)).at(-1)).toMatch(/^notice:/);
    expect((await chats.open(chainId)).entries.at(-1)!.item).toMatchObject({ resetAt: quota.resetAt });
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

  it("回合结束列出改过的文件：编辑带行数，命令生成的经 git 状态补上", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "a.txt"), "1\n3\n4\n");
    fs.writeFileSync(path.join(dir, "old.txt"), "本轮之前就改过");
    const files = ["a.txt", "gen.txt", "old.txt"].map((name) => ({ path: name, state: "M" }));
    const { chats, events } = setup([], async () => [{ path: dir, files }] as unknown as GitRepo[]);
    const chainId = await chats.send({ ...message, cwd: dir, text: `改文件 ${dir}` });
    await ready(events);
    expect((await chats.open(chainId)).entries.at(-1)!.item).toMatchObject({
      type: "changes",
      files: [{ path: path.join(dir, "a.txt"), added: 2, removed: 1 }, { path: path.join(dir, "gen.txt") }],
    });
  });

  it.each([
    ["claude", { agent: "claude" as const }, {}],
    ["codex", { agent: "codex" as const }, { subagents: {} }],
    ["cursor", { agent: "cursor" as const }, { _meta: { subagents: true, parameterizedModelPicker: true } }],
    ["grok", { agent: "cursor" as const, cli: "grok" as const }, {}],
  ])("%s 的子代理步骤记在发起它的调用下，不混进主回复", async (kind, tool, capabilities) => {
    const { chats, events } = setup();
    const chainId = await chats.send({ ...message, ...tool, text: "能力" });
    await ready(events);
    const declared = JSON.parse((await textsOf(chats, chainId))[1]!.slice("assistant:".length)) as Record<string, unknown>;
    expect(declared).toMatchObject(capabilities);

    const mark = events.length;
    await chats.send({ ...message, ...tool, chainId, text: `子代理 ${kind}` });
    // Codex 这条会让子代理请求权限。
    if (kind === "codex") {
      const permission = await until(() => lives(events.slice(mark)).flatMap((live) => live?.permissions ?? [])[0]);
      expect(permission.title).toBe("删除文件");
      expect(permission.from).toBe("排查登录");
      chats.permission(chainId, permission.id, "yes");
    }
    await ready(events, mark);
    const items = (await chats.open(chainId)).entries.map((entry) => entry.item);
    expect(items.filter((item) => item.type === "notice")).toEqual([]);
    expect(items.flatMap((item) => (item.type === "assistant" ? [item.text] : [])).slice(1)).toEqual(["好了"]);

    const tools = items.flatMap((item) => (item.type === "tool" ? [item] : []));
    const launch = tools.find((item) => item.subagent)!;
    expect(launch).toMatchObject({ status: "completed", subagent: { report: "子代理的结论" } });
    expect(tools.find((item) => item.toolCallId === "step")).toMatchObject({ parent: launch.toolCallId });
    if (kind === "codex") expect(tools.find((item) => item.toolCallId === "ask")).toMatchObject({ parent: launch.toolCallId });
    if (kind === "cursor") expect(launch.toolCallId).toBe("launch");
    if (kind === "grok") expect(tools.find((item) => item.toolCallId === "bg")).toMatchObject({ background: true });
  });

  it("工作流在回合结束后继续跟踪，期间不释放进程，结束后补上结果", async () => {
    const asked: unknown[] = [];
    const { chats, events } = setup([], undefined, {
      idleMs: 300,
      savedRuns: async (_session, queries) => {
        asked.push(...queries);
        return Object.fromEntries(queries.map((query) => [query.key, { status: "completed", result: "全部完成" }]));
      },
    });
    const claude = { ...message, agent: "claude" as const };
    const chainId = await chats.send({ ...claude, text: "跑工作流" });
    const permission = await until(() => lives(events).flatMap((live) => live?.permissions ?? [])[0]);
    expect(permission.workflow).toEqual({ name: "demo", description: "演示", phases: ["一"] });
    chats.permission(chainId, permission.id, "yes");
    expect((await ready(events)).tasks).toEqual(["wf"]);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect((await chats.open(chainId)).live?.tasks).toEqual(["wf"]);

    await chats.send({ ...claude, chainId, text: "收尾" });
    const saved = () => (asked.length ? true : undefined);
    await until(saved);
    await until(() => (lives(events).at(-1) === null ? true : undefined));
    const item = (await chats.open(chainId)).entries[1]!.item;
    expect(asked).toMatchObject([{ key: 1, taskId: "w1", runId: "wf_1" }]);
    expect(item).toMatchObject({ task: { state: "completed" }, workflow: { result: "全部完成", agents: [{ label: "a", state: "done" }] } });
  });

  it("工作流运行中就补上已完成代理的全文", async () => {
    const full = { summary: "查完了", detail: "细".repeat(2_000) };
    const { chats, events, stored } = setup([], undefined, {
      journal: async () => ({ offset: 100, results: { g2: full }, prompts: { g2: "去查" } }),
      savedRuns: async (_session, queries) =>
        Object.fromEntries(queries.map((query) => [query.key, { status: "completed", full: true, result: full, workflowProgress: [{ type: "workflow_agent", index: 2, agentId: "g2", label: "b", state: "done" }] }])),
    });
    const claude = { ...message, agent: "claude" as const };
    const chainId = await chats.send({ ...claude, text: "跑工作流，先完成一个" });
    const permission = await until(() => lives(events).flatMap((live) => live?.permissions ?? [])[0]);
    chats.permission(chainId, permission.id, "yes");
    const latest = () => events.flatMap((event) => (event.type === "items" ? event.entries : [])).flatMap(({ item }) => (item.type === "tool" && item.workflow ? [item.workflow] : [])).at(-1);
    const agent = await until(() => latest()?.agents.find((item) => item.resultRef));
    expect(agent).toMatchObject({ resultBrief: "查完了", prompt: "去查" });
    expect(JSON.parse(stored[agent.resultRef!]!)).toEqual(full);
    await chats.send({ ...claude, chainId, text: "收尾" });
    const done = await until(() => (latest()?.saved ? latest() : undefined));
    expect(done).toMatchObject({ full: true, resultRef: agent.resultRef, agents: [{ resultRef: agent.resultRef }] });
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

describe("修改已发出的消息", () => {
  const claude = { agent: "claude" as const, cwd: "/tmp" };

  function editable(args: string[] = []) {
    const store = `${tempDir()}/sessions.json`;
    const context = setup([`--history=${store}`, ...args]);
    const say = async (target: { agent: "claude" | "codex" | "cursor"; cli?: "grok"; cwd: string }, text: string, chainId?: string, files?: string[]) => {
      const mark = context.events.length;
      const id = await context.chats.send({ ...target, chainId, text, files });
      await ready(context.events, mark);
      return id;
    };
    const at = async (chainId: string, seq: number) => ({ seq, at: (await context.chats.open(chainId)).entries[seq]!.item.at });
    const edit = async (target: Parameters<typeof say>[0], chainId: string, seq: number, text: string, files?: string[]) => {
      const mark = context.events.length;
      await context.chats.send({ ...target, chainId, text, files, edit: await at(chainId, seq) });
      await ready(context.events, mark);
    };
    const native = (id: string) => (JSON.parse(fs.readFileSync(store, "utf8")) as Record<string, string[][]>)[id]!;
    return { ...context, say, at, edit, native };
  }

  it("Claude 从这条消息之前分出新会话，之后的历史丢弃，配置沿用", async () => {
    const { chats, events, records, history, titles, say, edit, native } = editable(["--config"]);
    const chainId = await say(claude, "一");
    await say(claude, "二", chainId);
    await say(claude, "三", chainId);
    await chats.setOption(chainId, "model", "b");
    await edit(claude, chainId, 2, "看配置");
    expect(await textsOf(chats, chainId)).toEqual(["user:一", "assistant:收到：一", "user:看配置", "assistant:b/low"]);
    expect(history.get(chainId)).toHaveLength(4);
    expect(events).toContainEqual({ type: "truncate", chainId, from: 2 });
    expect(records[0]).toMatchObject({ nativeId: "native-2", seenSeq: 4 });
    expect(native("native-2")).toEqual([["一"], ["看配置"]]);

    // 第一条之前没有内容，另开会话并换标题。
    await chats.release(chainId);
    await edit(claude, chainId, 0, "重来");
    expect(await textsOf(chats, chainId)).toEqual(["user:重来", "assistant:收到：重来"]);
    expect(native(records[0]!.nativeId!)).toEqual([["重来"]]);
    expect(titles.at(-1)).toBe("重来");
  });

  it("Grok 原地回退，原来的附件可以保留", async () => {
    const grok = { agent: "cursor" as const, cli: "grok" as const, cwd: "/tmp" };
    const { chats, records, say, edit, native } = editable(["--grok"]);
    const file = (await chats.attachments.attachData("日志.txt", Buffer.from("boom"))) as Extract<ChatAttachment, { type: "file" }>;
    const chainId = await say(grok, "一");
    await say(grok, "二\n第二行", chainId, [file.id]);
    await edit(grok, chainId, 2, "改过", [file.id]);
    expect(records[0]!.nativeId).toBe("native-1");
    expect(native("native-1")[1]).toEqual(["改过", expect.stringContaining("日志.txt")]);
    await edit(grok, chainId, 0, "再来");
    expect(native("native-1")).toEqual([["再来"]]);
  });

  it("原消息带着交接内容时重新交接，其他工具见过的旧内容作废", async () => {
    const codex = { agent: "codex" as const, cwd: "/tmp" };
    const { chats, records, say, edit, native } = editable();
    const chainId = await say(claude, "一");
    await say(codex, "二", chainId);
    await say(claude, "三", chainId);
    await say(codex, "四", chainId);
    await edit(claude, chainId, 4, "改三");
    const last = native(records[0]!.nativeId!).at(-1)!;
    expect(last[0]).toContain("[Cagemate 交接]");
    expect(last[0]).toContain("二");
    expect(last[1]).toBe("改三");
    expect(records[1]).toMatchObject({ nativeId: undefined, seenSeq: 0 });
    expect(await textsOf(chats, chainId)).toHaveLength(6);
  });

  it("回退失败、回复中或工具不支持时历史不动", async () => {
    const { chats, events, records, say, at } = editable(["--no-fork"]);
    const chainId = await say(claude, "一");
    await say(claude, "二", chainId);
    const before = await textsOf(chats, chainId);
    const target = await at(chainId, 2);
    await expect(chats.send({ ...claude, chainId, text: "改", edit: target })).rejects.toThrow();
    await expect(chats.send({ ...claude, chainId, text: "改", edit: { ...target, at: 1 } })).rejects.toThrow(/已经变了/);
    await expect(chats.send({ ...message, chainId, text: "改", edit: target })).rejects.toThrow(/不支持/);
    expect(await textsOf(chats, chainId)).toEqual(before);
    expect(records[0]!.nativeId).toBe("native-1");
    expect(events.some((event) => event.type === "truncate")).toBe(false);
    await chats.send({ ...claude, chainId, text: "等待一下" });
    await expect(chats.send({ ...claude, chainId, text: "改", edit: target })).rejects.toThrow(/回复结束/);
  });
});

describe("重启应用后恢复", () => {
  const grok = { agent: "cursor" as const, cli: "grok" as const, cwd: "/tmp" };
  const waiting = (events: ChatEvent[]) =>
    until(() => events.find((event) => event.type === "items" && event.entries.some((entry) => "text" in entry.item && entry.item.text === "开始等待")));

  function app(args: string[] = []) {
    const dir = tempDir();
    const store = `${dir}/sessions.json`;
    const saved = `${dir}/pending`;
    const first = setup([`--history=${store}`, "--grok", ...args], undefined, { pending: new ChatPending(saved) });
    const restart = (extra: Partial<ChatDeps> = {}) =>
      setup([`--history=${store}`, "--grok", ...args], undefined, { api: first.api, pending: new ChatPending(saved), attachments: new ChatFiles(() => dir), ...extra });
    const native = (id = "native-1") => (JSON.parse(fs.readFileSync(store, "utf8")) as Record<string, string[][]>)[id]!;
    const left = () => (fs.existsSync(saved) ? fs.readdirSync(saved) : []);
    return { ...first, saved, restart, native, left };
  }

  it("继续被中断的回复，再依次发出排队的消息和附件", async () => {
    const { chats, events, records, restart, native, left } = app();
    const chainId = await chats.send({ ...grok, text: "等待一下" });
    await waiting(events);
    const file = (await chats.attachments.attachData("日志.txt", Buffer.from("boom"))) as Extract<ChatAttachment, { type: "file" }>;
    await chats.send({ ...grok, chainId, text: "第二", files: [file.id] });
    await chats.send({ ...grok, chainId, text: "第三" });
    await chats.shutdown();

    const next = restart();
    expect((await next.chats.open(chainId)).queue).toMatchObject({ paused: false, items: [{ text: "第二", attachments: 1 }, { text: "第三" }] });
    // 恢复之前发的消息排在后面。
    await next.chats.send({ ...grok, chainId, text: "第四" });
    expect(next.chats.hasInterrupted()).toBe(true);
    await next.chats.recover();
    await ready(next.events);
    expect(await textsOf(next.chats, chainId)).toEqual([
      "user:等待一下",
      "assistant:开始等待",
      "notice:上次的回复被中断，已自动继续。",
      "assistant:继续做完",
      "user:第二",
      expect.stringContaining("日志.txt"),
      "user:第三",
      "assistant:收到：第三",
      "user:第四",
      "assistant:收到：第四",
    ]);
    expect(native()[1]).toEqual([expect.stringMatching(/^\[Cagemate 续接\]/)]);
    expect(records[0]!.seenSeq).toBe(10);
    expect(left()).toEqual([]);

    // 续接的那一轮不影响修改之前的消息。
    const mark = next.events.length;
    const { item } = (await next.chats.open(chainId)).entries[6]!;
    await next.chats.send({ ...grok, chainId, text: "改过", edit: { seq: 6, at: item.at } });
    await ready(next.events, mark);
    expect(native().map((turn) => turn[0]!.slice(0, 4))).toEqual(["等待一下", "[Cag", "第二", "改过"]);
  });

  it("工具没记住被中断的消息时连同经过一起交给它", async () => {
    const { chats, events, records, restart, native } = app();
    const chainId = await chats.send({ ...grok, text: "等待一下" });
    await waiting(events);
    await chats.shutdown();
    records[0]!.nativeId = "missing";
    const next = restart();
    await next.chats.recover();
    await ready(next.events);
    expect((await textsOf(next.chats, chainId)).at(-1)).toBe("assistant:继续做完");
    expect(native("native-2")).toEqual([[expect.stringMatching(/^\[Cagemate 交接\][\s\S]*等待一下[\s\S]*开始等待/)]]);
  });

  it("还没交给工具的消息原样重发", async () => {
    const { chats, events, restart, native } = app();
    const chainId = await chats.send({ ...grok, text: "一" });
    await ready(events);
    await chats.shutdown();
    const stuck = restart({ spawn: () => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["pipe", "pipe", "pipe"], detached: true }) });
    await stuck.chats.send({ ...grok, chainId, text: "二" });
    await stuck.chats.shutdown();
    const next = restart();
    await next.chats.recover();
    await ready(next.events);
    expect(await textsOf(next.chats, chainId)).toEqual(["user:一", "assistant:收到：一", "user:二", "assistant:收到：二"]);
    expect(native()).toEqual([["一"], ["二"]]);
  });

  it("手动停止的不继续，暂停的队列保留；删掉的对话不恢复", async () => {
    const { chats, events, restart, left } = app();
    const chainId = await chats.send({ ...grok, text: "等待一下" });
    await waiting(events);
    await chats.send({ ...grok, chainId, text: "留着" });
    await chats.cancel(chainId);
    await ready(events);
    await chats.shutdown();
    const next = restart();
    expect(next.chats.hasInterrupted()).toBe(false);
    expect((await next.chats.open(chainId)).queue).toMatchObject({ paused: true, items: [{ text: "留着" }] });
    await next.chats.recover(() => false);
    expect((await next.chats.open(chainId)).queue.items).toEqual([]);
    expect(left()).toEqual([]);
  });

  it("启动失败或反复中断时停下并暂停队列", async () => {
    const { chats, events, api, history, saved, restart, left } = app();
    const chainId = await chats.send({ ...grok, text: "等待一下" });
    await waiting(events);
    await chats.send({ ...grok, chainId, text: "留着" });
    await chats.shutdown();
    const file = `${saved}/${chainId}.json`;
    const copy = fs.readFileSync(file, "utf8");

    const broken = (async (method: string, route: string, body: unknown) => {
      if (route === "/chats/start") throw new Error("没有账号");
      return api(method as "POST", route, body);
    }) as typeof api;
    const failed = restart({ api: broken });
    await failed.chats.recover();
    expect((await textsOf(failed.chats, chainId)).at(-1)).toBe("notice:没能自动继续上次中断的回复：没有账号");
    expect((await failed.chats.open(chainId)).queue.paused).toBe(true);

    const record = JSON.parse(copy);
    record.turn.attempts = 3;
    record.turn.last = history.get(chainId)!.length - 1;
    fs.writeFileSync(file, JSON.stringify(record));
    const tired = restart();
    await tired.chats.recover();
    expect((await textsOf(tired.chats, chainId)).at(-1)).toContain("已停止重试");
    expect(tired.chats.activity()).toEqual([]);
    tired.chats.dropQueue(chainId);
    expect(left()).toEqual([]);
  });
});
