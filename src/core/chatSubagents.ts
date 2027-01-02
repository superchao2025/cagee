// 把各家上报子代理的方式归一成“发起调用 + 子步骤”。Claude 走 _meta，在 mergeUpdate 里处理；
// 这里处理用独立子会话的三家：Codex 的 subagent_update，Cursor 和 Grok 的自定义通知。
import { PROMPT_LIMIT, type ChatItem, type ChatOrigin } from "./chats";

export interface SubagentEvent {
  /** 子代理的会话 ID。 */
  sessionId: string;
  /** 发起它的调用；只有 Cursor 会带上。 */
  toolCallId?: string;
  title?: string;
  description?: string;
  kind?: string;
  status?: "in_progress" | "completed" | "failed";
  cancelled?: boolean;
  report?: string;
  /** 交给子代理的任务。 */
  prompt?: string;
}

interface RawUpdate {
  sessionUpdate?: unknown;
  // Codex
  sessionId?: unknown;
  title?: unknown;
  state?: unknown;
  // Cursor
  subagentSessionId?: unknown;
  name?: unknown;
  task?: unknown;
  _meta?: { cursor?: { toolCallId?: unknown } } | null;
  // Grok
  child_session_id?: unknown;
  subagent_type?: unknown;
  status?: unknown;
  output?: unknown;
  error?: unknown;
  prompt?: unknown;
  // Codex 和 Grok 都用
  description?: unknown;
}

type State = Pick<SubagentEvent, "status" | "cancelled">;

const string = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);

/** Cursor 和 Grok 用字符串说明结果。 */
function outcome(value: unknown): State {
  if (value === "completed") return { status: "completed" };
  if (value === "cancelled") return { status: "failed", cancelled: true };
  return value === "failed" || value === "disconnected" ? { status: "failed" } : {};
}

/** Codex 用会话状态：idle 才算结束。 */
function sessionState(value: unknown): State {
  const state = (value ?? {}) as { state?: unknown; stopReason?: unknown };
  if (state.state === "running" || state.state === "requires_action") return { status: "in_progress" };
  if (state.state !== "idle") return {};
  if (state.stopReason === "cancelled") return { status: "failed", cancelled: true };
  return { status: state.stopReason === "error" || state.stopReason === "refusal" ? "failed" : "completed" };
}

/** 认不出来或与子代理无关的更新返回 undefined。 */
export function subagentEvent(raw: object): SubagentEvent | undefined {
  const update = raw as RawUpdate;
  const sessionId = string(update.sessionId) ?? string(update.subagentSessionId) ?? string(update.child_session_id);
  if (!sessionId) return undefined;
  const description = string(update.description);
  if (update.sessionUpdate === "subagent_update") {
    return { sessionId, title: string(update.title), description, ...sessionState(update.state) };
  }
  if (update.sessionUpdate === "subagent_spawned") {
    return {
      sessionId,
      toolCallId: string(update._meta?.cursor?.toolCallId),
      description: description ?? string(update.name) ?? string(update.task),
      kind: string(update.subagent_type),
      prompt: string(update.prompt) ?? string(update.task),
      status: "in_progress",
    };
  }
  if (update.sessionUpdate === "subagent_state_update") return { sessionId, ...outcome(update.state) };
  if (update.sessionUpdate === "subagent_finished") {
    return { sessionId, ...outcome(update.status), report: string(update.output) ?? string(update.error) };
  }
  return undefined;
}

type ChatTool = Extract<ChatItem, { type: "tool" }>;

const find = (items: ChatItem[], origin: ChatOrigin, match: (item: ChatTool) => boolean) =>
  items.findIndex((item) => item.type === "tool" && item.agent === origin.agent && item.cli === origin.cli && match(item));

/** 把子代理事件记到发起它的调用上，没有对应调用时补一条；返回改动的下标。parent 是派出它的子代理。 */
export function mergeSubagent(items: ChatItem[], event: SubagentEvent, origin: ChatOrigin, now = Date.now(), parent?: string): number {
  let index = find(items, origin, (item) => item.subagent?.sessionId === event.sessionId);
  if (index < 0 && event.toolCallId) index = find(items, origin, (item) => item.toolCallId === event.toolCallId);
  const previous: ChatTool =
    index >= 0
      ? (items[index] as ChatItem & ChatTool)
      : {
          ...origin,
          at: now,
          type: "tool",
          toolCallId: event.toolCallId ?? `subagent:${event.sessionId}`,
          title: event.title ?? event.description ?? "子代理",
          kind: "other",
          status: "in_progress",
          content: [],
          locations: [],
        };
  const next = {
    ...previous,
    ...(event.status ? { status: event.status } : {}),
    ...(parent && parent !== previous.toolCallId ? { parent } : {}),
    subagent: {
      ...previous.subagent,
      sessionId: event.sessionId,
      ...(event.kind ? { kind: event.kind } : {}),
      // 重新跑起来的子代理不再算中断。
      ...(event.status ? { cancelled: event.cancelled } : {}),
      ...(event.report ? { report: event.report } : {}),
    },
  } as ChatItem & ChatTool;
  if (event.prompt && !next.input) next.input = event.prompt.slice(0, PROMPT_LIMIT);
  // 补出来的条目用事件里的名字；原有调用保留自己的标题。
  if (previous.toolCallId.startsWith("subagent:") && event.title) next.title = event.title;
  if (event.description && !next.description) next.description = event.description;
  if (index < 0) return items.push(next) - 1;
  items[index] = next;
  return index;
}

/** Codex 用 session_message 报交给子代理的任务；记在收到它的子代理上，返回改动的下标。 */
export function mergeSessionMessage(items: ChatItem[], raw: object, origin: ChatOrigin): number {
  const message = raw as { recipientSessionId?: unknown; content?: unknown };
  const recipient = string(message.recipientSessionId);
  if (!recipient || !Array.isArray(message.content)) return -1;
  const text = message.content.flatMap((block: { type?: unknown; text?: unknown } | null) => (block?.type === "text" ? (string(block.text) ?? []) : [])).join("\n");
  if (!text.trim()) return -1;
  const index = find(items, origin, (item) => item.subagent?.sessionId === recipient);
  const item = items[index] as ChatTool | undefined;
  if (!item || item.input) return -1;
  items[index] = { ...item, input: text.slice(0, PROMPT_LIMIT) };
  return index;
}

/** 历史里已经记下的子会话，续接时按它归属子步骤。 */
export function childSessions(items: ChatItem[]): Map<string, string> {
  return new Map(items.flatMap((item) => (item.type === "tool" && item.subagent?.sessionId ? [[item.subagent.sessionId, item.toolCallId] as const] : [])));
}

/** 命令转入后台；返回改动的下标，没有这条调用时返回 -1。 */
export function markBackground(items: ChatItem[], toolCallId: string, origin: ChatOrigin): number {
  const index = find(items, origin, (item) => item.toolCallId === toolCallId);
  if (index >= 0) items[index] = { ...(items[index] as ChatItem & ChatTool), background: true };
  return index;
}
