// 对话页的历史：ACP 更新合并成消息条目、存进数据库，以及换工具时的交接文本。
// 界面只从这里引用类型。
import type { ContentBlock, SessionUpdate, ToolCallContent, ToolCallStatus, ToolKind } from "@agentclientprotocol/sdk";
import { database, transaction } from "./db";
import type { Agent } from "./gateway/policy";
import { paths } from "./paths";
import type { SessionCli } from "./sessions";

export interface ChatOrigin {
  agent: Agent;
  cli?: SessionCli;
}

export interface ChatImage {
  mimeType: string;
  /** base64。 */
  data: string;
}

export type ChatToolContent = { type: "text"; text: string } | { type: "diff"; path: string; oldText: string; newText: string };

export interface ChatPlanEntry {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export type ChatBody =
  | { type: "user"; text: string; images?: ChatImage[]; files?: ChatFile[] }
  | { type: "assistant" | "thought"; text: string; messageId?: string }
  | {
      type: "tool";
      toolCallId: string;
      title: string;
      kind: ToolKind;
      status: ToolCallStatus;
      content: ChatToolContent[];
      locations: string[];
      input?: string;
      output?: string;
    }
  | { type: "plan"; entries: ChatPlanEntry[] }
  /** takeover：换工具后自动接手的那一轮。 */
  | { type: "notice"; tone: "info" | "error"; text: string; takeover?: boolean };

export interface ChatFile {
  id: string;
  name: string;
  /** Mac 上的原文件，界面点链接时定位到它。 */
  path: string;
  /** agent 在虚拟机里读取的路径。 */
  agentPath: string;
  size: number;
  folder?: boolean;
}

export type ChatItem = ChatOrigin & { at: number } & ChatBody;

export interface ChatEntry {
  seq: number;
  item: ChatItem;
}

/** 单段文本的上限，避免超大输出拖垮数据库和界面。 */
const TEXT_LIMIT = 100_000;
const INPUT_LIMIT = 2_000;
const OUTPUT_LIMIT = 20_000;

const clip = (text: string, limit = TEXT_LIMIT) => (text.length > limit ? `${text.slice(0, limit)}\n…（内容过长，已截断）` : text);

function blockText(block: ContentBlock): string {
  if (block.type === "text") return block.text;
  if (block.type === "image") return "[图片]";
  if (block.type === "audio") return "[音频]";
  if (block.type === "resource_link") return block.uri;
  return "text" in block.resource ? block.resource.text : block.resource.uri;
}

function toolContent(content: ToolCallContent[]): ChatToolContent[] {
  return content.flatMap((item): ChatToolContent[] => {
    if (item.type === "content") return [{ type: "text", text: clip(blockText(item.content)) }];
    if (item.type === "diff") return [{ type: "diff", path: item.path, oldText: clip(item.oldText ?? ""), newText: clip(item.newText) }];
    return [];
  });
}

function describe(value: unknown, limit: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const record = value as { command?: unknown };
  if (typeof record.command === "string") return clip(record.command, limit);
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text === "{}" ? undefined : clip(text, limit);
}

const same = (item: ChatItem, origin: ChatOrigin) => item.agent === origin.agent && item.cli === origin.cli;

function appendText(items: ChatItem[], type: "assistant" | "thought", text: string, messageId: string | undefined, origin: ChatOrigin, now: number): number {
  const index = items.length - 1;
  const last = items[index];
  if (last && last.type === type && same(last, origin) && last.messageId === messageId) {
    items[index] = { ...last, text: clip(last.text + text) };
    return index;
  }
  if (!text.trim()) return -1;
  return items.push({ ...origin, at: now, type, text: clip(text), ...(messageId ? { messageId } : {}) }) - 1;
}

/**
 * 把一条 session/update 合并进条目列表（原地改写），返回改动的下标；与对话内容无关的更新返回 -1。
 * 续接时 agent 重放的历史不要交给这里，否则会重复。
 */
export function mergeUpdate(items: ChatItem[], update: SessionUpdate, origin: ChatOrigin, now = Date.now()): number {
  if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
    const type = update.sessionUpdate === "agent_message_chunk" ? "assistant" : "thought";
    return appendText(items, type, blockText(update.content), update.messageId ?? undefined, origin, now);
  }
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    let index = -1;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!;
      if (item.type === "tool" && item.toolCallId === update.toolCallId && same(item, origin)) {
        index = i;
        break;
      }
    }
    const found = index >= 0 ? items[index] : undefined;
    const previous =
      found?.type === "tool"
        ? found
        : ({ ...origin, at: now, type: "tool", toolCallId: update.toolCallId, title: "工具调用", kind: "other", status: "pending", content: [], locations: [] } as const);
    const next: ChatItem = {
      ...previous,
      ...(update.title ? { title: update.title } : {}),
      ...(update.kind ? { kind: update.kind } : {}),
      ...(update.status ? { status: update.status } : {}),
      content: update.content ? toolContent(update.content) : [...previous.content],
      locations: update.locations ? update.locations.map((item) => item.path) : [...previous.locations],
    };
    if (next.type !== "tool") return -1;
    const input = describe(update.rawInput, INPUT_LIMIT);
    if (input) next.input = input;
    const output = describe(update.rawOutput, OUTPUT_LIMIT);
    if (output) next.output = output;
    if (index < 0) return items.push(next) - 1;
    items[index] = next;
    return index;
  }
  if (update.sessionUpdate === "plan") {
    const entries = update.entries.map((entry) => ({ content: entry.content, status: entry.status }));
    // 同一轮里只保留一份清单，后续更新原地替换。
    for (let i = items.length - 1; i >= 0 && items[i]!.type !== "user"; i--) {
      const item = items[i]!;
      if (item.type === "plan" && same(item, origin)) {
        items[i] = { ...item, entries };
        return i;
      }
    }
    return items.push({ ...origin, at: now, type: "plan", entries }) - 1;
  }
  return -1;
}

export function chatTitle(text: string): string {
  return (text.trim().split("\n")[0] ?? "").slice(0, 60);
}

const AGENT_NAME: Record<Agent, string> = { claude: "Claude Code", cursor: "Cursor", codex: "Codex" };
export const speaker = (origin: ChatOrigin) => (origin.cli === "grok" ? "Grok" : AGENT_NAME[origin.agent]);

/** 对话记录发给哪家服务。 */
const PROVIDER: Record<Agent, string> = { claude: "Anthropic", cursor: "Cursor", codex: "OpenAI" };
export const provider = (origin: ChatOrigin) => (origin.cli === "grok" ? "xAI" : PROVIDER[origin.agent]);

const HANDOFF_LIMIT = 200_000;

/** 把一段历史整理成给接手方读的纯文本。思考过程和界面提示不带走。 */
export function handoffText(items: ChatItem[]): string {
  const parts = items.flatMap((item): string[] => {
    if (item.type === "user") {
      const extra = [
        item.images?.length ? `（附 ${item.images.length} 张图片）` : "",
        item.files?.length ? `（附文件：${item.files.map((file) => file.agentPath).join("、")}）` : "",
      ];
      return [["## 用户", item.text, ...extra].filter(Boolean).join("\n")];
    }
    if (item.type === "assistant") return [`## ${speaker(item)}\n${item.text}`];
    if (item.type === "plan") return [`## ${speaker(item)} 的计划\n${item.entries.map((entry) => `- [${entry.status}] ${entry.content}`).join("\n")}`];
    if (item.type !== "tool") return [];
    const files = item.content.flatMap((part) => (part.type === "diff" ? [part.path] : []));
    const detail = [item.input && clip(item.input, 300), files.length && `改动文件：${files.join("、")}`].filter(Boolean).join("\n");
    return [`## ${speaker(item)} 调用工具：${item.title}（${item.status}）${detail ? `\n${detail}` : ""}`];
  });
  const text = parts.join("\n\n");
  return text.length > HANDOFF_LIMIT ? `…（更早的记录已省略）\n${text.slice(-HANDOFF_LIMIT)}` : text;
}

export function loadChatItems(chainId: string, file = paths.database): ChatEntry[] {
  const rows = database(file).prepare("SELECT seq, data FROM chat_items WHERE chain_id = ? ORDER BY seq").all(chainId) as { seq: number; data: string }[];
  return rows.map((row) => ({ seq: Number(row.seq), item: JSON.parse(row.data) as ChatItem }));
}

export function saveChatItems(chainId: string, entries: ChatEntry[], file = paths.database): void {
  if (!entries.length) return;
  transaction((db) => {
    const statement = db.prepare("INSERT OR REPLACE INTO chat_items (chain_id, seq, data) VALUES (?, ?, ?)");
    for (const entry of entries) statement.run(chainId, entry.seq, JSON.stringify(entry.item));
  }, file);
}

export function deleteChatItems(chainId: string, file = paths.database): void {
  database(file).prepare("DELETE FROM chat_items WHERE chain_id = ?").run(chainId);
}
