// 把终端会话转成对话页的会话：用 catchup 导出虚拟机里的记录，整理成对话条目。
import type { ToolKind } from "@agentclientprotocol/sdk";
import { toolChanges } from "./chatChanges";
import { chatTitle, PROMPT_LIMIT, speaker, type ChatBody, type ChatItem, type ChatOrigin, type ChatPlanEntry, type ChatToolContent } from "./chats";
import { workflowInput } from "./chatTasks";
import type { SessionRecord } from "./sessions";

type ChatTool = Extract<ChatBody, { type: "tool" }>;

export interface TranscriptEntry {
  kind?: string;
  role?: string;
  time?: string;
  tool?: string;
  input?: unknown;
  text?: string;
  reason?: string;
}

export interface Transcript {
  session_id?: string;
  updated_at?: string;
  metadata?: { title?: string; native_title?: string };
  entries?: TranscriptEntry[];
  missing?: boolean;
}

export interface ConvertedSession {
  id: string;
  chainId: string;
  cwd: string;
}

export interface ConvertResult {
  converted: ConvertedSession[];
  failed: { id: string; title: string; error: string }[];
}

const TEXT_LIMIT = 100_000;
const INPUT_LIMIT = 2_000;
const OUTPUT_LIMIT = 20_000;
const DIFF_LIMIT = 20_000;
/** 一个会话最多带过来的条目数，更早的省略。 */
const ITEM_LIMIT = 3_000;

const clip = (text: string, limit = TEXT_LIMIT) => (text.length > limit ? `${text.slice(0, limit)}\n…（内容过长，已截断）` : text);

/** 快捷任务和 MCP 安装的会话依赖终端里的参数和权限，保持原样。 */
export const convertible = (record: SessionRecord): boolean => record.ui !== "chat" && !record.action && !record.mcpInstall;

/**
 * 在虚拟机里用 node 执行的导出脚本。直接随命令传进去，虚拟机里的组件还是旧版时也能用。
 * 过长的内容先截短，避免把几十兆的记录传回本机。
 */
export function exportScript(lib: string, kind: string, id: string, accountId: string): string {
  return `
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const [lib, kind, id, account] = ${JSON.stringify([lib, kind, id, accountId])};
const root = path.join(os.homedir(), ".cage");
const shared = path.join(root, "shared");
const env = {
  HOME: os.homedir(),
  PATH: "/usr/bin:/bin",
  CLAUDE_CONFIG_DIR: path.join(shared, "claude"),
  CURSOR_CONFIG_DIR: path.join(shared, "cursor"),
  CODEX_HOME: path.join(shared, "codex"),
  CATCHUP_NO_UPDATE_CHECK: "1",
};
let temp;
const read = (name) => spawnSync(lib + "/catchup", [name, "--id", id, "--json", "--show", "tools"], { env, encoding: "utf8", timeout: 60000, maxBuffer: 256 * 1024 * 1024 });
let result;
if (kind === "grok" || kind === "cursor") {
  const own = account ? path.join(root, "accounts", "cursor", account, "grok") : "";
  if (own && fs.existsSync(path.join(own, "agent-host"))) env.GROK_HOME = own;
  else {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "cage-grok-"));
    fs.symlinkSync(path.join(shared, "cursor", "grok-host"), path.join(temp, "agent-host"));
    fs.symlinkSync(path.join(shared, "cursor", "grok-sessions"), path.join(temp, "sessions"));
    env.GROK_HOME = temp;
  }
  result = read("grok");
  if (temp) fs.rmSync(temp, { recursive: true, force: true });
  delete env.GROK_HOME;
  // 还没用 Grok 续接过的旧会话在原来 Cursor CLI 的目录里。
  if (result.status !== 0) {
    const legacy = read("cursor");
    if (legacy.status === 0 || kind === "cursor") result = legacy;
  }
} else result = read(kind);
if (result.status !== 0) {
  const error = String(result.stderr || result.error || "catchup 退出码 " + result.status).trim();
  if (/no session with id/i.test(error)) {
    process.stdout.write(JSON.stringify({ missing: true, entries: [] }));
    process.exit(0);
  }
  process.stderr.write(error);
  process.exit(1);
}
const cut = (value, limit) => {
  if (typeof value === "string") return value.length > limit ? value.slice(0, limit) + "\\n…（内容过长，已截断）" : value;
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => cut(item, limit));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cut(item, limit)]));
  return value;
};
const data = JSON.parse(result.stdout);
const entries = (data.entries || []).slice(-${ITEM_LIMIT * 2}).map((entry) => ({
  kind: entry.kind,
  role: entry.role,
  time: entry.time,
  tool: entry.tool,
  reason: entry.reason,
  input: cut(entry.input, ${DIFF_LIMIT}),
  text: entry.kind === "compact" ? "" : cut(entry.text || "", entry.kind === "message" ? ${TEXT_LIMIT} : ${OUTPUT_LIMIT}),
}));
process.stdout.write(JSON.stringify({ session_id: data.session_id, updated_at: data.updated_at, metadata: data.metadata, entries }));
`;
}

type Input = Record<string, unknown>;

const objectOf = (value: unknown): Input => (value && typeof value === "object" && !Array.isArray(value) ? (value as Input) : {});
const str = (...values: unknown[]): string => values.find((value): value is string => typeof value === "string" && !!value.trim()) ?? "";

const KINDS: [RegExp, ToolKind][] = [
  [/^(bash|shell|shell_command|exec|exec_command|local_shell|commandexecution|run_terminal_cmd|run_terminal_command|run_shell_command|terminal)$/, "execute"],
  [/^(read|read_file|view|view_image|notebookread|read_many_files)$/, "read"],
  [/^(edit|multiedit|write|write_file|strreplace|str_replace|search_replace|edit_file|notebookedit|apply_patch|patch|filechange|create_file)$/, "edit"],
  [/^(delete|delete_file)$/, "delete"],
  [/^(grep|glob|glob_file_search|search|file_search|websearch|web_search|codebase_search|semanticsearch|list_dir|ls)$/, "search"],
  [/^(webfetch|web_fetch|fetch)$/, "fetch"],
];

const kindOf = (tool: string): ToolKind => KINDS.find(([pattern]) => pattern.test(tool.toLowerCase()))?.[1] ?? "other";

const SUBAGENTS = ["agent", "task", "spawn_agent", "spawn_subagent"];
const PLANS = ["todowrite", "todo_write", "update_plan"];
const NOISE = ["toolsearch", "getdynamictools", "getmcptools", "wait"];

function commandOf(input: unknown): string {
  const fields = objectOf(input);
  const value = Array.isArray(input) ? input : (fields.command ?? fields.cmd);
  if (Array.isArray(value)) {
    const parts = value.map(String);
    return parts.length === 3 && /^-l?c$/.test(parts[1]!) ? parts[2]! : parts.join(" ");
  }
  if (typeof value === "string") return value;
  if (typeof input !== "string") return "";
  // Codex 的 exec 是一段脚本，取出里面的命令。
  const match = /\bcmd\s*:\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/.exec(input);
  if (!match) return input;
  return match[2]!.replace(/\\(n|t|["'`\\])/g, (_, char: string) => (char === "n" ? "\n" : char === "t" ? "\t" : char));
}

const patchFiles = (text: string): string[] => [...new Set([...text.matchAll(/\*\*\* (?:Add|Update|Delete) File: ([^\n\\"'`]+)/g)].map((match) => match[1]!.trim()))];

function diffsOf(file: string, fields: Input): ChatToolContent[] {
  if (!file) return [];
  const edits = Array.isArray(fields.edits) ? fields.edits.map(objectOf) : [fields];
  return edits.flatMap((edit): ChatToolContent[] => {
    const before = edit.old_string ?? edit.old_str;
    const after = edit.new_string ?? edit.new_str;
    if (typeof before !== "string" || typeof after !== "string" || before.length > DIFF_LIMIT || after.length > DIFF_LIMIT) return [];
    return [{ type: "diff", path: file, oldText: before, newText: after }];
  });
}

function planOf(fields: Input): ChatPlanEntry[] {
  const list = fields.todos ?? fields.plan;
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw): ChatPlanEntry[] => {
    const item = objectOf(raw);
    const content = str(item.content, item.step, item.title);
    if (!content) return [];
    return [{ content: clip(content, 500), status: item.status === "completed" || item.status === "in_progress" ? item.status : "pending" }];
  });
}

function toolOf(entry: TranscriptEntry, id: string): ChatTool {
  const tool = entry.tool || "tool";
  const name = tool.toLowerCase();
  const fields = objectOf(entry.input);
  const raw = typeof entry.input === "string" ? entry.input : "";
  let kind = kindOf(tool);
  const file = str(fields.file_path, fields.filePath, fields.path, fields.target_file, fields.notebook_path, fields.absolute_path);
  let locations = file ? [file] : [];
  if (kind === "edit" && !file) locations = patchFiles(raw || str(fields.patch, fields.input));
  if (name === "exec" && raw && !/\bcmd\s*:/.test(raw) && patchFiles(raw).length) {
    kind = "edit";
    locations = patchFiles(raw);
  }
  const failed = entry.kind === "failure";
  const item: ChatTool = { type: "tool", toolCallId: id, title: tool, kind, status: failed ? "failed" : "completed", content: [], locations };

  let input = raw || (Object.keys(fields).length ? JSON.stringify(fields, null, 2) : "");
  let limit = INPUT_LIMIT;
  const description = str(fields.description);
  if (description) item.description = clip(description, 200);
  if (kind === "execute") {
    input = commandOf(entry.input) || input;
    item.title = clip(input.split("\n")[0] || tool, 300);
  } else if (kind === "search") {
    const query = str(fields.pattern, fields.glob_pattern, fields.query, fields.search_term);
    item.title = query ? `搜索 ${clip(query, 200)}` : tool;
    item.locations = [];
  } else if (kind === "fetch") {
    const url = str(fields.url);
    if (url) item.title = clip(url, 300);
  } else if (kind === "read" || kind === "edit" || kind === "delete") {
    if (locations[0]) item.title = `${tool} ${locations[0]}`;
    if (kind === "edit") {
      item.content = diffsOf(file, fields);
      if (item.content.length) input = "";
    }
  } else if (SUBAGENTS.includes(name)) {
    const sub = str(fields.subagent_type, fields.agent_type, fields.subagentType);
    item.subagent = sub ? { kind: sub } : {};
    item.title = `Task: ${description || sub || tool}`;
    input = str(fields.prompt, fields.message) || input;
    limit = PROMPT_LIMIT;
  } else if (tool === "Workflow") {
    item.workflow = workflowInput(undefined, fields);
  } else if (tool === "SendMessage" && str(fields.message)) {
    const summary = str(fields.summary);
    if (summary) item.description = clip(summary, 200);
    input = str(fields.message);
    limit = PROMPT_LIMIT;
  } else if (name === "calldynamictool" || name === "callmcptool" || name === "call_mcp_tool") {
    item.title = str(fields.toolName, fields.tool_name) || tool;
  } else if (tool.startsWith("mcp__")) {
    item.title = tool.slice(5).split("__").join(" · ");
  } else if (name === "skill" && str(fields.skill)) {
    item.title = `Skill ${str(fields.skill)}`;
  }
  if (input) item.input = clip(input, limit);
  if (entry.text) item.output = clip(entry.text, OUTPUT_LIMIT);
  const exit = failed ? /^Exit code:? (\d+)/i.exec(entry.text ?? "") : null;
  if (exit) item.exitCode = Number(exit[1]);
  return item;
}

/** 去掉 Cagemate 自己加在用户消息前面的交接内容。 */
function userText(text: string): { text: string; handoff: boolean } {
  const body = text.trim();
  if (body.startsWith("[cage-handoff]")) return { text: "", handoff: true };
  if (body.startsWith("[Cagemate 交接]")) {
    const mark = "接下来是用户的新消息。";
    const at = body.lastIndexOf(mark);
    return { text: at < 0 ? "" : body.slice(at + mark.length).trim(), handoff: true };
  }
  return { text: body, handoff: false };
}

export interface Segment {
  /** 这一段开始的时间；记录里没有时间时为空。 */
  at?: number;
  items: ChatItem[];
}

export interface Imported {
  segments: Segment[];
  timed: boolean;
  title: string;
}

/** 一段终端记录整理成对话条目，每次交接处断开。 */
export function importTranscript(transcript: Transcript, origin: ChatOrigin, prefix: string, fallbackAt: number): Imported {
  const segments: Segment[] = [{ items: [] }];
  let timed = false;
  let at = fallbackAt;
  let turnStart = 0;
  let previous: TranscriptEntry | undefined;
  const current = () => segments.at(-1)!;
  const push = (body: ChatBody) => current().items.push({ ...origin, at, ...body } as ChatItem);
  const closeTurn = () => {
    const items = current().items;
    const files = toolChanges(items.slice(turnStart));
    if (files.length) push({ type: "changes", files });
    turnStart = items.length;
  };

  (transcript.entries ?? []).forEach((entry, index) => {
    const time = entry.time ? Date.parse(entry.time) : NaN;
    if (Number.isFinite(time)) {
      at = time;
      timed = true;
    }
    const text = entry.text ?? "";
    const before = previous;
    previous = entry;
    if (entry.kind === "message" && entry.role === "user") {
      const user = userText(text);
      if (/^\[Request interrupted by user/.test(user.text)) {
        push({ type: "notice", tone: "info", text: "已中断" });
        return;
      }
      if (!user.text && !user.handoff) return;
      closeTurn();
      if (user.handoff && current().items.length) {
        segments.push({ items: [] });
        turnStart = 0;
      }
      if (user.text) push({ type: "user", text: clip(user.text) });
    } else if (entry.kind === "message" && entry.role === "assistant") {
      if (text.trim()) push({ type: "assistant", text: clip(text.trim()) });
    } else if (entry.kind === "tool_call" || entry.kind === "failure") {
      const name = (entry.tool ?? "").toLowerCase();
      if (NOISE.includes(name)) return;
      const items = current().items;
      const last = items.at(-1);
      if (PLANS.includes(name)) {
        const entries = planOf(objectOf(entry.input));
        if (!entries.length) return;
        const existing = items.findIndex((item, i) => i >= turnStart && item.type === "plan");
        if (existing >= 0) items[existing] = { ...items[existing]!, type: "plan", entries } as ChatItem;
        else push({ type: "plan", entries });
      } else {
        const tool = toolOf(entry, `${prefix}-${index}`);
        // 有的失败紧跟在同一次调用后面，合成一条。
        if (entry.kind === "failure" && before?.kind === "tool_call" && last?.type === "tool" && before.tool === entry.tool && JSON.stringify(before.input) === JSON.stringify(entry.input)) {
          items[items.length - 1] = { ...origin, at: last.at, ...tool, toolCallId: last.toolCallId };
        } else push(tool);
      }
    } else if (entry.kind === "compact") {
      push({ type: "notice", tone: "info", text: "上下文已压缩" });
    } else if (entry.kind === "stop" && text.trim()) {
      push({ type: "notice", tone: "error", text: clip(text.trim(), 2_000) });
    }
    if (current().at === undefined && Number.isFinite(time) && current().items.length) current().at = time;
  });
  closeTurn();

  const kept = segments.filter((segment) => segment.items.length);
  const first = kept.flatMap((segment) => segment.items).find((item) => item.type === "user");
  const title = chatTitle(str(transcript.metadata?.native_title, transcript.metadata?.title, first?.type === "user" ? first.text : ""));
  return { segments: kept, timed, title };
}

export interface ChainMember {
  record: SessionRecord;
  origin: ChatOrigin;
  imported: Imported;
  /** 虚拟机里原会话的 ID；没有记录时为空。 */
  source?: string;
}

export interface MergedChain {
  items: ChatItem[];
  /** 每个成员的原生会话已经知道到第几条。 */
  seen: Map<string, number>;
}

/** 旧版 Cursor CLI 的终端会话转成对话后，靠交接记录交给 Grok 继续。 */
export const resumesNatively = (origin: ChatOrigin): boolean => origin.agent !== "cursor" || origin.cli === "grok";

/** 同一条接力链上的几个会话按时间合成一份历史。 */
export function mergeChain(members: ChainMember[]): MergedChain {
  const ordered = [...members].sort((a, b) => a.record.createdAt - b.record.createdAt);
  const parts = ordered.flatMap((member) =>
    member.imported.segments.map((segment, index) => {
      const { createdAt, updatedAt } = member.record;
      const last = index === member.imported.segments.length - 1;
      // 没有时间的记录：第一段按创建时间，之后的按最近更新时间。
      const guess = index === 0 ? createdAt : last ? updatedAt : createdAt + ((updatedAt - createdAt) * index) / member.imported.segments.length;
      return { member, segment, at: segment.at ?? guess };
    }),
  );
  parts.sort((a, b) => a.at - b.at);

  let items: ChatItem[] = [];
  const seen = new Map<string, number>();
  for (const { member, segment, at } of parts) {
    for (const item of segment.items) items.push(member.imported.timed ? item : { ...item, at });
    seen.set(member.record.id, items.length);
  }
  const latest = [...members].sort((a, b) => b.record.updatedAt - a.record.updatedAt)[0]!;
  if (items.length > ITEM_LIMIT) {
    const dropped = items.length - ITEM_LIMIT;
    items = [{ ...latest.origin, at: items[dropped]!.at, type: "notice", tone: "info", text: `更早的 ${dropped} 条记录已省略` }, ...items.slice(dropped)];
    for (const [id, seq] of seen) seen.set(id, Math.max(0, seq - dropped + 1));
  }
  if (items.length) {
    const tail = parts.at(-1)!.member;
    // 界面按最后一条决定接着用哪个工具。
    const next = latest.record.updatedAt > tail.record.updatedAt && !latest.imported.timed ? latest : tail;
    const how = resumesNatively(next.origin) ? "" : `，下次发消息时会把这些记录交给 ${speaker(next.origin)}`;
    items.push({ ...next.origin, at: items.at(-1)!.at, type: "notice", tone: "info", text: `以上记录来自原来的终端会话${how}` });
    if (seen.get(next.record.id) === items.length - 1) seen.set(next.record.id, items.length);
  }
  return { items, seen };
}
