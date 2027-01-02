// Claude 的任务事件（task_started / task_progress / task_updated / task_notification）合并进对话条目。
// 子代理和工作流在后台运行，发起它们的调用立刻返回，真正的进度和结局只能从这些事件里知道。
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { PROMPT_LIMIT, shelveReport, type ChatItem, type ChatOrigin, type ChatSubagent } from "./chats";
import {
  cleanReport,
  clipText,
  closeWorkflow,
  defined,
  fieldsOf,
  isAsyncLaunch,
  isHandbackPointer,
  launchedAgent,
  mergeProgress,
  mergeSavedRun,
  mergeToolCalls,
  numberOf,
  parseJson,
  plainText,
  taskActive,
  textOf,
  toolText,
  workflowLaunch,
  workflowOf,
  type ChatTask,
  type Fields,
  type TaskState,
} from "./chatTasks";

type ChatTool = Extract<ChatItem, { type: "tool" }>;

const SUBTYPES = ["task_started", "task_progress", "task_updated", "task_notification"];

/** 建会话时交给 Claude 适配器：转发任务事件和子代理说的话。 */
export const CLAUDE_TASK_META = {
  claudeCode: {
    emitRawSDKMessages: SUBTYPES.map((subtype) => ({ type: "system", subtype })),
    options: { forwardSubagentText: true },
  },
};

export const CLAUDE_TASK_METHOD = "_claude/sdkMessage";

const REPORT_LIMIT = 100_000;

interface Lineage {
  /** 最初发起它的调用。 */
  lane: string;
  description?: string;
  kind?: string;
}

/** 一个 Claude 进程里的任务。 */
export class TaskTracker {
  /** 这个进程里启动过的任务：任务 ID → 条目下标。 */
  readonly tracked = new Map<string, number>();
  /** 重放的历史里见过的子代理，接着做时用来认领步骤。 */
  private lineage = new Map<string, Lineage>();
  private replayed = new Map<string, Omit<Lineage, "lane">>();
  /** 重放的历史里见过的工作流。 */
  readonly launches: Fields[] = [];
  /** 这个进程从第几条开始记录。 */
  from = 0;

  /** 续接时重放的内容不记录，只记下子代理和工作流的来历。 */
  learn(update: SessionUpdate): void {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    const tool = fieldsOf(fieldsOf(update._meta).claudeCode).toolName;
    if (tool === "Agent" || tool === "Task") {
      const input = fieldsOf(update.rawInput);
      if (update.rawInput) this.replayed.set(update.toolCallId, defined({ description: textOf(input.description), kind: textOf(input.subagent_type) }));
      const id = launchedAgent(rawText(update.rawOutput));
      if (id) this.lineage.set(id, { lane: update.toolCallId, ...this.replayed.get(update.toolCallId) });
    } else if (tool === "Workflow") {
      const launch = workflowLaunch(rawText(update.rawOutput));
      if (launch.taskId) this.launches.push(launch);
    }
  }

  /** 还在运行的任务对应的调用。 */
  active(items: ChatItem[]): string[] {
    return [...this.tracked.values()].flatMap((index) => {
      const item = items[index];
      return item?.type === "tool" && taskActive(item.task?.state) ? [item.toolCallId] : [];
    });
  }

  /** 调用结果里报了后台启动、事件却没到时，也算这个进程里的任务。 */
  adopt(items: ChatItem[], index: number): void {
    const item = items[index];
    if (index >= this.from && item?.type === "tool" && item.task?.id && taskActive(item.task.state) && !this.tracked.has(item.task.id)) this.tracked.set(item.task.id, index);
  }

  /** 返回改动的下标。 */
  apply(items: ChatItem[], raw: unknown, origin: ChatOrigin, now = Date.now()): number[] {
    const message = fieldsOf(raw);
    const id = textOf(message.task_id);
    if (message.type !== "system" || !id || message.skip_transcript === true || message.ambient === true) return [];
    const run = textOf(message.run_id);
    const known = this.tracked.get(id) ?? findTask(items, id, origin);
    const previous = items[known];
    const before = previous?.type === "tool" ? previous : undefined;
    if (run && before?.task?.run && run < before.task.run) return [];

    if (message.subtype === "task_started") return this.start(items, message, id, known, origin, now);
    if (!before?.task) return [];
    // 上个进程留下的任务只接受收尾。
    if (!this.tracked.has(id) && (!taskActive(before.task.state) || message.subtype !== "task_notification")) return [];
    const next: ChatTool = { ...before, task: { ...before.task, ...usage(message.usage) } };
    const task = next.task!;
    if (message.subtype === "task_progress") {
      if (!taskActive(task.state)) return [];
      const activity = textOf(message.summary) ?? textOf(message.description);
      if (activity && activity !== next.description && activity !== next.workflow?.description) task.activity = activity.slice(0, 200);
      else if (!next.workflow && textOf(message.last_tool_name)) task.activity = textOf(message.last_tool_name);
      if (next.subagent?.retry) next.subagent = { ...next.subagent, retry: undefined };
      if (next.workflow) next.workflow = mergeToolCalls(mergeProgress(next.workflow, message.workflow_progress), message.workflow_agent_tool_calls);
    } else if (message.subtype === "task_updated") {
      const patch = fieldsOf(message.patch);
      const error = textOf(patch.error);
      if (error) task.error = clipText(error, 2_000);
      const state = PATCH_STATES[String(patch.status)];
      if (!state && !error) return [];
      // 在等自己派出的代理时，这一轮的结束不算结束。
      if (state && !(state === "completed" && task.state === "waiting")) setState(next, state, now);
      if (state === "running") this.tracked.set(id, known);
    } else if (message.subtype === "task_notification") {
      finish(next, message, now, items.length);
    } else return [];
    items[known] = next;
    return [known];
  }

  private start(items: ChatItem[], message: Fields, id: string, known: number, origin: ChatOrigin, now: number): number[] {
    const type = textOf(message.task_type);
    const workflow = type === "local_workflow";
    if (!workflow && type !== "local_agent" && !(type === undefined && textOf(message.subagent_type))) return [];
    const callId = textOf(message.tool_use_id);
    const description = textOf(message.description)?.slice(0, 200);
    const prompt = textOf(message.prompt);
    const before = known >= 0 ? (items[known] as ChatTool) : undefined;
    const call = callId ? items.findLastIndex((item) => item.type === "tool" && item.toolCallId === callId && item.agent === origin.agent) : -1;
    const run = textOf(message.run_id);

    // 同一次运行接着跑：在等自己的代理，或者调用结果先到了。
    const continuing =
      !!before && this.tracked.has(id) && (taskActive(before.task?.state) || (call === known && (!run || !before.task?.run || run === before.task.run)));
    if (continuing) {
      const task: ChatTask = { ...before.task!, state: "running", ...defined({ run }) };
      const next: ChatTool = { ...before, task };
      if (workflow) next.workflow = { ...(before.workflow ?? { phases: [], agents: [] }), ...defined({ name: textOf(message.workflow_name), description: before.workflow?.description ?? description }) };
      else {
        next.subagent = { ...before.subagent, ...defined({ kind: before.subagent?.kind ?? textOf(message.subagent_type) }) };
        if (prompt && !next.input) next.input = clipText(prompt, PROMPT_LIMIT);
      }
      items[known] = next;
      return [known];
    }

    const task: ChatTask = { id, state: "running", startedAt: now, ...defined({ run }) };
    const parentIndex = this.tracked.get(textOf(message.parent_task_id) ?? "");
    const parent = parentIndex === undefined ? undefined : items[parentIndex];
    const blank = (toolCallId: string): ChatTool => ({
      ...origin,
      at: now,
      type: "tool",
      toolCallId,
      title: description ?? (workflow ? "Workflow" : "子代理"),
      kind: "other",
      status: "in_progress",
      content: [],
      locations: [],
      ...(parent?.type === "tool" ? { parent: parent.toolCallId } : {}),
    });

    if (workflow) {
      const index = call >= 0 ? call : items.push(blank(callId ?? `task:${id}`)) - 1;
      const item = items[index] as ChatTool;
      const base = item.workflow ?? { phases: [], agents: [] };
      items[index] = { ...item, task, workflow: { ...base, ...defined({ name: textOf(message.workflow_name), description: base.description ?? description }) } };
      this.tracked.set(id, index);
      return [index];
    }

    const lineage = this.lineage.get(id);
    const target = call >= 0 ? (items[call] as ChatTool) : undefined;
    const kind = textOf(message.subagent_type) ?? before?.subagent?.kind ?? lineage?.kind;
    const resumed = (!!before && call !== known) || (!before && !!lineage && lineage.lane !== callId) || target?.title === "SendMessage";

    if (before && (!callId || call === known)) {
      // 没有新的调用，原地接着跑。
      items[known] = { ...before, task, subagent: { ...shelveReport(before.subagent ?? {}, items.length), cancelled: undefined, warning: undefined } };
      this.tracked.set(id, known);
      return [known];
    }

    const index = call >= 0 ? call : items.push(blank(callId ?? `task:${id}:${run ?? now}`)) - 1;
    const item = items[index] as ChatTool;
    const subagent: ChatSubagent = { ...item.subagent, ...defined({ kind }) };
    const next: ChatTool = { ...item, task, subagent };
    if (resumed) {
      subagent.resumed = true;
      Object.assign(subagent, defined({ lane: before ? (before.subagent?.lane ?? before.toolCallId) : lineage?.lane, name: before?.subagent?.name, model: before?.subagent?.model }));
      const name = before?.description ?? lineage?.description ?? description;
      if (name) next.title = name;
      if (prompt) next.input = clipText(prompt, PROMPT_LIMIT);
      else if (next.input?.startsWith("{")) next.input = undefined;
    } else if (prompt && (!next.input || !item.subagent)) next.input = clipText(prompt, PROMPT_LIMIT);
    if (!next.description && description) next.description = description;
    if (!next.parent && parent?.type === "tool" && parent.toolCallId !== next.toolCallId) next.parent = parent.toolCallId;
    items[index] = next;
    this.tracked.set(id, index);
    return [index];
  }
}

function rawText(value: unknown): string {
  if (typeof value === "string") return value;
  return Array.isArray(value) ? value.map((block) => textOf(fieldsOf(block).text) ?? "").join("\n") : "";
}

function findTask(items: ChatItem[], id: string, origin: ChatOrigin): number {
  return items.findLastIndex(
    (item) =>
      item.type === "tool" &&
      item.agent === origin.agent &&
      (item.task?.id === id || (!item.task && !!item.subagent && !!item.subagent.report && isAsyncLaunch(item.subagent.report) && launchedAgent(item.subagent.report) === id)),
  );
}

const PATCH_STATES: Record<string, TaskState> = {
  pending: "running",
  running: "running",
  paused: "paused",
  completed: "completed",
  failed: "failed",
  killed: "stopped",
  stopped: "stopped",
};

function usage(raw: unknown): Partial<ChatTask> {
  const value = fieldsOf(raw);
  return defined({ tokens: numberOf(value.total_tokens), toolCalls: numberOf(value.tool_uses), durationMs: numberOf(value.duration_ms) });
}

function setState(item: ChatTool, state: TaskState, now: number): void {
  const task = item.task!;
  task.state = state;
  if (taskActive(state)) {
    delete task.endedAt;
    return;
  }
  task.endedAt ??= now;
  if (task.durationMs === undefined && task.startedAt !== undefined) task.durationMs = Math.max(0, task.endedAt - task.startedAt);
  delete task.activity;
  if (item.subagent) item.subagent = { ...item.subagent, retry: undefined, cancelled: state === "stopped" || undefined };
}

/** 通知里的套话，不是结论。 */
const BOILERPLATE = /^(?:Agent|Task|Background agent|Dynamic workflow)\s+"[^\n]*"\s+(?:finished|completed|failed|was stopped|stopped)[^\n]*$/i;

function finish(item: ChatTool, message: Fields, now: number, at: number): void {
  const task = item.task!;
  const state = PATCH_STATES[String(message.status)] ?? "stopped";
  let summary = textOf(message.summary)?.trim() ?? "";
  const note = textOf(message.no_report_note);
  if (note) summary = summary.split("\n").filter((line) => line.trim() !== note.trim()).join("\n").trim();
  const failure = textOf(fieldsOf(message.failure).message);

  if (item.workflow) {
    item.workflow = closeWorkflow(mergeProgress(item.workflow, message.workflow_progress));
    if (state === "failed" && !task.error && summary) task.error = clipText(summary, 2_000);
    setState(item, state, now);
    return;
  }

  const waiting = state === "completed" && (message.waiting_on_agents === true || message.summary_ends_in_waiting_note === true);
  if (message.summary_ends_in_waiting_note === true) summary = summary.split("\n").slice(0, -1).join("\n").trim();
  const subagent: ChatSubagent = { ...item.subagent };
  item.subagent = subagent;
  const handed = fieldsOf(message.handback_report);
  const report = textOf(handed.text);
  const spoken = !message.handback && summary && summary !== item.description && !BOILERPLATE.test(summary) && !isHandbackPointer(summary) ? cleanReport(summary) : "";
  const confirmed = message.summary_is_report === true || (Array.isArray(message.report_message_uuids) && message.report_message_uuids.length > 0);

  if (report) {
    Object.assign(subagent, { report: clipText(report, REPORT_LIMIT), final: true, ...defined({ warning: textOf(handed.warning) }) });
  } else if (waiting) {
    if (spoken && !subagent.report) subagent.report = clipText(spoken, REPORT_LIMIT);
  } else if (state === "completed" && spoken && !subagent.final && (confirmed || !subagent.report || spoken.length >= subagent.report.trim().length)) {
    subagent.report = clipText(spoken, REPORT_LIMIT);
    if (confirmed) subagent.final = true;
  } else if (state === "failed") {
    const error = failure ?? textOf(task.error) ?? textOf(summary);
    if (error) task.error = clipText(error, 2_000);
  } else if (state === "stopped" && spoken && !subagent.report) subagent.report = clipText(spoken, REPORT_LIMIT);

  if (waiting) {
    setState(item, "waiting", now);
    item.subagent = shelveReport(item.subagent, at);
    return;
  }
  setState(item, state, now);
}

/** SendMessage 的结果说它让某个子代理接着做了，而开始事件没到时补上。 */
export function resumedBy(item: ChatItem | undefined): string | undefined {
  if (item?.type !== "tool" || item.subagent || item.title !== "SendMessage") return undefined;
  const text = plainText(toolText(item));
  const result = fieldsOf(parseJson(text));
  return result.success === true ? textOf(result.resumedAgentId) : undefined;
}

// ---- 保存的运行记录 ----

export interface SavedRunQuery {
  /** 条目下标。 */
  key: number;
  taskId?: string;
  runId?: string;
  dir?: string;
  name?: string;
  description?: string;
  at: number;
  /** 只认完整的运行记录。 */
  complete?: boolean;
}

/** 读过运行记录、还没补全文的工作流。 */
export function unfilledRuns(items: ChatItem[], tracker: TaskTracker): { key: number; query: JournalQuery }[] {
  const active = new Set(tracker.active(items));
  const found: { key: number; query: JournalQuery }[] = [];
  items.forEach((item, key) => {
    if (item.type !== "tool" || !item.workflow?.saved || item.workflow.full || !item.workflow.runId || active.has(item.toolCallId)) return;
    const { workflow, task } = item;
    const ids = workflow.agents.flatMap((agent) => (agent.id ? [agent.id] : []));
    found.push({
      key,
      query: {
        runId: workflow.runId!,
        ...defined({ dir: workflow.transcriptDir }),
        offset: 0,
        prompts: ids,
        // 总结果只认这一次运行的。
        ...(task?.id && workflow.result ? { total: task.id } : {}),
      },
    });
  });
  return found.slice(-10);
}

/** 还没读过运行记录、也不在运行的工作流。 */
export function pendingRuns(items: ChatItem[], tracker: TaskTracker, only?: number, complete = false): SavedRunQuery[] {
  const active = new Set(tracker.active(items));
  const queries: SavedRunQuery[] = [];
  items.forEach((item, key) => {
    if (item.type !== "tool" || (only !== undefined && key !== only) || item.status === "failed" || active.has(item.toolCallId)) return;
    const workflow = workflowOf(item);
    if (!workflow || workflow.saved) return;
    const launch = workflowLaunch(plainText(item.output ?? toolText(item)));
    let taskId = item.task?.id ?? textOf(launch.taskId);
    let dir = workflow.transcriptDir;
    let runId = workflow.runId;
    if (!taskId && !runId && workflow.description) {
      const matches = tracker.launches.filter((entry) => entry.summary === workflow.description);
      // 同一个工作流跑过几次时，记录只留最后一次。
      const last = matches.at(-1);
      const later = items.slice(key + 1).some((other) => other.type === "tool" && other.status !== "failed" && workflowOf(other)?.description === workflow.description);
      if (last && !later) {
        taskId = textOf(last.taskId);
        dir = textOf(last.transcriptDir);
        runId = textOf(last.runId);
      } else if (later) return;
    }
    // 同一个编号后来又接着跑过，记录属于后面那次。
    if (runId && items.slice(key + 1).some((other) => other.type === "tool" && other.status !== "failed" && (workflowOf(other)?.runId ?? workflowOf(other)?.resumedFrom) === runId)) return;
    queries.push({ key, at: item.at, ...defined({ taskId, runId, dir, name: workflow.name, description: workflow.description, complete: complete || undefined }) });
  });
  return queries.slice(-10);
}

export function applySavedRun(items: ChatItem[], key: number, saved: unknown): boolean {
  const item = items[key];
  if (item?.type !== "tool") return false;
  const workflow = workflowOf(item);
  if (!workflow || !Object.keys(fieldsOf(saved)).length) return false;
  items[key] = { ...item, ...mergeSavedRun(workflow, item.task, fieldsOf(saved)) };
  return true;
}

/** 虚拟机里读工作流记录共用的函数。 */
const RUN_HELPERS = String.raw`
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const safe = (id) => typeof id === "string" && /^[\w-]+$/.test(id);
const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
const json = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
const mtime = (file) => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };
const cut = (value, chars, count) => {
  if (typeof value === "string") return value.length > chars ? value.slice(0, chars) + "…" : value;
  if (Array.isArray(value)) return value.slice(0, count).map((item) => cut(item, chars, count)).concat(value.length > count ? ["…另有 " + (value.length - count) + " 项"] : []);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cut(item, chars, count)]));
  return value;
};
const fit = (value, limit) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return cut(value, limit, 0);
  let out = value;
  for (const [chars, count] of [[4000, 100], [1000, 40], [300, 15], [80, 5]]) {
    if (JSON.stringify(out).length <= limit) break;
    out = cut(value, chars, count);
  }
  return JSON.stringify(out).length <= limit ? out : cut(JSON.stringify(out), limit, 0);
};
// 全文照原样带回；只有大到离谱时才截短。
let budget = 20000000;
const whole = (value, limit) => {
  if (value === undefined || value === null) return undefined;
  const size = (typeof value === "string" ? value : JSON.stringify(value)).length;
  if (size <= 4000000 && size <= budget) { budget -= size; return value; }
  return fit(value, limit);
};
function sessionDir(dir) {
  const match = typeof dir === "string" && /^(\/.+\/projects\/[^/]+\/[\w-]+)\/subagents\/workflows\/[\w-]+\/?$/.exec(dir);
  if (match && !match[1].includes("/../") && fs.existsSync(match[1])) return match[1];
  if (!safe(session)) return "";
  const root = path.join(os.homedir(), ".cage", "shared", "claude", "projects");
  for (const project of list(root)) {
    const found = path.join(root, project, session);
    if (fs.existsSync(found)) return found;
  }
  return "";
}
// 代理收到的任务在它自己记录的开头，外面可能包着一层说明。
function promptOf(base, id) {
  if (!safe(id)) return undefined;
  let fd;
  try { fd = fs.openSync(path.join(base, "agent-" + id + ".jsonl"), "r"); } catch { return undefined; }
  let plain;
  const take = (line) => {
    if (!line.includes('"user"') && !line.includes('"assistant"')) return false;
    const row = json(line);
    if (!row) return false;
    if (row.type === "assistant") return true;
    if (row.type !== "user" || !row.message) return false;
    const content = row.message.content;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (part && part.type === "text" && part.text) || "").filter(Boolean).join("\n") : "";
    if (!text.trim()) return false;
    if (text.startsWith("[Workflow harness")) {
      const head = /^\[Workflow harness[^\]]*computed task\][^\n]*\n/.exec(text);
      if (!head) return false;
      found = text.slice(head[0].length).replace(/^  /gm, "").trim();
      return true;
    }
    if (plain === undefined && !row.isMeta && !text.startsWith("<system-reminder>")) plain = text.trim();
    return false;
  };
  let found;
  try {
    const chunk = Buffer.alloc(65536);
    let rest = Buffer.alloc(0);
    let seen = 0;
    scan: while (seen < 4000000) {
      const size = fs.readSync(fd, chunk, 0, chunk.length, seen);
      if (!size) { take(rest.toString("utf8")); break; }
      seen += size;
      rest = Buffer.concat([rest, chunk.subarray(0, size)]);
      for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
        const line = rest.subarray(0, end).toString("utf8");
        rest = rest.subarray(end + 1);
        if (take(line)) break scan;
      }
    }
  } catch {} finally { fs.closeSync(fd); }
  return whole(found || plain, 4000);
}
`;

/** 在虚拟机里用 node 执行：读出这些工作流保存的运行记录，没有完整记录的从 journal 还原。 */
export function savedRunsScript(sessionId: string, queries: SavedRunQuery[]): string {
  return `
const [session, queries] = ${JSON.stringify([sessionId, queries])};
${RUN_HELPERS}
` + String.raw`
function journal(dir, runId) {
  const base = path.join(dir, "subagents", "workflows", runId);
  const file = path.join(base, "journal.jsonl");
  const agents = new Map();
  const results = new Map();
  for (const line of read(file).split("\n")) {
    const row = line && json(line);
    if (!row || !row.key) continue;
    if (row.type === "started") agents.set(row.key, { id: row.agentId, label: row.label, phase: row.phase });
    else if (row.type === "result" && agents.has(row.key)) {
      Object.assign(agents.get(row.key), { done: true, result: row.result });
      results.set(row.agentId || agents.get(row.key).id, row.result);
    }
  }
  return { base, agents: [...agents.values()], results, ended: mtime(file) };
}
function fromJournal(dir, runId) {
  const { base, agents, ended } = journal(dir, runId);
  if (!agents.length) return undefined;
  const phases = [...new Set(agents.map((agent) => agent.phase).filter(Boolean))];
  const scriptName = list(path.join(dir, "workflows", "scripts")).find((name) => name.endsWith("-" + runId + ".js"));
  const scriptPath = scriptName && path.join(dir, "workflows", "scripts", scriptName);
  const born = Math.min(...agents.map((agent) => (safe(agent.id) ? mtime(path.join(base, "agent-" + agent.id + ".meta.json")) || ended : ended)));
  return {
    runId,
    status: "interrupted",
    startTime: Math.round(born),
    durationMs: Math.max(0, Math.round(ended - born)),
    workflowName: scriptName ? scriptName.slice(0, -(runId.length + 4)) : undefined,
    scriptPath,
    script: scriptPath ? read(scriptPath).slice(0, 40000) : undefined,
    workflowProgress: [
      ...phases.map((title, i) => ({ type: "workflow_phase", index: i + 1, title })),
      ...agents.slice(0, 300).map((agent, i) => ({
        type: "workflow_agent",
        index: i + 1,
        agentId: agent.id,
        label: agent.label,
        phaseIndex: agent.phase ? phases.indexOf(agent.phase) + 1 : undefined,
        phaseTitle: agent.phase,
        model: safe(agent.id) ? (json(read(path.join(base, "agent-" + agent.id + ".meta.json"))) || {}).model : undefined,
        state: agent.done ? "done" : "error",
        endedWithRun: agent.done ? undefined : true,
        result: agent.result,
      })),
    ],
  };
}
function load(dir, runId, complete) {
  const saved = json(read(path.join(dir, "workflows", runId + ".json")));
  if (!saved) return complete ? undefined : fromJournal(dir, runId);
  const full = journal(dir, runId).results;
  const rows = (Array.isArray(saved.workflowProgress) ? saved.workflowProgress : []).slice(0, 400).map((row) => {
    if (!row || full.get(row.agentId) === undefined || full.get(row.agentId) === null) return row;
    const { resultPreview, ...rest } = row;
    return { ...rest, result: full.get(row.agentId) };
  });
  return {
    runId: saved.runId || runId, taskId: saved.taskId, status: saved.status, error: typeof saved.error === "string" ? saved.error : undefined,
    workflowName: saved.workflowName, summary: saved.summary, scriptPath: saved.scriptPath,
    script: typeof saved.script === "string" ? saved.script.slice(0, 40000) : undefined,
    startTime: saved.startTime, durationMs: saved.durationMs, totalTokens: saved.totalTokens, totalToolCalls: saved.totalToolCalls,
    phases: saved.phases, logs: Array.isArray(saved.logs) ? cut(saved.logs.slice(-100), 1000, 100) : [],
    workflowProgress: rows, result: saved.result,
  };
}
// 选定之后再补全文，按名字找时不用把每个候选都读一遍。
function complete(dir, run) {
  if (!safe(run.runId)) return run;
  const base = path.join(dir, "subagents", "workflows", run.runId);
  const rows = run.workflowProgress.map((row) => {
    if (!row || row.type !== "workflow_agent") return row;
    return { ...row, result: whole(row.result, 4000), prompt: promptOf(base, row.agentId) };
  });
  const result = whole(run.result, 50000);
  return { ...run, workflowProgress: rows, result, full: true };
}
const out = {};
const used = new Set();
for (const query of queries) {
  const dir = sessionDir(query.dir);
  if (!dir) continue;
  let run;
  if (safe(query.runId)) {
    run = load(dir, query.runId, query.complete);
    // 接着跑的运行沿用同一个编号，只认这一次的记录。
    if (run && run.taskId && query.taskId && run.taskId !== query.taskId) run = undefined;
    if (run && run.status === "interrupted") {
      const end = run.startTime + run.durationMs;
      if (end < query.at - 60000) run = undefined;
      else if (run.startTime < query.at) Object.assign(run, { startTime: query.at, durationMs: Math.max(0, Math.round(end - query.at)) });
    }
  } else {
    const ids = new Set([...list(path.join(dir, "workflows")).filter((name) => /^wf_[\w-]+\.json$/.test(name)).map((name) => name.slice(0, -5)), ...list(path.join(dir, "subagents", "workflows"))]);
    let best = Infinity;
    for (const id of ids) {
      if (!safe(id) || used.has(id)) continue;
      const candidate = load(dir, id, query.complete);
      if (!candidate) continue;
      const match = query.taskId ? candidate.taskId === query.taskId : (query.name && candidate.workflowName === query.name) || (query.description && candidate.summary === query.description);
      const gap = Math.abs((candidate.startTime || 0) - query.at);
      if (match && gap < best) { best = gap; run = candidate; }
    }
  }
  if (!run) continue;
  used.add(run.runId);
  out[query.key] = complete(dir, run);
}
process.stdout.write(JSON.stringify(out));
`;
}

export interface JournalQuery {
  runId: string;
  dir?: string;
  /** 上次读到的字节位置。 */
  offset: number;
  /** 要读任务全文的代理。 */
  prompts: string[];
  /** 顺便读这个任务 ID 那次运行的总结果。 */
  total?: string;
}

/** 在虚拟机里用 node 执行：读 journal 里新增的结果和指定代理的任务全文。 */
export function journalScript(sessionId: string, query: JournalQuery): string {
  return `
const [session, query] = ${JSON.stringify([sessionId, query])};
${RUN_HELPERS}
` + String.raw`
const out = { offset: query.offset || 0, results: {}, prompts: {} };
const dir = safe(query.runId) ? sessionDir(query.dir) : "";
if (dir) {
  const base = path.join(dir, "subagents", "workflows", query.runId);
  let data;
  try { data = fs.readFileSync(path.join(base, "journal.jsonl")); } catch {}
  if (data) {
    out.found = true;
    if (out.offset > data.length) out.offset = 0;
    // 最后一行可能还没写完，留到下次。
    let end = data.lastIndexOf(10) + 1;
    if (end < data.length && json(data.subarray(end).toString("utf8"))) end = data.length;
    const owners = new Map();
    if (end > out.offset) {
      for (const line of data.subarray(out.offset, end).toString("utf8").split("\n")) {
        const row = line && json(line);
        if (!row) continue;
        if (row.type === "started") owners.set(row.key, row.agentId);
        if (row.type !== "result") continue;
        const id = row.agentId || owners.get(row.key);
        const result = whole(row.result, 4000);
        if (safe(id) && result !== undefined) out.results[id] = result;
      }
      out.offset = end;
    }
  }
  for (const id of (query.prompts || []).slice(0, 300)) {
    const prompt = promptOf(base, id);
    if (prompt) out.prompts[id] = prompt;
  }
  if (query.total) {
    const saved = json(read(path.join(dir, "workflows", query.runId + ".json")));
    if (saved && saved.taskId === query.total) out.total = whole(saved.result, 50000);
  }
}
process.stdout.write(JSON.stringify(out));
`;
}
