// 对话页的历史：ACP 更新合并成消息条目、存进数据库，以及换工具时的交接文本。
// 界面只从这里引用类型。
import type { ContentBlock, SessionUpdate, ToolCallContent, ToolCallStatus, ToolKind } from "@agentclientprotocol/sdk";
import { createHash } from "node:crypto";
import { STORED_IMAGE } from "./chatLinks";
import { CODEX_PLAN, cursorProposal, hasProposal, proposalText, withPlanText, type ChatAnswer, type ChatProposal } from "./chatPlan";
import {
  cleanReport,
  defined,
  fieldsOf,
  isAsyncLaunch,
  isHandbackPointer,
  launchedAgent,
  numberOf,
  plainText,
  textOf,
  workflowInput,
  workflowLaunch,
  workflowLaunched,
  workflowName,
  workflowOf,
  type ChatTask,
  type ChatWorkflow,
  type Fields,
} from "./chatTasks";
import { database, transaction } from "./db";
import type { Agent } from "./gateway/policy";
import { paths } from "./paths";
import type { SessionCli } from "./sessions";

export { toolChanges } from "./chatChanges";

export interface ChatOrigin {
  agent: Agent;
  cli?: SessionCli;
}

export interface ChatImage {
  mimeType: string;
  /** base64。 */
  data: string;
}

export type ChatToolContent = { type: "text"; text: string; /** 另存的图片的引用。 */ image?: string } | { type: "diff"; path: string; oldText: string; newText: string };

export interface ChatPlanEntry {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export type ChatBody =
  /** planning：这一轮是在 Plan 模式下进行的；executed：由 Grok 自己发起的执行计划，它的会话里没有这条消息；task：内置任务自动发出的指令，值是这次操作的名称。 */
  | { type: "user"; text: string; images?: ChatImage[]; files?: ChatFile[]; planning?: boolean; executed?: boolean; task?: string }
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
      /** 子代理里的步骤：发起它的那次调用的 toolCallId。 */
      parent?: string;
      /** 这次调用发起了一个子代理。 */
      subagent?: ChatSubagent;
      /** 这次调用启动了一个动态工作流。 */
      workflow?: ChatWorkflow;
      /** 子代理或工作流实际的运行情况。 */
      task?: ChatTask;
      /** 子代理用这次调用交回结论，input 就是结论。 */
      handback?: boolean;
      /** 子代理的调度调用，子代理单独显示时不再重复列出。 */
      control?: boolean;
      description?: string;
      exitCode?: number;
      background?: boolean;
      /** Plan 模式下给出、等用户确认的计划。 */
      proposal?: ChatProposal;
      /** 工具提的问题和用户的回答。 */
      answers?: ChatAnswer[];
    }
  | { type: "plan"; entries: ChatPlanEntry[] }
  /** 一轮结束后本轮改动过的文件。 */
  | { type: "changes"; files: ChatChange[] }
  /** takeover：换工具后自动接手的那一轮；resumed：和 takeover 一起出现，是应用重启后自动继续的那一轮；compact：压缩上下文的那一轮；resetAt：额度用完后预计恢复的时间。 */
  | { type: "notice"; tone: "info" | "error"; text: string; takeover?: boolean; resumed?: boolean; compact?: boolean; resetAt?: number };

export interface ChatSubagent {
  /** 子代理自己的 ACP 会话；Claude 不分会话。 */
  sessionId?: string;
  kind?: string;
  /** 子代理最后交回的结论。 */
  report?: string;
  /** 上次写 report 时的条目数，之后子代理又调用了工具时重新记。 */
  reportAt?: number;
  cancelled?: boolean;
  /** 给子代理起的名字。 */
  name?: string;
  model?: string;
  /** 过程中说的话；at 是说这句话时的条目数，用来插回步骤之间。 */
  notes?: { at: number; text: string }[];
  reportId?: string;
  /** report 是正式交回的结论，之后零碎的话不再改它。 */
  final?: boolean;
  warning?: string;
  /** 用 SendMessage 让之前的子代理接着做。 */
  resumed?: boolean;
  /** 接着做时，步骤仍记在最初那次调用下面。 */
  lane?: string;
  /** 接口出错后正在重试。 */
  retry?: string;
}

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

export interface ChatChange {
  path: string;
  /** 工具没有上报改动内容（例如用命令改的）时没有行数。 */
  added?: number;
  removed?: number;
  deleted?: boolean;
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
/** 子代理的任务说明单独留长一些。 */
export const PROMPT_LIMIT = 20_000;
const NOTE_LIMIT = 4_000;
const NOTE_COUNT = 100;

const clip = (text: string, limit = TEXT_LIMIT) => (text.length > limit ? `${text.slice(0, limit)}\n…（内容过长，已截断）` : text);

function blockText(block: ContentBlock): string {
  if (block.type === "text") return block.text;
  if (block.type === "image") return "[图片]";
  if (block.type === "audio") return "[音频]";
  if (block.type === "resource_link") return block.uri;
  return "text" in block.resource ? block.resource.text : block.resource.uri;
}

/** 把图片另存起来，返回引用；存不了时返回 undefined。 */
export type KeepImage = (dataUrl: string) => string | undefined;

const KEPT_IMAGE = /^image\/(png|jpeg|gif|webp)$/;
const KEPT_IMAGE_LIMIT = 8_000_000;

export const imageRef = (dataUrl: string): string => createHash("sha256").update(dataUrl).digest("hex").slice(0, 32);

function keepImage(block: ContentBlock, keep?: KeepImage): string | undefined {
  if (!keep || block.type !== "image" || !KEPT_IMAGE.test(block.mimeType) || !block.data || block.data.length > KEPT_IMAGE_LIMIT) return undefined;
  return keep(`data:${block.mimeType};base64,${block.data}`);
}

/** 回复里的图片和文件链接写成 Markdown，界面上可以点开。 */
function replyText(block: ContentBlock, keep?: KeepImage): string {
  if (block.type === "image") {
    const ref = keepImage(block, keep);
    if (ref) return `\n\n![图片](${STORED_IMAGE}${ref})\n\n`;
    if (block.uri && /^(file:\/\/)?\//.test(block.uri)) return `\n\n![图片](<${block.uri}>)\n\n`;
  }
  if (block.type === "resource_link" && /^(https?:\/\/|file:\/\/|\/)/.test(block.uri)) {
    return `[${(block.title || block.name || block.uri).replace(/[[\]\n]/g, " ")}](<${block.uri}>)`;
  }
  return blockText(block);
}

function toolContent(content: ToolCallContent[], keep?: KeepImage): ChatToolContent[] {
  return content.flatMap((item): ChatToolContent[] => {
    if (item.type === "content") {
      const image = keepImage(item.content, keep);
      return [{ type: "text", text: clip(blockText(item.content)), ...(image ? { image } : {}) }];
    }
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

type ChatTool = Extract<ChatItem, { type: "tool" }>;

/** 适配器放在 _meta 里的信息：Claude 的子代理归属和工具名，Codex 的命令输出，Grok 的工具名。 */
interface ToolMeta {
  claudeCode?: { toolName?: string; parentToolUseId?: string; toolResponse?: Fields & { backgroundTaskId?: string }; nonExecutionKind?: string };
  terminal_output?: { data?: unknown };
  terminal_output_delta?: { data?: unknown };
  terminal_exit?: { exit_code?: unknown };
  "x.ai/tool"?: { name?: string };
}

interface ToolInput {
  _toolName?: unknown;
  description?: unknown;
  prompt?: unknown;
  subagent_type?: unknown;
  subagentType?: unknown;
  run_in_background?: unknown;
  receiverThreadIds?: unknown;
  agentThreadId?: unknown;
  activityKind?: unknown;
  name?: unknown;
  model?: unknown;
  summary?: unknown;
  message?: unknown;
  plan?: unknown;
}

const nonBlank = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);

/** 把子代理、命令输出和退出码这些各家特有的字段记到工具条目上。 */
function annotate(item: ChatTool, update: Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>): void {
  const meta = (update._meta ?? {}) as ToolMeta;
  const input = (typeof update.rawInput === "object" ? (update.rawInput ?? {}) : {}) as ToolInput;
  const description = nonBlank(input.description);
  if (description) item.description = clip(description, 200);
  if (input.run_in_background === true || meta.claudeCode?.toolResponse?.backgroundTaskId) item.background = true;

  const tool = meta.claudeCode?.toolName;
  const named = tool ?? (update as { name?: string | null }).name;
  const response = fieldsOf(meta.claudeCode?.toolResponse);
  const ended = item.status === "completed" || item.status === "failed";
  const result = () => item.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  const aborted = meta.claudeCode?.nonExecutionKind === "interrupted" || meta.claudeCode?.nonExecutionKind === "cancelled";

  if (!item.parent) {
    if (item.agent === "claude" && (named === "ExitPlanMode" || (item.kind === "switch_mode" && item.title === "Approve Plan") || item.proposal)) {
      // 拒绝后 content 会换成拒绝的说明，只在还没拿到正文时从里面取。
      const shown = !item.proposal?.text && !ended ? textOf(result()) : undefined;
      item.proposal = withPlanText(item.proposal, textOf(input.plan) ?? textOf(response.plan) ?? shown);
      if (item.status === "completed" && !item.proposal.decision && !response.isAgent && !response.awaitingLeaderApproval) item.proposal.decision = "approved";
    } else if (item.agent === "codex" && item.toolCallId.startsWith(CODEX_PLAN)) {
      item.proposal = withPlanText(item.proposal, textOf(input.plan));
    } else if (item.agent === "cursor" && input._toolName === "createPlan") {
      item.proposal = cursorProposal(input, item.proposal);
    }
  }

  if (tool === "Workflow" || item.workflow) {
    let workflow = workflowInput(item.workflow, input as Fields);
    const launch = textOf(response.taskId) ? response : ended ? workflowLaunch(plainText(item.output ?? result())) : {};
    workflow = workflowLaunched(workflow, launch);
    item.workflow = workflow;
    const id = textOf(launch.taskId);
    if (id && !item.task) item.task = { id, state: "running", startedAt: item.at };
    const error = textOf(response.error) ?? (item.status === "failed" && !item.task?.id ? textOf(plainText(result() || (item.output ?? ""))) : undefined);
    if (error) item.task = { ...item.task, state: aborted ? "stopped" : "failed", error: clip(error, 2_000) };
  } else if (tool === "SubagentHandback" || item.handback) {
    item.handback = true;
    const message = nonBlank(input.message);
    if (message) item.input = clip(message);
  } else if ((tool === "SendMessage" || item.subagent?.resumed) && !item.handback) {
    const summary = nonBlank(input.summary);
    if (summary) item.description = clip(summary, 200);
    const message = nonBlank(input.message);
    if (message) item.input = clip(message, PROMPT_LIMIT);
  }

  const claudeAgent = tool === "Agent" || tool === "Task" || (!tool && !!item.subagent && item.agent === "claude");
  if (claudeAgent || input._toolName === "task") {
    const kind = nonBlank(input.subagent_type) ?? nonBlank(input.subagentType) ?? nonBlank(response.subagentType) ?? nonBlank(response.agentType);
    const subagent: ChatSubagent = {
      ...item.subagent,
      ...defined({ kind, name: nonBlank(input.name), model: nonBlank(response.resolvedModel) ?? nonBlank(input.model) }),
    };
    if (aborted) subagent.cancelled = true;
    item.subagent = subagent;
    const prompt = nonBlank(input.prompt);
    if (prompt) item.input = clip(prompt, PROMPT_LIMIT);
    if (claudeAgent) {
      const id = nonBlank(response.agentId);
      if (response.elapsedTimeSeconds !== undefined) {
        const retry = fieldsOf(response.subagentRetry);
        const attempt = numberOf(retry.attempt);
        subagent.retry = attempt === undefined ? undefined : `接口出错，正在第 ${attempt}${numberOf(retry.max_retries) ? `/${retry.max_retries}` : ""} 次重试`;
      }
      if (response.status === "async_launched" && id && !item.task) item.task = { id, state: "running", startedAt: item.at };
      if (response.status === "completed") {
        item.task = {
          ...item.task,
          state: "completed",
          ...defined({
            id,
            tokens: numberOf(response.totalTokens),
            toolCalls: numberOf(response.totalToolUseCount),
            durationMs: numberOf(response.totalDurationMs),
          }),
        };
        const handed = fieldsOf(response.handbackReport);
        const report = nonBlank(handed.text);
        if (report) Object.assign(subagent, { report: clip(report), final: true, ...defined({ warning: nonBlank(handed.warning) }) });
      }
      // Claude 的调用结果就是子代理的结论；发起时的内容是提示词，后台启动时的结果只是说明，都不算。
      const text = ended ? result() : "";
      if (text && isAsyncLaunch(text)) {
        const launched = launchedAgent(text);
        if (launched && !item.task) item.task = { id: launched, state: "running", startedAt: item.at };
      } else if (text && !subagent.final && !isHandbackPointer(text) && !text.startsWith((item.input ?? "\0").slice(0, 200))) {
        subagent.report = cleanReport(text) || text;
      }
    }
  }

  const grokTool = meta["x.ai/tool"]?.name;
  const codexControl = Array.isArray(input.receiverThreadIds) || (typeof input.agentThreadId === "string" && input.activityKind !== undefined);
  if (codexControl || grokTool === "spawn_subagent" || grokTool === "Task") item.control = true;

  const replaced = meta.terminal_output?.data;
  const delta = meta.terminal_output_delta?.data;
  if (typeof replaced === "string") item.output = clip(replaced, OUTPUT_LIMIT);
  if (typeof delta === "string") item.output = clip((item.output ?? "") + delta, OUTPUT_LIMIT);
  const exit = meta.terminal_exit?.exit_code;
  if (typeof exit === "number") item.exitCode = exit;
}

/** 步骤记在哪次调用下面：子代理接着做时，归到最近的那一次。 */
export function laneOwner(items: ChatItem[], parent: string, origin: ChatOrigin): number {
  return items.findLastIndex((item) => item.type === "tool" && (item.toolCallId === parent || item.subagent?.lane === parent) && same(item, origin));
}

/** 把当前这段话挪进过程说明。 */
export function shelveReport(subagent: ChatSubagent, at = 0): ChatSubagent {
  const { report, reportAt, reportId: _id, final: _final, ...rest } = subagent;
  if (!report?.trim()) return rest;
  const notes = [...(subagent.notes ?? []), { at: reportAt ?? at, text: clip(report.trim(), NOTE_LIMIT) }];
  return { ...rest, notes: notes.slice(-NOTE_COUNT) };
}

/** 子代理说的话记在发起它的调用上，不进主回复。 */
function appendReport(items: ChatItem[], index: number, chunk: string, messageId: string | undefined): number {
  const launch = items[index];
  if (launch?.type !== "tool" || !launch.subagent || launch.subagent.final) return -1;
  let subagent = launch.subagent;
  const { report = "", reportAt, reportId } = subagent;
  if (!report && !chunk.trim()) return -1;
  // 中间又调用过工具的话，之前那段只是过程说明。
  const stale = reportAt !== undefined && items.slice(reportAt).some((item) => item.type === "tool" && item.parent === launch.toolCallId && !item.handback);
  if (stale) subagent = shelveReport(subagent);
  const joined = !stale && report && messageId && reportId && messageId !== reportId ? `${report}\n\n${chunk}` : (stale ? "" : report) + chunk;
  items[index] = {
    ...launch,
    subagent: { ...subagent, report: clip(joined), reportAt: stale || reportAt === undefined ? items.length : reportAt, ...(messageId ? { reportId: messageId } : {}) },
  };
  return index;
}

function appendText(items: ChatItem[], type: "assistant" | "thought", text: string, messageId: string | undefined, origin: ChatOrigin, now: number): number {
  // 后台子代理的步骤可能插在主回复中间，不能因此把一段回复拆开。
  const index = items.findLastIndex((item) => item.type !== "tool" || !item.parent);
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
 * parent 是子代理会话对应的发起调用；Claude 不分会话，从 _meta 里取。
 */
export function mergeUpdate(items: ChatItem[], update: SessionUpdate, origin: ChatOrigin, now = Date.now(), parent?: string, keep?: KeepImage): number {
  const parentId = parent ?? (update._meta as ToolMeta | null | undefined)?.claudeCode?.parentToolUseId;
  if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
    const type = update.sessionUpdate === "agent_message_chunk" ? "assistant" : "thought";
    if (parentId) return type === "assistant" ? appendReport(items, laneOwner(items, parentId, origin), replyText(update.content, keep), update.messageId ?? undefined) : -1;
    return appendText(items, type, type === "assistant" ? replyText(update.content, keep) : blockText(update.content), update.messageId ?? undefined, origin, now);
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
      content: update.content ? toolContent(update.content, keep) : [...previous.content],
      locations: update.locations ? update.locations.map((item) => item.path) : [...previous.locations],
    };
    if (next.type !== "tool") return -1;
    const input = describe(update.rawInput, INPUT_LIMIT);
    // 子代理的 input 是任务说明，别被别的字段盖掉。
    if (input && !(next.subagent?.resumed || next.handback)) next.input = input;
    const output = describe(update.rawOutput, OUTPUT_LIMIT);
    if (output) next.output = output;
    if (parentId && parentId !== next.toolCallId && !(found && next.parent)) {
      const owner = items[laneOwner(items, parentId, origin)];
      next.parent = owner?.type === "tool" ? owner.toolCallId : parentId;
    }
    annotate(next, update);
    if (index < 0) return items.push(next) - 1;
    items[index] = next;
    return index;
  }
  if (update.sessionUpdate === "plan_update" && update.plan.type === "markdown") {
    if (parentId) return -1;
    const toolCallId = `${CODEX_PLAN}${update.plan.planId}`;
    const index = items.findLastIndex((item) => item.type === "tool" && item.toolCallId === toolCallId && same(item, origin));
    const found = items[index];
    if (found?.type === "tool") {
      items[index] = { ...found, proposal: withPlanText(found.proposal, update.plan.content) };
      return index;
    }
    if (!update.plan.content.trim()) return -1;
    const proposal = withPlanText(undefined, update.plan.content);
    return items.push({ ...origin, at: now, type: "tool", toolCallId, title: "计划", kind: "switch_mode", status: "completed", content: [], locations: [], proposal }) - 1;
  }
  if (update.sessionUpdate === "plan" || (update.sessionUpdate === "plan_update" && update.plan.type === "items")) {
    // 子代理自己的清单不覆盖主对话的。
    if (parentId) return -1;
    const list = update.sessionUpdate === "plan" ? update.entries : update.plan.type === "items" ? update.plan.entries : [];
    const entries = list.map((entry) => ({ content: entry.content, status: entry.status }));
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

const AGENT_NAME: Record<Agent, string> = { claude: "Claude Code", cursor: "Grok", codex: "Codex" };
export const speaker = (origin: ChatOrigin) => AGENT_NAME[origin.agent];

/** 对话记录发给哪家服务。 */
const PROVIDER: Record<Agent, string> = { claude: "Anthropic", cursor: "xAI", codex: "OpenAI" };
export const provider = (origin: ChatOrigin) => PROVIDER[origin.agent];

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
    if (item.type !== "tool" || item.parent) return [];
    if (hasProposal(item.proposal)) {
      const state = item.proposal.decision === "approved" ? "用户已同意执行" : item.proposal.decision === "declined" ? "用户要求继续修改" : "用户还没有确认";
      return [`## ${speaker(item)} 给出的计划（${state}）\n${proposalText(item.proposal)}`];
    }
    if (item.answers?.length) return [`## ${speaker(item)} 的提问和用户的回答\n${item.answers.map((entry) => `- ${entry.question}：${entry.answer}`).join("\n")}`];
    if (item.subagent) {
      const handed = items.findLast((other) => other.type === "tool" && other.handback && other.parent === item.toolCallId && other.status !== "failed");
      const said = item.subagent.final ? item.subagent.report : ((handed?.type === "tool" ? handed.input : undefined) ?? item.subagent.report);
      const report = said && !isAsyncLaunch(said) ? `\n${clip(said, 4_000)}` : "";
      return [`## ${speaker(item)} 的子代理：${item.description ?? item.title}（${item.task?.state ?? item.status}）${report}`];
    }
    const workflow = workflowOf(item);
    if (workflow) {
      const done = workflow.agents.filter((agent) => agent.state === "done").length;
      const detail = [
        workflow.description,
        workflow.agents.length ? `代理完成 ${done}/${workflow.agents.length}` : "",
        item.task?.error,
        workflow.result && clip(workflow.result, 4_000),
      ]
        .filter(Boolean)
        .join("\n");
      return [`## ${speaker(item)} 的工作流：${workflowName(workflow)}（${item.task?.state ?? item.status}）${detail ? `\n${detail}` : ""}`];
    }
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

/** 删掉第 from 条及之后的历史。 */
export function truncateChatItems(chainId: string, from: number, file = paths.database): void {
  database(file).prepare("DELETE FROM chat_items WHERE chain_id = ? AND seq >= ?").run(chainId, from);
}

export function deleteChatItems(chainId: string, file = paths.database): void {
  transaction((db) => {
    db.prepare("DELETE FROM chat_items WHERE chain_id = ?").run(chainId);
    db.prepare("DELETE FROM chat_texts WHERE chain_id = ?").run(chainId);
  }, file);
}

/** 条目里只留引用的长文本，按内容编号，展开时才读。 */
export function saveChatTexts(chainId: string, texts: Record<string, string>, file = paths.database): void {
  transaction((db) => {
    const statement = db.prepare("INSERT OR IGNORE INTO chat_texts (chain_id, id, data) VALUES (?, ?, ?)");
    for (const [id, text] of Object.entries(texts)) if (typeof text === "string") statement.run(chainId, id, text);
  }, file);
}

export function loadChatText(chainId: string, id: string, file = paths.database): string | undefined {
  const row = database(file).prepare("SELECT data FROM chat_texts WHERE chain_id = ? AND id = ?").get(chainId, id) as { data: string } | undefined;
  return row?.data;
}
