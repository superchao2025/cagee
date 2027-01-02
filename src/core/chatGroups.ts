// 对话页怎么展示工具调用：一段连续活动并成一行汇总，子代理单独成行。界面和测试共用，不碰 DOM。
import type { ChatEntry, ChatItem } from "./chats";
import { CHANGE_KINDS, toolChanges } from "./chatChanges";
import { hasProposal } from "./chatPlan";
import { isAsyncLaunch, isHandbackPointer, jsonField, parseCutJson, parseJson, taskActive, workflowName, workflowOf, type ChatWorkflow, type TaskState, type WorkflowAgent, type WorkflowPhase } from "./chatTasks";

export type ChatTool = Extract<ChatItem, { type: "tool" }>;

export type ChatBlock =
  | { type: "item"; seq: number; item: Exclude<ChatItem, ChatTool> }
  /** 工具调用和思考过程。 */
  | { type: "activity"; seq: number; entries: ChatEntry[] }
  /** entries 是这个子代理（含它再派出的子代理）的步骤。 */
  | { type: "subagent"; seq: number; item: ChatTool; entries: ChatEntry[] }
  /** continued：后来又接着这次运行跑过。 */
  | { type: "workflow"; seq: number; item: ChatTool; entries: ChatEntry[]; continued?: boolean }
  /** 等用户确认的计划，或者回答过的问题。 */
  | { type: "review"; seq: number; item: ChatTool; entries: ChatEntry[] };

export type SubagentBlock = Extract<ChatBlock, { type: "subagent" }>;
export type WorkflowBlock = Extract<ChatBlock, { type: "workflow" }>;
export type ReviewBlock = Extract<ChatBlock, { type: "review" }>;

const LIVE_COMMANDS = 3;

const isTool = (item: ChatItem): item is ChatTool => item.type === "tool";

export const startsTurn = (item: ChatItem): boolean => item.type === "user" || (item.type === "notice" && (!!item.takeover || !!item.compact));

export const isRunning = (item: ChatItem): boolean => isTool(item) && (item.status === "pending" || item.status === "in_progress");

export function chatBlocks(entries: ChatEntry[]): ChatBlock[] {
  // 调度调用只在同一轮确实有子代理时隐藏，否则它是唯一能看到的记录。
  let turn = 0;
  const turns = entries.map(({ item }) => (startsTurn(item) ? ++turn : turn));
  const delegated = new Set(turns.filter((_, index) => isTool(entries[index]!.item) && (entries[index]!.item as ChatTool).subagent));
  // Cursor 给出计划时另发一份同样内容的清单，计划卡片里已经有了。
  const planned = new Set(turns.filter((_, index) => {
    const { item } = entries[index]!;
    return isTool(item) && item.agent === "cursor" && item.cli !== "grok" && hasProposal(item.proposal);
  }));

  const blocks: ChatBlock[] = [];
  const owners = new Map<string, SubagentBlock | WorkflowBlock>();
  let group: Extract<ChatBlock, { type: "activity" }> | undefined;
  entries.forEach((entry, index) => {
    const { seq, item } = entry;
    if (isTool(item)) {
      const owner = item.parent ? owners.get(item.parent) : undefined;
      if (owner) {
        owner.entries.push(entry);
        if (item.subagent || item.workflow) owners.set(item.toolCallId, owner);
        return;
      }
      if (item.control && delegated.has(turns[index]!)) return;
      if (!item.parent && (hasProposal(item.proposal) || item.answers?.length)) {
        blocks.push({ type: "review", seq, item, entries: [] });
        group = undefined;
        return;
      }
      if (item.subagent) {
        const block: SubagentBlock = { type: "subagent", seq, item, entries: [] };
        owners.set(item.toolCallId, block);
        blocks.push(block);
        group = undefined;
        return;
      }
      if (workflowOf(item)) {
        const block: WorkflowBlock = { type: "workflow", seq, item, entries: [] };
        const workflow = workflowOf(item)!;
        if (workflow.resumedFrom && item.status !== "failed") {
          const earlier = blocks.findLast(
            (other): other is WorkflowBlock =>
              other.type === "workflow" &&
              other.item.status !== "failed" &&
              [workflowOf(other.item)?.runId, workflowOf(other.item)?.resumedFrom].includes(workflow.resumedFrom),
          ) ?? blocks.findLast((other): other is WorkflowBlock => other.type === "workflow" && other.item.status !== "failed" && !workflowOf(other.item)?.runId && !!workflow.description && workflowOf(other.item)?.description === workflow.description);
          if (earlier) earlier.continued = true;
        }
        owners.set(item.toolCallId, block);
        blocks.push(block);
        group = undefined;
        return;
      }
    }
    if (item.type === "plan" && (!item.entries.length || (item.agent === "cursor" && planned.has(turns[index]!)))) return;
    if (item.type !== "tool" && item.type !== "thought") {
      group = undefined;
      blocks.push({ type: "item", seq, item });
      return;
    }
    const first = group?.entries[0]!.item;
    if (!group || first!.agent !== item.agent || first!.cli !== item.cli) {
      group = { type: "activity", seq, entries: [] };
      blocks.push(group);
    }
    group.entries.push(entry);
  });
  return blocks;
}

const basename = (file: string) => file.slice(file.lastIndexOf("/") + 1) || file;

const diffsOf = (item: ChatTool) => item.content.flatMap((part) => (part.type === "diff" ? [part] : []));

function changedPaths(item: ChatTool): string[] {
  const diffs = diffsOf(item);
  if (diffs.length) return [...new Set(diffs.map((diff) => diff.path))];
  return CHANGE_KINDS.includes(item.kind) ? item.locations : [];
}

const isChange = (item: ChatTool) => CHANGE_KINDS.includes(item.kind) || diffsOf(item).length > 0;

const isNewFile = (item: ChatTool) => item.kind !== "delete" && diffsOf(item)[0]?.oldText === "";

export function commandText(item: ChatTool): string {
  // rawInput 里没有 command 字段时，input 是整段 JSON，改用标题。
  const input = item.input?.startsWith("{") ? "" : item.input;
  return (input || item.title).replace(/^`([\s\S]*)`$/, "$1");
}

const commandLine = (item: ChatTool) => commandText(item).split("\n")[0]!;

export const subagentName = (item: ChatTool): string => {
  // 接着做的子代理沿用原来的名字，description 是这一次的说明。
  if (item.subagent?.resumed && item.title !== "SendMessage") return item.title;
  const name = item.description ?? item.title.replace(/^Task: /, "");
  return name === "Task" || name === "Agent" ? (item.subagent?.name ?? item.subagent?.kind ?? "未命名") : name;
};

const isMessage = (item: ChatTool) => item.agent === "claude" && item.title === "SendMessage" && !item.subagent;

/** SendMessage 的正文。 */
export function messageBody(item: ChatTool): string | undefined {
  if (!isMessage(item) || !item.input) return undefined;
  return jsonField(item.input, "message") ?? (item.input.startsWith("{") ? undefined : item.input);
}

/** 一个步骤的动词和对象；认不出来的调用只有标题。 */
export function stepLabel(item: ChatTool): { verb: string; object: string } {
  if (item.subagent) return { verb: "", object: `子代理 ${subagentName(item)}` };
  if ((item.agent === "claude" && item.title === "EnterPlanMode") || (item.cli === "grok" && item.title === "Plan: Enter")) return { verb: "", object: "切换到 Plan 模式" };
  if (isMessage(item)) return { verb: "发消息", object: item.description ?? jsonField(item.input, "summary") ?? jsonField(item.input, "to") ?? "给子代理" };
  if (item.kind === "execute") return { verb: "执行", object: commandLine(item) };
  const files = changedPaths(item);
  if (files.length) {
    const verb = item.kind === "delete" ? "删除" : item.kind === "move" ? "移动" : isNewFile(item) ? "新建" : "修改";
    return { verb, object: files.map(basename).join("、") };
  }
  if (item.kind === "read" && item.locations[0]) return { verb: "浏览", object: basename(item.locations[0]) };
  return { verb: "", object: item.title };
}

export interface ActivitySummary {
  text: string;
  added: number;
  removed: number;
}

/** 步骤的类别，界面按它选图标。 */
export type StepKind = "think" | "edit" | "create" | "delete" | "move" | "read" | "search" | "fetch" | "execute" | "message" | "agent" | "other";

interface Part {
  kind: StepKind;
  verb: string;
  object: string;
}

export function stepKind(item: ChatItem): StepKind {
  if (!isTool(item)) return "think";
  if (item.subagent) return "agent";
  if (isMessage(item)) return "message";
  if (isChange(item)) return item.kind === "delete" ? "delete" : item.kind === "move" ? "move" : isNewFile(item) ? "create" : "edit";
  if (item.kind === "think") return "think";
  return (["read", "search", "fetch", "execute"] as const).find((kind) => kind === item.kind) ?? "other";
}

function parts(tools: ChatTool[]): Part[] {
  const single = tools.length === 1 ? tools[0]! : undefined;
  const changes = tools.filter(isChange);
  const changed = new Set(changes.flatMap((item) => (changedPaths(item).length ? changedPaths(item) : [item.toolCallId])));
  const rest = tools.filter((item) => !isChange(item));
  const of = (kind: string) => rest.filter((item) => item.kind === kind);
  const reads = new Set(of("read").map((item) => item.locations[0] ?? item.toolCallId));
  const searches = of("search").length;
  const fetches = of("fetch").length;
  const commands = of("execute").length;
  const messages = rest.filter(isMessage);
  const others = rest.length - of("read").length - searches - fetches - commands - messages.length;

  const result: Part[] = [];
  if (changed.size) {
    const paths = changes.flatMap(changedPaths);
    const verb = changes.every((item) => item.kind === "delete") ? "删除" : changed.size === 1 && isNewFile(changes[0]!) ? "新建" : "修改";
    result.push({ kind: verb === "删除" ? "delete" : verb === "新建" ? "create" : "edit", verb, object: changed.size === 1 && paths[0] ? basename(paths[0]) : `${changed.size} 个文件` });
  }
  if (reads.size) {
    const file = !changed.size && reads.size === 1 ? of("read")[0]!.locations[0] : undefined;
    result.push({ kind: "read", verb: "浏览", object: file ? basename(file) : `${reads.size} 个文件` });
  }
  if (searches) result.push({ kind: "search", verb: "搜索", object: `${searches} 次` });
  if (fetches) result.push({ kind: "fetch", verb: "访问", object: `${fetches} 个网页` });
  if (messages.length) result.push({ kind: "message", verb: "发送", object: single ? stepLabel(single).object : `${messages.length} 条消息` });
  if (others) result.push({ kind: "other", verb: "调用", object: `${others} 次工具` });
  if (commands) result.push({ kind: "execute", verb: "执行", object: single ? (single.description ?? commandLine(single)) : `${commands} 条命令` });
  return result;
}

/** 汇总拆开的每一段。active 时各段都不带时态，当前动作由 liveActivity 给出。 */
export function activityParts(items: ChatItem[], active: boolean): { kind: StepKind; text: string }[] {
  const tools = items.filter(isTool);
  // 整组命令都没跑完时，不能说“执行了”。
  const unfinished = !active && tools.every((item) => item.kind === "execute" && isRunning(item));
  return parts(tools).map(({ kind, verb, object }, index) => {
    if (active || index > 0) return { kind, text: `${verb} ${object}` };
    if (unfinished) return { kind, text: `${tools.every((item) => item.status === "pending") ? "已跳过" : "已中断"} ${object}` };
    return { kind, text: `${verb}了 ${object}` };
  });
}

/** 汇总行。active 时用进行时，并且不显示行数。 */
export function activitySummary(items: ChatItem[], active: boolean): ActivitySummary {
  const segments = activityParts(items, active).map((part) => part.text);
  if (!segments.length) return { text: active ? "正在思考" : "思考过程", added: 0, removed: 0 };
  if (active) segments[0] = `正在${segments[0]}`;
  const files = active ? [] : toolChanges(items.filter(isTool));
  return {
    text: segments.join("，"),
    added: files.reduce((sum, file) => sum + (file.added ?? 0), 0),
    removed: files.reduce((sum, file) => sum + (file.removed ?? 0), 0),
  };
}

const liveStep = (item: ChatItem): string => {
  if (!isTool(item)) return "思考中";
  if (item.kind === "execute") return commandLine(item);
  const { verb, object } = stepLabel(item);
  return verb ? `${verb} ${object}` : object;
};

/** 进行中时汇总行下面显示什么：并行的命令各占一行，否则只显示当前这一步。 */
export function liveLines(items: ChatItem[]): { lines: string[]; more: number } {
  const running = items.filter(isRunning) as ChatTool[];
  const commands = running.filter((item) => item.kind === "execute");
  if (commands.length > 1) return { lines: commands.slice(0, LIVE_COMMANDS).map(commandLine), more: Math.max(commands.length - LIVE_COMMANDS, 0) };
  const current = running.at(-1) ?? items.at(-1);
  return { lines: current ? [liveStep(current)] : [], more: 0 };
}

export interface LiveActivity {
  kind: StepKind;
  /** 标题行：正在做什么。 */
  title: string;
  /** 标题后面的补充：文件名、命令或最新的一句思考。 */
  detail: string;
  /** detail 是命令，用等宽字体。 */
  mono: boolean;
  /** 并行执行的命令。 */
  commands: string[];
  more: number;
}

/** 思考过程里最新的一句。 */
function latestThought(text: string): string {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 5); i--) {
    const line = excerpt(lines[i]!.replace(/^#+\s*/, ""));
    if (line) return line;
  }
  return "";
}

/** 进行中的活动显示的当前动作。 */
export function liveActivity(items: ChatItem[]): LiveActivity {
  const running = items.filter(isRunning) as ChatTool[];
  const commands = running.filter((item) => item.kind === "execute");
  const base = { detail: "", mono: false, commands: [] as string[], more: 0 };
  if (commands.length > 1) {
    return { ...base, kind: "execute", title: `正在执行 ${commands.length} 条命令`, commands: commands.slice(0, LIVE_COMMANDS).map(commandLine), more: Math.max(commands.length - LIVE_COMMANDS, 0) };
  }
  const current = running.at(-1) ?? items.at(-1);
  if (!current || !isTool(current)) return { ...base, kind: "think", title: "正在思考", detail: current?.type === "thought" ? latestThought(current.text) : "" };
  const kind = stepKind(current);
  if (current.kind === "execute") {
    return current.description
      ? { ...base, kind, title: "正在执行", detail: current.description }
      : { ...base, kind, title: "正在执行", detail: commandLine(current), mono: true };
  }
  const { verb, object } = stepLabel(current);
  if (verb) return { ...base, kind, title: `正在${verb}`, detail: object };
  const title = ({ read: "正在浏览", search: "正在搜索", fetch: "正在访问网页" } as Partial<Record<StepKind, string>>)[kind] ?? "正在调用工具";
  return { ...base, kind, title, detail: object };
}

/** 展开后一行右侧的状态；正常完成时没有。 */
export function stepState(item: ChatTool, turnLive: boolean): string | undefined {
  if (item.subagent?.cancelled) return "已中断";
  if (item.background) return "后台";
  if (isRunning(item)) return turnLive ? undefined : "已中断";
  if (item.exitCode) return `退出码 ${item.exitCode}`;
  return item.status === "failed" ? "失败" : undefined;
}

/** 子代理那一行的第二段：进行中是当前动作，完成后是它自己的汇总。 */
export function subagentDetail(item: ChatTool, entries: ChatEntry[], active: boolean): string {
  const steps = entries.map((entry) => entry.item).filter((step) => !(isTool(step) && step.handback));
  if (active) {
    if (item.subagent?.retry) return item.subagent.retry;
    if (item.task?.state === "waiting") return "等待它派出的子代理";
    if (item.task?.state === "paused") return "已暂停";
    const running = steps.findLast(isRunning);
    const last = entries.findLast((entry) => !(isTool(entry.item) && entry.item.handback));
    const said = item.subagent?.report;
    if (!running && said && (item.subagent?.reportAt ?? 0) > (last?.seq ?? -1)) return excerpt(said) || "正在处理";
    const current = running ?? steps.at(-1);
    if (!current || !isTool(current)) return item.task?.activity ?? "正在处理";
    const { verb, object } = stepLabel(current);
    return verb ? `正在${verb} ${object}` : object;
  }
  if (steps.length) return activitySummary(steps, false).text;
  return stepState(item, false) ?? "已完成";
}

/** 一段 Markdown 的第一行正文。 */
export function excerpt(text: string): string {
  const data = parseJson(text);
  if (data !== undefined) return structuredExcerpt(data).slice(0, 200);
  const partial = parseCutJson(text);
  if (partial !== undefined) {
    const found = structuredExcerpt(partial, true).slice(0, 200);
    if (found) return found;
  }
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^(```|[-*_]{3,}$|\|?[\s:|-]+\|?$|<)/.test(line));
  const line = lines.find((item) => !item.startsWith("#")) ?? lines[0] ?? "";
  return line
    .replace(/^(#+|[-*+>]|\d+\.)\s+/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|`)/g, "")
    .slice(0, 200);
}

const SUMMARY_KEYS = ["summary", "title", "message", "result", "verdict", "conclusion", "description", "detail", "status", "notes"];

const isProse = (item: unknown): item is string => typeof item === "string" && item.length > 30;

function leadText(fields: Record<string, unknown>): string | undefined {
  for (const key of SUMMARY_KEYS) if (typeof fields[key] === "string" && fields[key]) return fields[key];
  for (const item of Object.values(fields)) {
    if (isProse(item)) return item;
    // 排在前面的成段列表更可能是正文；路径列表不算。
    if (Array.isArray(item) && isProse(item[0]) && !/^[~/\w.-]*\/\S*$/.test(item[0].trim())) return undefined;
  }
  return undefined;
}

const nestedList = (value: unknown): boolean =>
  !!value && typeof value === "object" && !Array.isArray(value) && !leadText(value as Record<string, unknown>) && Object.values(value).some((item) => Array.isArray(item) && item.length > 0);

/** cut：内容被截断过，列表有几项说不准。 */
function structuredExcerpt(value: unknown, cut = false): string {
  if (typeof value === "string") return value.trim() ? excerpt(value.replace(/^[[{]/, "")) : "";
  if (Array.isArray(value)) {
    if (!value.length) return "";
    const head = value[0];
    const first = structuredExcerpt(head, cut);
    if (cut) return first;
    if (value.length === 1) return first;
    return nestedList(head) ? `${value.length} 项` : `${value.length} 项：${first}`;
  }
  if (value && typeof value === "object") {
    const fields = value as Record<string, unknown>;
    const lead = leadText(fields);
    if (lead) return structuredExcerpt(lead);
    for (const [key, item] of Object.entries(fields)) {
      if (Array.isArray(item) && item.length) return cut ? `${key}：${structuredExcerpt(item, cut)}` : `${key} ${item.length === 1 ? "1 项：" : ""}${structuredExcerpt(item)}`;
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const inner = structuredExcerpt(item, cut);
        if (inner) return inner;
      }
    }
    return Object.entries(fields)
      .filter(([, item]) => item !== null && typeof item !== "object")
      .map(([key, item]) => `${key}: ${String(item)}`)
      .join("，");
  }
  return value === null || value === undefined ? "" : String(value);
}

// ---- 子代理和工作流 ----

/** unknown：早先的记录只知道启动过，不知道结局。 */
export type ShownState = TaskState | "unknown";

export interface Liveness {
  turnLive: boolean;
  /** 进程里还在运行的任务。 */
  tasks?: readonly string[];
}

export function shownState(item: ChatTool, entries: ChatEntry[], live: Liveness): ShownState {
  const task = item.task;
  if (task) {
    if (!taskActive(task.state)) return task.state;
    return live.tasks?.includes(item.toolCallId) ? task.state : "stopped";
  }
  if (item.subagent?.cancelled) return "stopped";
  if (live.tasks?.includes(item.toolCallId)) return "running";
  if (live.turnLive && (isRunning(item) || entries.some((entry) => isRunning(entry.item)))) return "running";
  if (isRunning(item)) return "stopped";
  if (item.status === "failed") return "failed";
  if (workflowOf(item) || isAsyncLaunch(item.subagent?.report ?? "")) return "unknown";
  return "completed";
}

export const STATE_LABEL: Record<ShownState, string> = {
  running: "运行中",
  waiting: "等待中",
  paused: "已暂停",
  completed: "已完成",
  failed: "失败",
  stopped: "已中断",
  unknown: "已启动",
};

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 && minutes < 10 ? `${minutes} 分 ${seconds % 60} 秒` : `${minutes} 分`;
  return `${Math.floor(minutes / 60)} 小时${minutes % 60 ? ` ${minutes % 60} 分` : ""}`;
}

export function tokenCount(tokens: number): string {
  if (tokens < 1_000) return `${tokens} tokens`;
  if (tokens < 1_000_000) return `${(tokens / 1_000).toFixed(tokens < 10_000 ? 1 : 0)}k tokens`;
  return `${(tokens / 1_000_000).toFixed(1)}M tokens`;
}

export function usageText(usage: { toolCalls?: number; tokens?: number; durationMs?: number }): string {
  return [
    usage.toolCalls ? `${usage.toolCalls} 次调用` : "",
    usage.tokens ? tokenCount(usage.tokens) : "",
    usage.durationMs !== undefined && usage.durationMs >= 1000 ? duration(usage.durationMs) : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** 子代理交回的结论。 */
export function subagentReport(item: ChatTool, entries: ChatEntry[]): string | undefined {
  const sub = item.subagent;
  if (!sub) return undefined;
  if (sub.final && sub.report) return sub.report;
  const handed = entries.map((entry) => entry.item).findLast((step) => isTool(step) && !!step.handback && step.parent === item.toolCallId && step.status !== "failed" && !!step.input);
  if (handed && isTool(handed)) return handed.input;
  const report = sub.report?.trim();
  return report && !isAsyncLaunch(report) && !isHandbackPointer(report) ? report : undefined;
}

/** 交给子代理的任务。 */
export function subagentPrompt(item: ChatTool): string | undefined {
  const input = item.input;
  if (!input) return undefined;
  return jsonField(input, "prompt") ?? jsonField(input, "message") ?? input;
}

export function subagentUsage(item: ChatTool, entries: ChatEntry[], withTime = true): string {
  const steps = entries.filter((entry) => isTool(entry.item) && !entry.item.handback).length;
  return usageText({ toolCalls: item.task?.toolCalls || steps, tokens: item.task?.tokens, durationMs: withTime ? item.task?.durationMs : undefined });
}

export type TimelinePart =
  | { type: "note"; key: string; text: string }
  | { type: "steps"; seq: number; entries: ChatEntry[]; folded: boolean }
  | SubagentBlock
  | WorkflowBlock;

/** 连续这么多步以上就收成一行汇总。 */
const FOLD_STEPS = 6;

/** 子代理内部的经过：说的话、步骤和它再派出的子代理按先后排。 */
export function subagentTimeline(block: SubagentBlock | WorkflowBlock, active: boolean): TimelinePart[] {
  const { item, entries } = block;
  const sub = item.subagent;
  const notes = [...(sub?.notes ?? [])];
  const report = subagentReport(item, entries);
  const said = sub?.report?.trim();
  // 进行中说的话，以及没当成结论的那段，留在过程里。
  if (said && !isAsyncLaunch(said) && (active ? !sub?.final : said !== report?.trim())) notes.push({ at: sub?.reportAt ?? Infinity, text: said });
  notes.sort((a, b) => a.at - b.at);

  const nested = new Map<string, SubagentBlock | WorkflowBlock>();
  const parts: TimelinePart[] = [];
  let group: Extract<TimelinePart, { type: "steps" }> | undefined;
  let n = 0;
  const flush = (until: number) => {
    for (; n < notes.length && notes[n]!.at <= until; n++) {
      parts.push({ type: "note", key: `n:${block.seq}:${n}`, text: notes[n]!.text });
      group = undefined;
    }
  };
  for (const entry of entries) {
    const step = entry.item;
    if (!isTool(step)) continue;
    const owner = step.parent ? nested.get(step.parent) : undefined;
    if (owner) {
      owner.entries.push(entry);
      if (step.subagent || step.workflow) nested.set(step.toolCallId, owner);
      continue;
    }
    if (step.handback && step.status !== "failed") continue;
    flush(entry.seq);
    if (step.subagent || step.workflow) {
      const inner: SubagentBlock | WorkflowBlock = { type: step.subagent ? "subagent" : "workflow", seq: entry.seq, item: step, entries: [] };
      nested.set(step.toolCallId, inner);
      parts.push(inner);
      group = undefined;
      continue;
    }
    if (!group) parts.push((group = { type: "steps", seq: entry.seq, entries: [], folded: false }));
    group.entries.push(entry);
  }
  flush(Infinity);
  for (const part of parts) if (part.type === "steps") part.folded = part.entries.length > FOLD_STEPS;
  return parts;
}

export type ChatView = ChatBlock | { type: "team"; seq: number; item: ChatTool; members: SubagentBlock[]; entries: ChatEntry[] };

/** 连着派出的几个子代理并成一组。 */
export function chatViews(blocks: ChatBlock[]): ChatView[] {
  const views: ChatView[] = [];
  for (const block of blocks) {
    const last = views.at(-1);
    if (block.type === "subagent" && (last?.type === "subagent" || last?.type === "team") && last.item.agent === block.item.agent && last.item.cli === block.item.cli) {
      const members = [...(last.type === "team" ? last.members : [last]), block];
      views[views.length - 1] = { type: "team", seq: last.seq, item: last.item, members, entries: members.flatMap((member) => member.entries) };
    } else views.push(block);
  }
  return views;
}

export function teamSummary(states: ShownState[]): string {
  const count = (state: ShownState) => states.filter((item) => item === state).length;
  const running = states.filter(taskActive).length;
  return [
    `${count("completed")}/${states.length} 完成`,
    running ? `${running} 个运行中` : "",
    count("failed") ? `${count("failed")} 个失败` : "",
    count("stopped") ? `${count("stopped")} 个中断` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

export interface PhaseView extends WorkflowPhase {
  agents: WorkflowAgent[];
  state: "pending" | "running" | "done" | "failed" | "stopped";
  done: number;
}

const finished = (agent: WorkflowAgent) => agent.state === "done" || agent.state === "skipped";
const working = (agent: WorkflowAgent) => agent.state === "running" || agent.state === "queued";

/** 按阶段排好的代理；没有阶段的放在最前，标题为空。 */
export function workflowPhases(workflow: ChatWorkflow, active: boolean): PhaseView[] {
  const known = new Set(workflow.phases.map((phase) => phase.index));
  const loose = workflow.agents.filter((agent) => agent.phase === undefined || !known.has(agent.phase));
  const groups = [...(loose.length ? [{ index: -1, title: "" }] : []), ...workflow.phases];
  return groups.map((phase) => {
    const agents = (phase.index === -1 && !phase.title ? loose : workflow.agents.filter((agent) => agent.phase === phase.index)).map((agent) =>
      !active && working(agent) ? { ...agent, state: "stopped" as const } : agent,
    );
    const has = (state: WorkflowAgent["state"]) => agents.some((agent) => agent.state === state);
    const state: PhaseView["state"] = !agents.length
      ? "pending"
      : agents.some(working)
        ? "running"
        : has("failed")
          ? "failed"
          : has("stopped")
            ? "stopped"
            : "done";
    return { ...phase, agents, state, done: agents.filter(finished).length };
  });
}

export function workflowProgress(workflow: ChatWorkflow): { done: number; failed: number; total: number } {
  return { done: workflow.agents.filter(finished).length, failed: workflow.agents.filter((agent) => agent.state === "failed").length, total: workflow.agents.length };
}

/** 工作流标题下面那一行。 */
export function workflowDetail(item: ChatTool, workflow: ChatWorkflow, state: ShownState, continued = false): string {
  const { done, failed, total } = workflowProgress(workflow);
  const counts = [total ? `${done}/${total} 个代理完成` : "", failed ? `${failed} 个失败` : ""];
  if (taskActive(state)) {
    if (state !== "running") return [STATE_LABEL[state], ...counts].filter(Boolean).join(" · ");
    const phase = workflowPhases(workflow, true).findLast((item) => item.state === "running" && item.title);
    return [phase ? `阶段：${phase.title}` : total ? "" : (item.task?.activity ?? "正在启动"), ...counts].filter(Boolean).join(" · ");
  }
  if (state === "unknown" && continued) return "已在后面继续运行";
  if (state === "unknown") return workflow.phases.length ? `${workflow.phases.length} 个阶段 · 没有运行记录` : "没有运行记录";
  return [STATE_LABEL[state], ...counts].filter(Boolean).join(" · ");
}

export function agentDetail(agent: WorkflowAgent): string {
  if (agent.state === "queued") return "排队中";
  if (agent.state === "skipped") return "已跳过";
  if (agent.state === "failed") return agent.error?.split("\n")[0] ?? "失败";
  if (agent.state === "stopped") return agent.activity ? `已中断 · ${agent.activity}` : "已中断";
  if (agent.state === "running") return agent.blocked ? "等待处理" : (agent.activity ?? "正在处理");
  if (agent.resultRef) return agent.resultBrief || "已完成";
  return (agent.result && excerpt(agent.result)) || "已完成";
}

export interface StripTask {
  seq: number;
  workflow: boolean;
  name: string;
  detail: string;
  /** 已经结束，只因为面板还开着才留在这里。 */
  ended?: ShownState;
}

/** 输入框上方列出的、还在运行的任务。kept 里的任务结束后也留着。 */
export function runningTasks(blocks: ChatBlock[], live: (seq: number) => Liveness, kept: readonly number[] = []): StripTask[] {
  return blocks.flatMap((block): StripTask[] => {
    if (block.type !== "subagent" && block.type !== "workflow") return [];
    const state = shownState(block.item, block.entries, live(block.seq));
    const active = taskActive(state);
    if (!active && !kept.includes(block.seq)) return [];
    const workflow = block.type === "workflow" ? workflowOf(block.item) : undefined;
    const ended = active ? {} : { ended: state };
    return [
      workflow
        ? { seq: block.seq, workflow: true, name: workflowName(workflow), detail: workflowDetail(block.item, workflow, state), ...ended }
        : { seq: block.seq, workflow: false, name: subagentName(block.item), detail: active ? subagentDetail(block.item, block.entries, true) : STATE_LABEL[state], ...ended },
    ];
  });
}
