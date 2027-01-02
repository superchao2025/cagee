// 子代理和 Claude 动态工作流的数据：运行状态、用量、工作流的阶段和代理。界面和主进程共用，不依赖 Node。
import type { ChatItem } from "./chats";

type ChatTool = Extract<ChatItem, { type: "tool" }>;

export type TaskState = "running" | "waiting" | "paused" | "completed" | "failed" | "stopped";

/** 子代理或工作流这一次运行。发起它的调用可能早就返回了，状态以这里为准。 */
export interface ChatTask {
  /** Claude 的任务 ID，子代理的就是 agentId。 */
  id?: string;
  /** 同一个任务每次运行的编号，按字符串排序就是先后。 */
  run?: string;
  state: TaskState;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  tokens?: number;
  toolCalls?: number;
  /** 工具自己报的当前动作。 */
  activity?: string;
  error?: string;
}

export interface WorkflowPhase {
  index: number;
  title: string;
  detail?: string;
}

export type WorkflowAgentState = "queued" | "running" | "done" | "failed" | "skipped" | "stopped";

export interface WorkflowAgent {
  index: number;
  id?: string;
  label: string;
  phase?: number;
  state: WorkflowAgentState;
  model?: string;
  startedAt?: number;
  durationMs?: number;
  tokens?: number;
  toolCalls?: number;
  /** 最近一次工具调用。 */
  activity?: string;
  attempt?: number;
  retryReason?: string;
  /** 沿用了上一次运行的结果。 */
  cached?: boolean;
  blocked?: boolean;
  prompt?: string;
  result?: string;
  /** 全文另存时的编号；这时 prompt、result 只留开头一小段。 */
  promptRef?: string;
  resultRef?: string;
  /** 从全文取出的一句话摘要。 */
  resultBrief?: string;
  error?: string;
}

/** 另存全文后留在条目里的部分。 */
export type StoredText = { text: string; ref?: string; brief?: string };

export interface ChatWorkflow {
  name?: string;
  description?: string;
  runId?: string;
  /** 从哪次运行接着跑。 */
  resumedFrom?: string;
  script?: string;
  scriptPath?: string;
  /** 虚拟机里这次运行的记录目录。 */
  transcriptDir?: string;
  args?: string;
  warning?: string;
  phases: WorkflowPhase[];
  agents: WorkflowAgent[];
  logs?: string[];
  /** 脚本的返回值，字符串或 JSON。 */
  result?: string;
  resultRef?: string;
  resultBrief?: string;
  /** 已经读过虚拟机里保存的运行记录。 */
  saved?: boolean;
  /** 已经补过各代理和总结果的全文。 */
  full?: boolean;
}

export type Fields = Record<string, unknown>;

export const fieldsOf = (value: unknown): Fields => (value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {});
export const textOf = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);
export const numberOf = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

export const clipText = (text: string, limit: number): string => (text.length > limit ? `${text.slice(0, limit)}\n…（内容过长，已截断）` : text);

/** 去掉值为 undefined 的字段，展开时不会盖掉原有的值。 */
export function defined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<T>;
}

export const taskActive = (state: string | undefined): boolean => state === "running" || state === "waiting" || state === "paused";

export const SCRIPT_LIMIT = 40_000;
export const RESULT_LIMIT = 60_000;
const AGENT_TEXT_LIMIT = 6_000;
const AGENT_LIMIT = 300;
const LOG_LIMIT = 100;

const short = (value: unknown, limit: number): string | undefined => {
  const text = textOf(value);
  return text && clipText(text, limit);
};

/** 返回值存成文本；太大时把里面的长字符串截短，保持 JSON 完整。 */
export function resultText(value: unknown, limit = RESULT_LIMIT): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return short(value, limit);
  let text = JSON.stringify(value);
  for (const [chars, count] of [
    [4_000, 100],
    [1_000, 50],
    [300, 20],
    [100, 8],
  ] as const) {
    if (text.length <= limit) break;
    text = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "string" && item.length > chars) return `${item.slice(0, chars)}…`;
      return Array.isArray(item) && item.length > count ? [...item.slice(0, count), `…另有 ${item.length - count} 项`] : item;
    });
  }
  return clipText(text, limit);
}

export function parseJson(text: string | undefined): unknown {
  const body = text?.trim();
  if (!body || (body[0] !== "{" && body[0] !== "[")) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" };

/** 读出被截断的 JSON 里还在的部分；不像 JSON 时返回 undefined。 */
export function parseCutJson(text: string | undefined): unknown {
  const source = text?.trim().replace(/\s*…(（内容过长，已截断）)?$/, "");
  if (!source || !/^(\{\s*"|\[\s*["{[])/.test(source)) return undefined;
  let at = 0;
  const END = Symbol();
  const space = () => {
    while (at < source.length && /\s/.test(source[at]!)) at++;
  };
  const fail = (): never => {
    throw new Error("json");
  };
  const string = (): [string, boolean] => {
    let out = "";
    at++;
    while (at < source.length) {
      const char = source[at++]!;
      if (char === '"') return [out, true];
      if (char !== "\\") {
        out += char;
        continue;
      }
      const code = source[at++];
      if (code === undefined) break;
      if (code === "u") {
        const hex = source.slice(at, at + 4);
        if (hex.length < 4) {
          at = source.length;
          break;
        }
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail();
        out += String.fromCharCode(parseInt(hex, 16));
        at += 4;
      } else out += ESCAPES[code] ?? code;
    }
    return [out, false];
  };
  const value = (depth: number): unknown => {
    space();
    if (at >= source.length) return END;
    if (depth > 50) fail();
    const char = source[at]!;
    if (char === '"') {
      const [out, closed] = string();
      return closed ? out : out ? `${out}…` : END;
    }
    if (char === "{" || char === "[") {
      at++;
      const close = char === "{" ? "}" : "]";
      const list: unknown[] = [];
      const fields: Fields = {};
      const out = char === "{" ? fields : list;
      space();
      if (source[at] === close) {
        at++;
        return out;
      }
      for (;;) {
        space();
        if (at >= source.length) return out;
        let key = "";
        if (char === "{") {
          if (source[at] !== '"') fail();
          const [name, closed] = string();
          if (!closed) return out;
          key = name;
          space();
          if (at >= source.length) return out;
          if (source[at++] !== ":") fail();
        }
        const item = value(depth + 1);
        if (item === END) return out;
        if (char === "{") Object.defineProperty(fields, key, { value: item, enumerable: true, configurable: true, writable: true });
        else list.push(item);
        space();
        if (at >= source.length) return out;
        const next = source[at++];
        if (next === close) return out;
        if (next !== ",") fail();
      }
    }
    const word = /^[^,\]}\s]*/.exec(source.slice(at, at + 400))![0];
    at += word.length;
    if (at >= source.length) return END;
    try {
      return JSON.parse(word);
    } catch {
      return fail();
    }
  };
  try {
    const out = value(0);
    space();
    return at >= source.length && out !== END ? out : undefined;
  } catch {
    return undefined;
  }
}

/** 从可能被截断的 JSON 文本里取一个字符串字段。 */
export function jsonField(text: string | undefined, key: string): string | undefined {
  if (!text?.trimStart().startsWith("{")) return undefined;
  const cut = "\n…（内容过长，已截断）";
  const clipped = text.endsWith(cut);
  const match = new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)("?)`).exec(clipped ? text.slice(0, -cut.length) : text);
  if (!match) return undefined;
  // 截断处可能只剩半个转义。
  const raw = match[1]!.replace(/(^|[^\\])((?:\\\\)*)\\u[0-9a-fA-F]{0,3}$/, "$1$2");
  try {
    const value = textOf(JSON.parse(`"${raw}"`));
    return value && clipped && !match[2] ? value + cut : value;
  } catch {
    return undefined;
  }
}

// ---- 工作流脚本 ----

const literal = (key: string) => new RegExp(`(?:^|[\\s{,])["']?${key}["']?\\s*:\\s*(["'\`])((?:\\\\[^]|(?!\\1)[^\\\\])*)\\1`);

const unescape = (text: string) => text.replace(/\\(n|t|.)/g, (_, char: string) => (char === "n" ? "\n" : char === "t" ? "\t" : char));

const literalOf = (source: string, key: string): string | undefined => {
  const match = literal(key).exec(source);
  return match ? textOf(unescape(match[2]!)) : undefined;
};

/** 从 open 处的括号找到配对的位置，跳过字符串；找不到时取到末尾。 */
function enclosed(source: string, open: number): string {
  let depth = 0;
  let quote = "";
  for (let i = open; i < source.length; i++) {
    const char = source[i]!;
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "{" || char === "[") depth++;
    else if ((char === "}" || char === "]") && --depth === 0) return source.slice(open + 1, i);
  }
  return source.slice(open + 1);
}

/** 读脚本开头 `export const meta = { name, description, phases }` 里的字面量。 */
export function scriptMeta(script: string): Pick<ChatWorkflow, "name" | "description" | "phases"> {
  const head = /export\s+const\s+meta\s*=\s*\{/.exec(script);
  if (!head) return { phases: [] };
  const meta = enclosed(script, head.index + head[0].length - 1);
  const list = /["']?phases["']?\s*:\s*\[/.exec(meta);
  const inner = list ? enclosed(meta, list.index + list[0].length - 1) : "";
  const outer = list ? meta.slice(0, list.index) + meta.slice(list.index + list[0].length + inner.length + 1) : meta;
  const phases: WorkflowPhase[] = [];
  for (let i = inner.indexOf("{"); i >= 0; i = inner.indexOf("{", i)) {
    const body = enclosed(inner, i);
    const title = literalOf(body, "title");
    if (title) phases.push({ index: phases.length + 1, title, ...defined({ detail: literalOf(body, "detail") }) });
    i += body.length + 2;
  }
  return { ...defined({ name: literalOf(outer, "name"), description: literalOf(outer, "description") }), phases };
}

function scriptName(file: string | undefined): string | undefined {
  const base = file?.slice(file.lastIndexOf("/") + 1);
  return base ? textOf(base.replace(/(-wf_[\w-]+)?(\.workflow)?\.[cm]?js$/, "")) : undefined;
}

export function workflowInput(previous: ChatWorkflow | undefined, input: Fields): ChatWorkflow {
  const script = textOf(input.script);
  const meta = script ? scriptMeta(script) : { phases: [] };
  const scriptPath = textOf(input.scriptPath);
  const args = input.args === undefined || input.args === null ? undefined : JSON.stringify(input.args, null, 2);
  return {
    agents: [],
    ...previous,
    ...defined({
      name: meta.name ?? textOf(input.name) ?? textOf(input.title) ?? previous?.name ?? scriptName(scriptPath),
      description: short(meta.description ?? input.description, 500),
      script: script && clipText(script, SCRIPT_LIMIT),
      scriptPath,
      resumedFrom: textOf(input.resumeFromRunId),
      args: args && clipText(args, 4_000),
    }),
    phases: previous?.agents.length || !meta.phases.length ? (previous?.phases ?? []) : meta.phases,
  };
}

/** 启动结果的文字里带着任务 ID、说明和路径。 */
export function workflowLaunch(text: string): Fields {
  const line = (label: string) => new RegExp(`^${label}: (.+)$`, "m").exec(text)?.[1]?.trim();
  const taskId = /Workflow launched in background\.?\s*Task ID:\s*([\w-]+)/.exec(text)?.[1];
  if (!taskId) return {};
  return defined({ taskId, summary: line("Summary"), transcriptDir: line("Transcript dir"), scriptPath: line("Script file"), runId: line("Run ID") });
}

export function workflowLaunched(previous: ChatWorkflow, output: Fields): ChatWorkflow {
  return {
    ...previous,
    ...defined({
      name: textOf(output.workflowName),
      description: short(output.summary, 500),
      runId: textOf(output.runId),
      transcriptDir: textOf(output.transcriptDir),
      scriptPath: textOf(output.scriptPath),
      warning: short(output.warning, 1_000),
    }),
  };
}

// ---- 工作流进度 ----

function agentState(row: Fields): WorkflowAgentState | undefined {
  if (row.state === "done") return "done";
  if (row.state === "error") return row.skipped === true ? "skipped" : row.endedWithRun ? "stopped" : "failed";
  if (row.state === "progress") return "running";
  if (row.state === "start") return numberOf(row.queuedAt) !== undefined && numberOf(row.startedAt) === undefined ? "queued" : "running";
  return undefined;
}

const toolActivity = (name: unknown, summary: unknown): string | undefined => {
  const tool = textOf(name);
  if (!tool) return undefined;
  if (tool === "StructuredOutput") return "整理结果";
  const detail = textOf(summary)?.split("\n")[0];
  return (detail ? `${tool} ${detail}` : tool).slice(0, 200);
};

function storedOf(ref: unknown, brief: unknown, text: unknown): StoredText | undefined {
  const id = textOf(ref);
  return id ? { text: textOf(text) ?? "", ref: id, ...defined({ brief: textOf(brief) }) } : undefined;
}

/** 合并 workflow_progress 里的阶段和代理，按编号覆盖。认不出的行忽略。 */
export function mergeProgress(workflow: ChatWorkflow, rows: unknown): ChatWorkflow {
  if (!Array.isArray(rows) || !rows.length) return workflow;
  const phases = new Map(workflow.phases.map((phase) => [phase.index, phase]));
  const agents = new Map(workflow.agents.map((agent) => [agent.index, agent]));
  const logs = [...(workflow.logs ?? [])];
  for (const raw of rows) {
    const row = fieldsOf(raw);
    const index = numberOf(row.index);
    if (row.type === "workflow_log") {
      const message = short(row.message ?? row.text, 1_000);
      if (message && !logs.includes(message)) logs.push(message);
      continue;
    }
    if (index === undefined) continue;
    if (row.type === "workflow_phase") {
      const title = textOf(row.title);
      if (!title) continue;
      const detail = textOf(row.detail) ?? workflow.phases.find((phase) => phase.title === title)?.detail;
      phases.set(index, { index, title, ...defined({ detail }) });
    } else if (row.type === "workflow_agent") {
      const state = agentState(row);
      const before = agents.get(index);
      if (!state || (!before && agents.size >= AGENT_LIMIT)) continue;
      const phase = numberOf(row.phaseIndex);
      const phaseTitle = textOf(row.phaseTitle);
      if (phase !== undefined && phaseTitle && !phases.has(phase)) phases.set(phase, { index: phase, title: phaseTitle });
      const attempt = numberOf(row.attempt);
      // 重试时清掉上一次的进度和错误。
      const kept = before && attempt !== undefined && attempt !== (before.attempt ?? 1) ? defined({ prompt: before.prompt, model: before.model }) : before;
      const id = textOf(row.agentId);
      // 已经拿到全文的，后续进度里的预览不再覆盖。
      const same: Partial<WorkflowAgent> | undefined = kept && (!id || !before?.id || id === before.id) ? kept : kept && defined({ model: kept.model });
      const stored = storedOf(row.resultRef, row.resultBrief, row.result) ?? (same?.resultRef && state === "done" ? storedOf(same.resultRef, same.resultBrief, same.result) : undefined);
      const prompt = storedOf(row.promptRef, undefined, row.prompt) ?? storedOf(same?.promptRef, undefined, same?.prompt);
      const result = stored ? stored.text : resultText(row.resultPreview ?? row.result, AGENT_TEXT_LIMIT);
      const { resultRef: _ref, resultBrief: _brief, ...rest } = same ?? ({} as Partial<WorkflowAgent>);
      agents.set(index, {
        ...rest,
        index,
        label: textOf(row.label)?.slice(0, 120) ?? before?.label ?? `代理 ${index}`,
        state,
        ...defined({
          id,
          phase,
          model: textOf(row.model),
          startedAt: numberOf(row.startedAt),
          durationMs: numberOf(row.durationMs),
          tokens: numberOf(row.tokens),
          toolCalls: numberOf(row.toolCalls),
          activity: toolActivity(row.lastToolName, row.lastToolSummary),
          attempt,
          retryReason: textOf(row.lastAttemptReason),
          prompt: prompt?.text ?? short(row.prompt, AGENT_TEXT_LIMIT) ?? (same?.prompt && same.prompt.length > (textOf(row.promptPreview)?.length ?? 0) ? same.prompt : short(row.promptPreview, AGENT_TEXT_LIMIT)),
          promptRef: prompt?.ref,
          // 运行记录里的完整结果不被预览盖掉。
          result: !stored && same?.result && result && same.result.length > result.length && state === same.state ? same.result : result,
          resultRef: stored?.ref,
          resultBrief: stored?.brief,
          error: short(row.error, 2_000),
        }),
        cached: row.cached === true || undefined,
        blocked: row.blocked === true || undefined,
      });
    }
  }
  const sorted = <T extends { index: number }>(map: Map<number, T>) => [...map.values()].sort((a, b) => a.index - b.index);
  return { ...workflow, phases: sorted(phases), agents: sorted(agents), ...(logs.length ? { logs: logs.slice(-LOG_LIMIT) } : {}) };
}

/** 两次完整进度之间只报各代理的调用次数。 */
export function mergeToolCalls(workflow: ChatWorkflow, rows: unknown): ChatWorkflow {
  if (!Array.isArray(rows) || !rows.length) return workflow;
  const counts = new Map(rows.map((raw) => [numberOf(fieldsOf(raw).index), numberOf(fieldsOf(raw).toolCalls)]));
  return { ...workflow, agents: workflow.agents.map((agent) => ({ ...agent, ...defined({ toolCalls: counts.get(agent.index) }) })) };
}

/** 运行结束后，还没跑完的代理算中断。 */
export function closeWorkflow(workflow: ChatWorkflow): ChatWorkflow {
  if (!workflow.agents.some((agent) => agent.state === "running" || agent.state === "queued")) return workflow;
  return {
    ...workflow,
    agents: workflow.agents.map((agent) => (agent.state === "running" || agent.state === "queued" ? { ...agent, state: "stopped" as const } : agent)),
  };
}

/** 虚拟机里保存的一次运行（<会话>/workflows/<runId>.json，或由 journal 还原）。 */
export function mergeSavedRun(workflow: ChatWorkflow, task: ChatTask | undefined, saved: Fields): { workflow: ChatWorkflow; task: ChatTask } {
  const declared = Array.isArray(saved.phases)
    ? saved.phases.flatMap((raw, i): WorkflowPhase[] => {
        const title = textOf(fieldsOf(raw).title);
        return title ? [{ index: i + 1, title, ...defined({ detail: textOf(fieldsOf(raw).detail) }) }] : [];
      })
    : [];
  const script = textOf(saved.script);
  const base = workflowInput(workflow, { script });
  let rows = Array.isArray(saved.workflowProgress) ? saved.workflowProgress : [];
  if (saved.status === "interrupted" && base.phases.length) {
    // journal 里只有跑到的阶段，按脚本声明的顺序排回去。
    const phases = [...base.phases];
    rows = rows.flatMap((raw): Fields[] => {
      const row = fieldsOf(raw);
      if (row.type !== "workflow_agent") return [];
      const title = textOf(row.phaseTitle);
      if (!title) return [row];
      let phase = phases.find((item) => item.title === title);
      if (!phase) phases.push((phase = { index: Math.max(0, ...phases.map((item) => item.index)) + 1, title }));
      return [{ ...row, phaseIndex: phase.index }];
    });
    base.phases = phases;
  }
  const reported = rows.some((row) => fieldsOf(row).type === "workflow_phase");
  // 运行中已经补上的全文接着用。
  const earlier = new Map(base.agents.flatMap((agent) => (agent.id ? [[agent.id, agent] as const] : [])));
  rows = rows.map((raw) => {
    const row = fieldsOf(raw);
    const old = row.type === "workflow_agent" ? earlier.get(textOf(row.agentId) ?? "") : undefined;
    if (!old) return raw;
    return {
      ...row,
      ...(old.promptRef && !row.promptRef ? { prompt: old.prompt, promptRef: old.promptRef } : {}),
      ...(old.resultRef && !row.resultRef && row.state === "done" ? { result: old.result, resultRef: old.resultRef, resultBrief: old.resultBrief } : {}),
    };
  });
  let next = mergeProgress(
    { ...base, phases: reported ? (declared.length ? declared : base.phases) : base.phases.length ? base.phases : declared, agents: rows.length ? [] : base.agents },
    rows,
  );
  if (reported) {
    const known = new Set(rows.flatMap((row) => (fieldsOf(row).type === "workflow_phase" ? [numberOf(fieldsOf(row).index)] : [])));
    next = { ...next, phases: next.phases.filter((phase) => known.has(phase.index) || next.agents.some((agent) => agent.phase === phase.index)) };
  }
  const logs = Array.isArray(saved.logs) ? saved.logs.flatMap((line) => short(line, 1_000) ?? []).slice(-LOG_LIMIT) : [];
  next = {
    ...closeWorkflow(next),
    ...defined({
      name: textOf(saved.workflowName),
      description: short(saved.summary, 500),
      runId: textOf(saved.runId),
      scriptPath: workflow.scriptPath ?? textOf(saved.scriptPath),
      result: resultText(saved.result),
      resultRef: textOf(saved.resultRef),
      resultBrief: textOf(saved.resultBrief),
      full: saved.full === true || undefined,
      logs: logs.length ? logs : undefined,
    }),
    saved: true,
  };
  const status = saved.status;
  const ended: TaskState = status === "completed" ? "completed" : status === "failed" || status === "error" ? "failed" : "stopped";
  const state = task && !taskActive(task.state) && status === "interrupted" ? task.state : ended;
  const startedAt = numberOf(saved.startTime) ?? task?.startedAt;
  const durationMs = numberOf(saved.durationMs) ?? task?.durationMs;
  return {
    workflow: next,
    task: {
      ...task,
      state,
      activity: undefined,
      ...defined({
        id: textOf(saved.taskId),
        startedAt,
        durationMs,
        endedAt: startedAt !== undefined && durationMs !== undefined ? startedAt + durationMs : undefined,
        tokens: numberOf(saved.totalTokens),
        toolCalls: numberOf(saved.totalToolCalls),
        error: short(saved.error, 2_000),
      }),
    },
  };
}

/** 一个代理的全文；没有的字段不动。 */
export interface AgentTexts {
  prompt?: StoredText;
  result?: StoredText;
}

/** 把全文（或它的引用）填进工作流。返回值没变时还是原对象。 */
export function fillTexts(workflow: ChatWorkflow, texts: Map<string, AgentTexts>, total?: StoredText): ChatWorkflow {
  let changed = false;
  const agents = workflow.agents.map((agent) => {
    const found = agent.id ? texts.get(agent.id) : undefined;
    if (!found) return agent;
    const next = { ...agent };
    if (found.prompt && !agent.promptRef && (found.prompt.ref || found.prompt.text !== agent.prompt)) {
      next.prompt = found.prompt.text;
      if (found.prompt.ref) next.promptRef = found.prompt.ref;
      changed = true;
    }
    if (found.result && agent.state === "done" && !agent.resultRef && (found.result.ref || found.result.text !== agent.result)) {
      next.result = found.result.text;
      if (found.result.ref) Object.assign(next, defined({ resultRef: found.result.ref, resultBrief: found.result.brief }));
      changed = true;
    }
    return next;
  });
  if (!changed && !total) return workflow;
  return { ...workflow, agents, ...(total ? { result: total.text, ...defined({ resultRef: total.ref, resultBrief: total.brief }) } : {}) };
}

// ---- 文本 ----

export const toolText = (item: Pick<ChatTool, "content" | "output">): string =>
  item.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n") || (item.output ?? "");

/** 去掉适配器包在外面的代码块和 <tool_use_error>。 */
export function plainText(text: string): string {
  return text
    .trim()
    .replace(/^```[\w-]*\n([\s\S]*?)\n?```$/, "$1")
    .replace(/^<tool_use_error>([\s\S]*?)<\/tool_use_error>$/, "$1")
    .trim();
}

/** 后台启动的子代理，调用结果只是一段给模型看的说明。 */
export const isAsyncLaunch = (text: string): boolean => /^\W*(?:Async agent launched|Agent \S* ?launched in (?:the )?background)/i.test(text.trim());

export const launchedAgent = (text: string): string | undefined => /\bagentId: ([\w-]+)/.exec(text)?.[1];

/** 结论已经由 SubagentHandback 交回，这里只是指路。 */
export const isHandbackPointer = (text: string): boolean => /^This agent's report was delivered/i.test(text.trim());

/** 去掉写给模型看的外壳。 */
export function cleanReport(text: string): string {
  let body = text.replace(/^\s*<tools-used-before-summary>[^\n]*<\/tools-used-before-summary>\s*/, "");
  const frame = /\[Subagent hand-back\][^\n]*The report follows:\n/.exec(body);
  if (frame) {
    const dedent = (part: string) => part.replace(/^ {2}/gm, "");
    body = [dedent(body.slice(0, frame.index)).trim(), dedent(body.slice(frame.index + frame[0].length)).trim()].filter(Boolean).join("\n\n");
  }
  return body
    .replace(/\s*<usage>[\s\S]*<\/usage>\s*$/, "")
    .replace(/\s*\nagentId: [\w-]+ \([^)\n]*\)\s*$/, "")
    .trim();
}

// ---- 旧记录 ----

const derived = new WeakMap<ChatTool, ChatWorkflow>();

/** 这条调用发起的工作流；早先存下的记录只有原始输入输出，从里面还原。 */
export function workflowOf(item: ChatTool): ChatWorkflow | undefined {
  if (item.workflow) return item.workflow;
  if (item.agent !== "claude" || item.title !== "Workflow" || item.subagent) return undefined;
  let found = derived.get(item);
  if (!found) {
    const input = Object.fromEntries(["script", "scriptPath", "name", "title", "description", "resumeFromRunId"].map((key) => [key, jsonField(item.input, key)]));
    found = workflowLaunched(workflowInput(undefined, input), workflowLaunch(plainText(toolText(item))));
    derived.set(item, found);
  }
  return found;
}

export const workflowName = (workflow: ChatWorkflow): string => workflow.name ?? workflow.description ?? "未命名工作流";
