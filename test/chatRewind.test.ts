import { describe, expect, it } from "vitest";
import { FILES_MARK, grokHistory, HANDOFF_END, HANDOFF_MARK, planRewind, ReplayLog, rewindSupport, type NativeHistory, type NativeTurn } from "../src/core/chatRewind";
import type { ChatBody, ChatItem } from "../src/core/chats";

const item = (body: ChatBody, agent: ChatItem["agent"] = "claude") => ({ agent, at: 1, ...body }) as ChatItem;
const turn = (text: string, agent: ChatItem["agent"] = "claude") => [item({ type: "user", text }, agent), item({ type: "assistant", text: "好" }, agent)];
const failed = (text: string) => [item({ type: "user", text }), item({ type: "notice", tone: "error", text: "断了" })];
const history = (...texts: string[]): NativeHistory => ({
  earlier: false,
  turns: texts.map((text, index): NativeTurn => ({ text, images: 0, replies: [], ...(index ? { cursor: `c${index}` } : {}) })),
});
const handoff = `${HANDOFF_MARK} 说明\n<记录>\n## 用户\n旧话\n</记录>\n${HANDOFF_END}`;

describe("回退位置", () => {
  it("只有 Cursor CLI 不支持", () => {
    expect(rewindSupport({ agent: "claude" })).toBe("fork");
    expect(rewindSupport({ agent: "codex" })).toBe("fork");
    expect(rewindSupport({ agent: "cursor", cli: "grok" })).toBe("rewind");
    expect(rewindSupport({ agent: "cursor", cli: "cursor" })).toBeUndefined();
    expect(rewindSupport({ agent: "cursor" })).toBeUndefined();
  });

  it("从重放里收集每一轮和它之前的分叉位置", () => {
    const log = new ReplayLog("s");
    const user = (messageId: string, text: string, extra = {}) => log.add("s", { sessionUpdate: "user_message_chunk", messageId, content: { type: "text", text }, ...extra });
    user("a", "一");
    log.add("s", { sessionUpdate: "agent_message_chunk", messageId: "r1", content: { type: "text", text: "好" } });
    user("x", "[Request interrupted by user]");
    user("y", "子代理的任务", { _meta: { claudeCode: { parentToolUseId: "t" } } });
    log.add("child", { sessionUpdate: "user_message_chunk", messageId: "z", content: { type: "text", text: "别处" } });
    user("b", "二");
    user("b", `${FILES_MARK}\n- /f`);
    log.add("s", { sessionUpdate: "cursor_update", cursorId: "before:b", capabilities: { fork: {} }, anchor: { type: "user_message", messageId: "b", position: "before" } });
    log.add("s", { sessionUpdate: "cursor_update", cursorId: "after:b", capabilities: { fork: {} }, anchor: { type: "user_message", messageId: "b", position: "after" } });
    expect(log.history()).toEqual({
      earlier: false,
      turns: [
        { id: "a", text: "一", images: 0, replies: ["r1"] },
        { id: "b", text: `二\n${FILES_MARK}\n- /f`, images: 0, replies: [], cursor: "before:b" },
      ],
    });
  });

  it("Grok 以回退点为准，没有重放全文时用摘要", () => {
    const merged = grokHistory([{ prompt_index: 0, prompt_preview: "一", messageId: "a" }, { prompt_index: 1, prompt_preview: "第二", messageId: "b" }], {
      earlier: false,
      turns: [{ id: "a", text: "一", images: 0, replies: [], promptIndex: 0 }],
    });
    expect(planRewind([...turn("一"), ...turn("第二\n行")], 2, merged).cut?.promptIndex).toBe(1);
  });

  it("内容相同的消息按先后对应", () => {
    const items = [...turn("继续"), ...turn("继续"), ...turn("继续")];
    expect(planRewind(items, 2, history("继续", "继续", "继续"))).toMatchObject({ cut: { cursor: "c1" }, empty: false, from: 2 });
    expect(planRewind(items, 0, history("继续", "继续", "继续"))).toMatchObject({ empty: true, from: 0 });
  });

  it("没送到工具的消息不会顶替前后相同的消息", () => {
    const items = [...turn("一"), ...turn("继续"), ...failed("继续")];
    expect(planRewind(items, 2, history("一", "继续")).cut?.cursor).toBe("c1");
    expect(planRewind(items, 4, history("一", "继续"))).toEqual({ empty: false, from: 4 });
    expect(planRewind([...turn("一"), ...failed("二"), ...turn("三")], 2, history("一", "三")).cut?.cursor).toBe("c1");
  });

  it("对不上或早于当前原生会话时报错", () => {
    expect(() => planRewind([...turn("一"), ...turn("二")], 2, history("一", "别的"))).toThrow(/找不到/);
    expect(() => planRewind([...turn("一"), ...turn("二")], 0, history(`${handoff}\n二`))).toThrow(/早于/);
  });

  it("原消息带的交接内容要重新交接", () => {
    const items = [...turn("一"), ...turn("旧话", "codex"), ...turn("三")];
    expect(planRewind(items, 4, history("一", `${handoff} 三`))).toMatchObject({ cut: { cursor: "c1" }, from: 2 });
    const taken = [...turn("旧话", "codex"), item({ type: "notice", tone: "info", takeover: true, text: "接手" }), item({ type: "assistant", text: "好" }), ...turn("三")];
    expect(planRewind(taken, 4, history(`${HANDOFF_MARK} 现在由你接手`, "三"))).toMatchObject({ cut: { cursor: "c1" }, from: 4 });
  });
});
