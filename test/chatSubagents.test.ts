import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";
import { childSessions, markBackground, mergeSubagent, subagentEvent } from "../src/core/chatSubagents";
import { handoffText, mergeUpdate, type ChatItem } from "../src/core/chats";

const origin = { agent: "codex" } as const;

describe("子代理报文归一", () => {
  it("各家的结束状态换成同一套", () => {
    const codex = (state: object) => subagentEvent({ sessionUpdate: "subagent_update", sessionId: "c", state });
    expect(codex({ state: "requires_action" })).toMatchObject({ status: "in_progress" });
    expect(codex({ state: "idle", stopReason: "end_turn" })).toMatchObject({ status: "completed" });
    expect(codex({ state: "idle", stopReason: "error" })).toMatchObject({ status: "failed" });
    expect(codex({ state: "idle", stopReason: "cancelled" })).toMatchObject({ status: "failed", cancelled: true });
    expect(codex({ state: "unknown" })?.status).toBeUndefined();
    expect(subagentEvent({ sessionUpdate: "subagent_state_update", subagentSessionId: "c", state: "disconnected" })).toMatchObject({ status: "failed" });
    expect(subagentEvent({ sessionUpdate: "subagent_finished", child_session_id: "c", status: "failed", error: "超时" })).toMatchObject({
      status: "failed",
      report: "超时",
    });
    expect(subagentEvent({ sessionUpdate: "subagent_progress", child_session_id: "c" })).toBeUndefined();
  });

  it("同一子会话只占一条，续接时能找回归属", () => {
    const items: ChatItem[] = [];
    mergeSubagent(items, { sessionId: "c", description: "排查登录", status: "in_progress" }, origin, 1);
    mergeSubagent(items, { sessionId: "c", title: "Ada", status: "completed", report: "查完了" }, origin, 2);
    expect(items).toMatchObject([{ toolCallId: "subagent:c", title: "Ada", status: "completed", description: "排查登录", subagent: { report: "查完了" } }]);
    expect(childSessions(items)).toEqual(new Map([["c", "subagent:c"]]));
    expect(handoffText(items)).toBe("## Codex 的子代理：排查登录（completed）\n查完了");
  });

  it("转后台的命令做标记，找不到的忽略", () => {
    const items: ChatItem[] = [];
    mergeUpdate(items, { sessionUpdate: "tool_call", toolCallId: "t", title: "npm run dev", kind: "execute" }, origin, 1);
    expect(markBackground(items, "t", origin)).toBe(0);
    expect(items[0]).toMatchObject({ background: true });
    expect(markBackground(items, "x", origin)).toBe(-1);
  });

  it("命令输出按增量拼接，退出码单独记下", () => {
    const items: ChatItem[] = [];
    const update = (meta: object) => ({ sessionUpdate: "tool_call_update", toolCallId: "t", _meta: meta }) as SessionUpdate;
    mergeUpdate(items, { sessionUpdate: "tool_call", toolCallId: "t", title: "ls", kind: "execute" }, origin, 1);
    mergeUpdate(items, update({ terminal_output_delta: { data: "a\n", terminal_id: "t" } }), origin, 1);
    mergeUpdate(items, update({ terminal_output_delta: { data: "b\n", terminal_id: "t" } }), origin, 1);
    mergeUpdate(items, update({ terminal_exit: { exit_code: 2, terminal_id: "t" } }), origin, 1);
    expect(items[0]).toMatchObject({ output: "a\nb\n", exitCode: 2 });
  });
});
