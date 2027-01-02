import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { request } from "../src/core/api";
import { chatBlocks } from "../src/core/chatGroups";
import { answerRecord, cleanAnswers, formOf, grokProposal, modeSwitch, nextMode, openPlan, planChoices, proposalBody, proposalTitle } from "../src/core/chatPlan";
import { planRewind } from "../src/core/chatRewind";
import { handoffText, type ChatEntry, type ChatItem } from "../src/core/chats";
import { ChatFiles } from "../src/main/chatFiles";
import { ChatOptions, RESUME, withPicks, type ChatSetup } from "../src/main/chatOptions";
import { Chats, parseChatSend, type ChatEvent, type ChatLive, type ChatSend } from "../src/main/chats";
import { tempDir } from "./helpers";

const choices = (...values: string[]) => values.map((value) => ({ value, name: value }));
const claude = (value: string): ChatSetup => ({ options: [{ id: "mode", name: "Mode", category: "mode", value, choices: choices("default", "acceptEdits", "plan", "auto") }] });
const codex: ChatSetup = {
  options: [
    { id: "mode", name: "Mode", category: "mode", value: "auto", choices: choices("read-only", "auto") },
    { id: "collaboration_mode", name: "Collaboration", category: "collaboration_mode", value: "default", choices: choices("default", "plan") },
  ],
};
const grok: ChatSetup = { modes: { current: "default", available: choices("default", "plan", "ask") }, options: [] };

describe("工作模式", () => {
  it("各家的选项统一成 Agent / Plan", () => {
    expect(modeSwitch(codex)).toMatchObject({ id: "collaboration_mode", current: "agent", exclusive: true, agent: "default" });
    const found = modeSwitch(grok)!;
    expect(found).toMatchObject({ id: "__mode", exclusive: true, agent: "default" });
    expect(found.values.map((item) => item.mode)).toEqual(["agent", "plan", "ask"]);
    expect(nextMode(found)).toBe("plan");
    expect(nextMode(modeSwitch(withPicks(grok, { __mode: "ask" }))!)).toBe("default");
    expect(modeSwitch({ options: [{ id: "mode", name: "Mode", category: "mode", value: "plan", choices: choices("agent", "plan", "ask") }] })).toMatchObject({ current: "plan", exclusive: true });
    expect(modeSwitch({ options: [codex.options[0]!] })).toBeUndefined();
  });

  it("Claude 退出 Plan 后回到原来的权限", () => {
    const planned = withPicks(claude("acceptEdits"), { mode: "plan" });
    expect(planned.resume).toBe("acceptEdits");
    expect(modeSwitch(withPicks(planned, {}))).toMatchObject({ current: "plan", agent: "acceptEdits", exclusive: false });
    expect(withPicks(planned, { mode: "auto" }).resume).toBeUndefined();
    expect(modeSwitch(claude("plan"))?.agent).toBe("default");
  });

  it("审批选项优先用原来的权限，不知道时默认全部放行", () => {
    const options = ["exit-plan-bypass", "exit-plan-accept-edits", "exit-plan-default"].map((optionId) => ({ optionId, name: optionId, kind: "allow_once" }));
    options.unshift({ optionId: "reject", name: "No", kind: "reject_once" });
    expect(planChoices(options)[0]!.mode).toBe("bypassPermissions");
    expect(planChoices(options, "default")[0]!.mode).toBe("default");
    expect(planChoices(options, "auto")[0]!.mode).toBe("default");
    expect(planChoices(options).at(-1)).toMatchObject({ optionId: "reject", approve: false });
  });
});

const origin = { agent: "claude" as const, at: 1 };
const user = (planning = true): ChatItem => ({ ...origin, type: "user", text: "hi", ...(planning ? { planning } : {}) });
const reply: ChatItem = { ...origin, type: "assistant", text: "ok" };
const card = (decision?: "approved" | "declined", extra: object = {}): ChatItem =>
  ({ ...origin, type: "tool", toolCallId: "p", title: "p", kind: "other", status: "completed", content: [], locations: [], proposal: { text: "正文", ...(decision ? { decision } : {}) }, ...extra }) as ChatItem;
const entries = (...items: ChatItem[]): ChatEntry[] => items.map((item, seq) => ({ seq, item }));

describe("计划内容", () => {
  it("读出 Grok 计划文件的头部", () => {
    const content = '---\nname: "A: \\"B\\""\noverview: |\n  一\n  二\ntodos:\n  - id: "0"\n    content: 做事\n    status: in_progress\n  - id: x\n    content: \'it\'\'s\'\n    status: cancelled\nisProject: false\n---\n\n# 标题\n\n正文';
    expect(grokProposal(content, "file:///a.md")).toEqual({ title: 'A: "B"', overview: "一\n二", text: "# 标题\n\n正文", todos: [{ id: "0", content: "做事", status: "in_progress" }], file: { uri: "file:///a.md", content } });
    expect(grokProposal("只有正文")).toEqual({ text: "只有正文" });
    expect(proposalTitle({ text: "# 标题\n\n正文" })).toBe("标题");
    expect(proposalBody({ text: "# 标题\n\n正文" })).toBe("正文");
  });

  it("找出还能执行的计划", () => {
    expect(openPlan(entries(user(), card()))?.seq).toBe(1);
    expect(openPlan(entries(user(), card("declined"), user(), reply))?.seq).toBe(1);
    expect(openPlan(entries(user(), card("approved")))).toBeUndefined();
    expect(openPlan(entries(user(), card(), user(false), reply))).toBeUndefined();
    expect(openPlan(entries(user(), reply))).toEqual({ seq: 0, at: 1 });
    expect(openPlan(entries(user(), reply, { ...origin, type: "notice", tone: "info", text: "已停止。" }))).toBeUndefined();
  });

  it("计划单独成块，Cursor 重复的清单隐藏，交接时带上", () => {
    const cursor = { agent: "cursor" as const, cli: "cursor" as const };
    const list: ChatItem = { ...cursor, at: 1, type: "plan", entries: [{ content: "x", status: "pending" }] };
    expect(chatBlocks(entries(user(), card(undefined, cursor), list)).map((block) => block.type)).toEqual(["item", "review"]);
    expect(chatBlocks(entries(user(), card(undefined, { ...cursor, cli: "grok" }), { ...list, cli: "grok" })).map((block) => block.type)).toEqual(["item", "review", "item"]);
    expect(handoffText([user(), card("approved")])).toContain("用户已同意执行");
  });

  it("Grok 原生执行的那一轮不影响回退", () => {
    const g = { agent: "cursor" as const, cli: "grok" as const };
    const said = (text: string, executed = false): ChatItem => ({ ...g, at: 1, type: "user", text, ...(executed ? { executed } : {}) });
    const items = [said("one"), reply, said("run", true), reply, said("two"), reply].map((item) => ({ ...item, ...g }));
    const history = { earlier: false, turns: ["one", "two"].map((text, promptIndex) => ({ text, images: 0, replies: [], promptIndex })) };
    expect(planRewind(items, 4, history).cut?.promptIndex).toBe(1);
    expect(() => planRewind(items, 2, history)).toThrow();
  });
});

describe("提问表单", () => {
  it("Codex 的其他回答并进同一道题", () => {
    const form = formOf({
      mode: "form",
      message: "Codex needs your input to continue.",
      requestedSchema: {
        type: "object",
        required: ["db"],
        properties: {
          db: { type: "string", title: "用哪个库？", description: "数据库", oneOf: [{ const: "PG", title: "PG" }, { const: "None of the above", title: "None of the above" }], _meta: { codex: { isOther: true, isSecret: false } } },
          db_note: { type: "string", title: "note", _meta: { codex: { questionId: "db", role: "user_note" } } },
        },
      },
    })!;
    expect(form.title).toBe("需要你回答");
    expect(form.questions).toEqual([{ id: "db", text: "用哪个库？", tag: "数据库", required: true, kind: "single", choices: [{ value: "PG", label: "PG" }], custom: { id: "db_note", other: "None of the above" } }]);
    const answers = cleanAnswers(form, { db: "乱填", db_note: " SQLite ", extra: 1 });
    expect(answers).toEqual({ db: "None of the above", db_note: "SQLite" });
    expect(answerRecord(form, answers)).toEqual([{ question: "用哪个库？", answer: "SQLite" }]);
  });

  it("画不出来的表单不接", () => {
    expect(formOf({ mode: "url" })).toBeUndefined();
    expect(formOf({ mode: "form", requestedSchema: { properties: { a: { type: "object" } } } })).toBeUndefined();
  });
});

// ---- 经过对话客户端 ----

const FAKE = path.join(__dirname, "fixtures", "fakePlanAgent.mjs");
const instances: Chats[] = [];
afterEach(async () => {
  for (const chats of instances.splice(0)) await chats.releaseAll();
});

async function until<T>(read: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("等待超时");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function setup(kind: "claude" | "codex" | "grok" | "cursor") {
  const dir = tempDir();
  const file = path.join(dir, ".cursor", "plans", "a.plan.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const history: ChatItem[] = [];
  const record: { nativeId?: string; seenSeq: number } = { seenSeq: 0 };
  const flags: string[] = [];
  const api = (async (_method: string, route: string, body: any) => {
    if (route === "/chats/adapters") return { ready: true };
    if (route === "/chats/start" || route === "/chats/probe") return { sessionId: "c", chainId: "c", agent: body.agent, cli: body.cli, cwd: body.cwd, accountId: "acc", accountName: "A", remoteCommand: "fake", additionalDirectories: [], ...record };
    if (route === "/chats/items") return history.map((item, seq) => ({ seq, item }));
    if (route === "/chats/save") for (const entry of body.entries as ChatEntry[]) history[entry.seq] = structuredClone(entry.item);
    if (route === "/chats/session") {
      if (body.nativeId) record.nativeId = body.nativeId;
      if (body.seenSeq !== undefined) record.seenSeq = body.seenSeq;
    }
    return route === "/sessions/limited" ? false : {};
  }) as unknown as typeof request;
  const events: ChatEvent[] = [];
  const logFile = path.join(dir, "acp.log");
  const chats = new Chats({
    api,
    emit: (event) => events.push(structuredClone(event)),
    spawn: () => spawn(process.execPath, [FAKE, `--kind=${kind}`, `--file=${file}`, ...flags], { stdio: ["pipe", "pipe", "pipe"], detached: true }),
    logFile,
    attachments: new ChatFiles(() => dir),
    options: new ChatOptions(),
    planFile: async (name) => fs.readFileSync(name, "utf8"),
  });
  instances.push(chats);
  const target = { agent: kind === "grok" ? ("cursor" as const) : kind, ...(kind === "grok" ? { cli: "grok" as const } : {}), cwd: dir };
  const lives = (after: number) => events.slice(after).flatMap((event) => (event.type === "live" && event.live ? [event.live] : []));
  const ready = (after: number) => until<ChatLive>(() => lives(after).find((live) => live.status === "ready"));
  const asked = (after: number) => until(() => lives(after).flatMap((live) => live.permissions)[0]);
  const send = (text: string, extra: Partial<ChatSend> = { chainId: "c" }) => chats.send({ ...target, text, ...extra });
  const turn = async (text: string, extra?: Partial<ChatSend>) => {
    const after = events.length;
    await send(text, extra);
    return ready(after);
  };
  const items = async () => (await chats.open("c")).entries.map((entry) => entry.item);
  const tools = async () => (await items()).flatMap((item) => (item.type === "tool" ? [item] : []));
  const last = async () => {
    const item = (await items()).findLast((entry) => entry.type === "assistant");
    return item?.type === "assistant" ? item.text : "";
  };
  const execute = async () => {
    const open = openPlan((await chats.open("c")).entries)!;
    return turn("", { chainId: "c", execute: { seq: open.seq, at: open.at } });
  };
  return { chats, events, target, flags, logFile, ready, asked, send, turn, items, tools, last, execute };
}

describe("对话里的 Plan 模式", () => {
  it("Claude：新对话默认全部放行，预选 Plan 时退出后也是", async () => {
    const t = setup("claude");
    expect(modeSwitch(await t.chats.setup(t.target))?.agent).toBe("bypassPermissions");
    expect((await t.chats.preset(t.target, "mode", "plan")).resume).toBe("bypassPermissions");
    expect(modeSwitch(await t.turn("hi", {}))).toMatchObject({ current: "plan", agent: "bypassPermissions" });
    const direct = setup("claude");
    expect(modeSwitch(await direct.turn("hi", {}))?.agent).toBe("bypassPermissions");
  });

  it("Claude：记住原来的权限，在卡片上确认", async () => {
    const t = setup("claude");
    await t.chats.setup(t.target);
    await t.chats.preset(t.target, "mode", "acceptEdits");
    expect((await t.chats.preset(t.target, "mode", "plan")).resume).toBe("acceptEdits");
    const after = t.events.length;
    await t.send("plan", {});
    const request = await t.asked(after);
    expect(request.plan?.seq).toBe(1);
    expect(request.plan?.choices[0]?.optionId).toBe("exit-plan-accept-edits");
    expect((await t.items())[0]).toMatchObject({ planning: true });
    t.chats.permission("c", request.id, "exit-plan-accept-edits");
    const live = await t.ready(after);
    expect(modeSwitch(live)).toMatchObject({ current: "agent", agent: "acceptEdits" });
    expect((await t.tools())[0]!.proposal).toEqual({ text: "# 方案\n\n第一步", decision: "approved" });
  });

  it("Claude：等确认时发消息就是修改意见，之后仍可执行", async () => {
    const t = setup("claude");
    await t.turn("hi", {});
    await t.chats.setOption("c", "mode", "plan");
    await t.chats.setOption("c", RESUME, "auto");
    const after = t.events.length;
    await t.send("plan");
    await t.asked(after);
    await t.send("改一下");
    await until(() => t.events.slice(after).find((event) => event.type === "items" && event.entries.some(({ item }) => item.type === "assistant" && item.text === "plan:改一下")));
    await until(() => {
      const lastEvent = t.events.findLast((event) => event.type === "live");
      return lastEvent?.type === "live" && lastEvent.live?.status === "ready" ? true : undefined;
    });
    expect((await t.items()).some((item) => item.type === "notice")).toBe(false);
    expect((await t.tools())[0]!.proposal).toEqual({ text: "# 方案\n\n第一步", decision: "declined" });
    // 进程释放后也记得。
    await t.chats.release("c");
    expect(await t.chats.setup({ ...t.target, chainId: "c" })).toMatchObject({ resume: "auto" });
    await t.execute();
    expect(await t.last()).toBe("auto:按上面的计划「方案」开始执行。");
    expect((await t.tools())[0]!.proposal?.decision).toBe("approved");
    await expect(t.send("", { chainId: "c", execute: { seq: 3, at: 0 } })).rejects.toThrow("过时");
  });

  it("Codex：流式计划和确认请求合成一张卡片", async () => {
    const t = setup("codex");
    await t.chats.setup(t.target);
    await t.chats.preset(t.target, "collaboration_mode", "plan");
    const after = t.events.length;
    await t.send("plan", {});
    const request = await t.asked(after);
    expect(request.plan?.choices.map((item) => item.label)).toEqual(["执行计划", "继续修改"]);
    t.chats.permission("c", request.id, "implement_plan");
    expect(modeSwitch(await t.ready(after))?.current).toBe("agent");
    const tools = await t.tools();
    expect(tools).toHaveLength(1);
    expect(tools[0]!.proposal).toEqual({ text: "# 方案\n\n第一步", decision: "approved" });
  });

  it("Grok：计划留到回合之后，修改后给出新版，再原生执行", async () => {
    const t = setup("grok");
    await t.chats.setup(t.target);
    await t.chats.preset(t.target, "__mode", "plan");
    await t.turn("plan", {});
    const [first] = await t.tools();
    expect(first!.title).toBe("CreatePlan");
    expect(first!.proposal).toMatchObject({ title: "登录改造", overview: "分两步: 稳妥", todos: [{ id: "a", content: "改接口" }] });
    await t.turn("revise");
    expect(await t.last()).toBe("改好 once");
    expect((await t.tools())[1]!.proposal?.text).toContain("第二步");
    await t.chats.release("c");
    const live = await t.execute();
    expect(modeSwitch(live)?.current).toBe("agent");
    expect(await t.last()).toMatch(/^原生执行 file:.*第二步$/s);
    expect((await t.items()).findLast((item) => item.type === "user")).toMatchObject({ executed: true });
    expect((await t.items()).findLast((item) => item.type === "user")).not.toHaveProperty("planning");
  });

  it("工具自己进入 Plan 时也算规划，切不过去就不执行", async () => {
    const t = setup("cursor");
    const live = await t.turn("enter", {});
    expect(modeSwitch(live)?.current).toBe("plan");
    expect((await t.items())[0]).toMatchObject({ planning: true });
    await t.turn("plan");
    expect(await t.last()).toBe("accepted");
    await t.chats.release("c");
    t.flags.push("--no-mode");
    await t.execute();
    expect((await t.items()).at(-1)).toMatchObject({ type: "notice", tone: "error" });
    expect((await t.tools())[0]!.proposal?.decision).toBeUndefined();
  });

  it("回答提问并记进历史", async () => {
    const t = setup("claude");
    let after = t.events.length;
    await t.send("ask", {});
    let request = await t.asked(after);
    expect(request.form?.questions[0]).toMatchObject({ text: "用哪个？", tag: "库" });
    t.chats.answer("c", request.id, { question_0: "乙" });
    await t.ready(after);
    expect(JSON.parse(await t.last())).toEqual({ action: "accept", content: { question_0: "乙" } });
    expect((await t.tools())[0]!.answers).toEqual([{ question: "用哪个？", answer: "乙" }]);
    after = t.events.length;
    await t.send("ask");
    request = await t.asked(after);
    t.chats.answer("c", request.id, null);
    await t.ready(after);
    expect(JSON.parse(await t.last())).toEqual({ action: "decline" });
  });

  it("Grok 和 Cursor 的提问", async () => {
    const g = setup("grok");
    let after = g.events.length;
    await g.send("ask", {});
    g.chats.answer("c", (await g.asked(after)).id, { q0_custom: "丙", q1: ["A"], q1_custom: "C" });
    await g.ready(after);
    expect(JSON.parse(await g.last())).toEqual({ outcome: "accepted", answers: { "用哪个？": ["丙"], "要哪些？": ["A", "C"] } });
    const c = setup("cursor");
    after = c.events.length;
    await c.send("ask", {});
    c.chats.answer("c", (await c.asked(after)).id, { q: "a" });
    await c.ready(after);
    expect(JSON.parse(await c.last())).toEqual({ outcome: { outcome: "answered", answers: [{ questionId: "q", selectedOptionIds: ["a"] }] } });
  });

  it("保密的回答不进历史和日志", async () => {
    const t = setup("codex");
    const after = t.events.length;
    await t.send("ask", {});
    t.chats.answer("c", (await t.asked(after)).id, { token: "s3cret" });
    await t.ready(after);
    expect(await t.last()).toBe("accept");
    expect(JSON.stringify(await t.items())).not.toContain("s3cret");
    const log = await until(() => {
      const text = fs.existsSync(t.logFile) ? fs.readFileSync(t.logFile, "utf8") : "";
      return text.includes("保密") ? text : undefined;
    });
    expect(log).not.toContain("s3cret");
  });

  it("检查执行请求", () => {
    expect(parseChatSend({ agent: "claude", execute: { seq: 1, at: 2 } }).execute).toEqual({ seq: 1, at: 2 });
    expect(() => parseChatSend({ agent: "claude", execute: { seq: "1" } })).toThrow();
  });
});
