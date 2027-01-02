// 子代理和动态工作流的卡片：标题行看状态和进度，展开看任务、经过和结论。
import { Bot, Circle, CircleCheck, CircleDashed, CircleMinus, CirclePause, CircleStop, CircleX, Hourglass, TriangleAlert, Users, Workflow, type IconNode } from "lucide";
import {
  activitySummary,
  agentDetail,
  duration,
  excerpt,
  shownState,
  STATE_LABEL,
  subagentDetail,
  subagentName,
  subagentPrompt,
  subagentReport,
  subagentTimeline,
  subagentUsage,
  teamSummary,
  usageText,
  workflowDetail,
  workflowPhases,
  workflowProgress,
  type ChatView,
  type PhaseView,
  type ShownState,
  type SubagentBlock,
  type TimelinePart,
  type WorkflowBlock,
} from "../core/chatGroups";
import { parseJson, plainText, taskActive, toolText, workflowName, workflowOf, type ChatWorkflow, type WorkflowAgent } from "../core/chatTasks";
import { activityView, counts, fold, present, step, type ActivityContext, type Part } from "./chatActivity";
import { h } from "./dom";
import { lucide } from "./lucideIcon";
import { renderMarkdown } from "./markdown";

const span = (className: string, text: string, title = ""): HTMLElement => h("span", { class: className, textContent: text, title });

const ICONS: Record<string, IconNode> = {
  completed: CircleCheck,
  done: CircleCheck,
  failed: CircleX,
  stopped: CircleStop,
  paused: CirclePause,
  waiting: Hourglass,
  queued: CircleDashed,
  pending: Circle,
  skipped: CircleMinus,
  unknown: CircleDashed,
};

function stateIcon(state: string, title = ""): HTMLElement {
  const icon = state === "running" ? h("span", { class: "spinner" }) : lucide(ICONS[state] ?? Circle);
  return h("span", { class: `task-icon ${state}`, title }, icon);
}

const tag = (text: string | undefined, title = ""): Part => !!text && span("task-tag", text, title);

/** 运行中的耗时由外面每秒刷新。 */
function elapsed(since: number): HTMLElement {
  const node = span("task-elapsed", duration(Date.now() - since));
  node.dataset.since = String(since);
  return node;
}

export function tickTasks(root: ParentNode): void {
  for (const node of root.querySelectorAll<HTMLElement>("[data-since]")) node.textContent = duration(Date.now() - Number(node.dataset.since));
}

function stats(usage: string, since?: number): Part {
  if (!usage && since === undefined) return undefined;
  return h("span", { class: "task-stats" }, usage && span("", usage), since !== undefined && elapsed(since));
}

const section = (title: string, ...body: Part[]): HTMLElement => h("div", { class: "task-section" }, h("div", { class: "task-heading", textContent: title }), ...present(body));

const alert = (tone: "danger" | "warning", text: string): HTMLElement => h("div", { class: `task-alert ${tone}` }, lucide(TriangleAlert), h("div", { textContent: text }));

/** 次要内容收成一行，行里带一句预览。 */
function aside(key: string, title: string, preview: string, context: ActivityContext, build: () => Part[], open = false): HTMLElement {
  return fold(key, "task-aside", context, [span("task-aside-title", title), !!preview && span("chat-label", preview)], build, open);
}

// ---- 结构化结果 ----

const LIST_PREVIEW = 8;

const scalar = (value: unknown): boolean => value === null || typeof value !== "object";
const empty = (value: unknown): boolean => value === null || value === undefined || value === "" || (typeof value === "object" && !Object.keys(value).length);

function valueView(value: unknown, cwd: string, depth: number): HTMLElement {
  if (typeof value === "string") return value.length > 80 || /[\n`*]/.test(value) ? renderMarkdown(value, cwd) : span("task-value", value);
  if (scalar(value)) return span("task-value", typeof value === "boolean" ? (value ? "是" : "否") : String(value));
  if (depth > 5) return h("pre", { class: "chat-output", textContent: JSON.stringify(value, null, 2) });
  if (Array.isArray(value)) {
    const row = (item: unknown) => h("li", {}, valueView(item, cwd, depth + 1));
    const list = h("ul", { class: value.every(scalar) ? "task-list" : "task-list cards" }, ...value.slice(0, LIST_PREVIEW).map(row));
    if (value.length <= LIST_PREVIEW) return list;
    const more = h("button", { type: "button", class: "task-more", textContent: `显示其余 ${value.length - LIST_PREVIEW} 项` });
    more.onclick = () => {
      list.append(...value.slice(LIST_PREVIEW).map(row));
      more.remove();
    };
    return h("div", {}, list, more);
  }
  const fields = Object.entries(value as Record<string, unknown>).filter(([, item]) => !empty(item));
  if (!fields.length) return span("task-value muted", "（空）");
  return h(
    "div",
    { class: "task-fields" },
    ...fields.map(([key, item]) =>
      h("div", { class: scalar(item) && String(item).length <= 80 ? "task-field inline" : "task-field" }, span("task-key", Array.isArray(item) ? `${key}（${item.length}）` : key), valueView(item, cwd, depth + 1)),
    ),
  );
}

/** 结论：Markdown 照常排版，JSON 排成字段和列表。 */
function resultView(text: string, cwd: string): HTMLElement {
  const data = parseJson(text);
  if (data !== undefined) return h("div", { class: "task-result" }, valueView(data, cwd, 0));
  if (/^\s*[[{]\s*["{]/.test(text)) return h("pre", { class: "chat-output", textContent: text });
  return h("div", { class: "task-result" }, renderMarkdown(text, cwd));
}

// ---- 子代理 ----

const KINDS: Record<string, string> = { "general-purpose": "", Explore: "探索", explore: "探索", Plan: "规划", fork: "分身" };

function timeline(parts: TimelinePart[], active: boolean, context: ActivityContext): Part[] {
  const inner = { ...context, turnLive: active };
  return parts.flatMap((part, index): Part[] => {
    if (part.type === "note") return [h("div", { class: "task-note" }, renderMarkdown(part.text, context.cwd))];
    if (part.type === "subagent") return [subagentView(part, context, true)];
    if (part.type === "workflow") return [workflowView(part, context)];
    if (!part.folded) return part.entries.map((entry) => step(entry, inner));
    return [activityView({ type: "activity", seq: part.seq, entries: part.entries }, active && index === parts.length - 1, inner)];
  });
}

function subagentLine(block: SubagentBlock, state: ShownState): string {
  const { item, entries } = block;
  if (taskActive(state)) return subagentDetail(item, entries, true);
  if (state === "failed" && item.task?.error) return excerpt(item.task.error);
  const report = subagentReport(item, entries);
  const hasSteps = entries.some((entry) => entry.item.type === "tool" && !entry.item.handback);
  if (report && state !== "stopped") return excerpt(report);
  if (hasSteps) return subagentDetail(item, entries, false);
  if (item.subagent?.resumed && item.description) return item.description;
  return state === "unknown" ? "在后台启动，没有记录结局" : STATE_LABEL[state];
}

function subagentBody(block: SubagentBlock, state: ShownState, context: ActivityContext): Part[] {
  const { item, entries, seq } = block;
  const sub = item.subagent ?? {};
  const active = taskActive(state);
  const prompt = subagentPrompt(item);
  const parts = subagentTimeline(block, active);
  const report = active && !sub.final ? undefined : subagentReport(item, entries);
  const error = item.task?.error ?? (state === "failed" && !report ? plainText(toolText(item)) : "");
  const facts = [sub.kind, sub.model, sub.name && sub.name !== subagentName(item) ? sub.name : ""].filter(Boolean).join(" · ");
  const body: Part[] = [
    !!facts && h("div", { class: "task-facts", textContent: facts }),
    !!prompt && aside(`p:${seq}`, sub.resumed ? "这次的要求" : "任务", excerpt(prompt), context, () => [h("div", { class: "task-prompt" }, renderMarkdown(prompt, context.cwd))], !parts.length && !report && !error),
    parts.length > 0 && section("执行过程", h("div", { class: "task-timeline" }, ...present(timeline(parts, active, context)))),
    !!error && alert("danger", error),
    !!sub.warning && alert("warning", sub.warning),
    !!report && section(state === "completed" ? "结论" : "最后的输出", resultView(report, context.cwd)),
  ];
  if (!prompt && !parts.length && !report && !error) body.push(h("div", { class: "task-facts", textContent: active ? "还没有可显示的步骤" : "没有记录执行过程" }));
  return body;
}

export function subagentView(block: SubagentBlock, context: ActivityContext, nested = false): HTMLElement {
  const { item, entries } = block;
  const state = shownState(item, entries, context);
  const active = taskActive(state);
  const kind = item.subagent?.kind;
  const line = subagentLine(block, state);
  const changes = active ? { added: 0, removed: 0 } : activitySummary(entries.map((entry) => entry.item), false);
  const since = active ? (item.task?.startedAt ?? item.at) : undefined;
  const head: Part[] = [
    stateIcon(state, STATE_LABEL[state]),
    span("task-name", subagentName(item), subagentName(item)),
    item.subagent?.resumed ? tag("继续", item.description) : tag(kind && (KINDS[kind] ?? kind)),
    span(state === "running" ? "chat-label task-line running" : `chat-label task-line ${state}`, line, line),
    ...counts(changes.added, changes.removed),
    (state === "failed" || state === "stopped") && line !== STATE_LABEL[state] && span(`task-state ${state}`, STATE_LABEL[state]),
    stats(subagentUsage(item, entries, !active), since),
  ];
  return fold(`g:${block.seq}`, nested ? "task-row" : "task-card task-row", context, head, () => subagentBody(block, state, context));
}

export function teamView(view: Extract<ChatView, { type: "team" }>, context: ActivityContext): HTMLElement {
  const states = view.members.map((member) => shownState(member.item, member.entries, context));
  const active = states.some(taskActive);
  const tokens = view.members.reduce((sum, member) => sum + (member.item.task?.tokens ?? 0), 0);
  const head: Part[] = [
    h("span", { class: "task-icon" }, lucide(Users)),
    span("task-name", `${view.members.length} 个子代理`),
    span("chat-label task-line", teamSummary(states)),
    stats(usageText({ tokens })),
  ];
  return fold(`t:${view.seq}`, "task-card task-team", context, head, () => view.members.map((member) => subagentView(member, context, true)), active || view.members.length <= 5);
}

// ---- 工作流 ----

const RETRY: Record<string, string> = { stalled: "长时间没有进展", throttled: "请求受限", "user-retry": "手动重试" };

const AGENT_LABEL: Record<WorkflowAgent["state"], string> = { queued: "排队中", running: "运行中", done: "已完成", failed: "失败", skipped: "已跳过", stopped: "已中断" };

function agentRow(agent: WorkflowAgent, seq: number, context: ActivityContext): HTMLElement {
  const running = agent.state === "running";
  const line = agentDetail(agent);
  const retried = (agent.attempt ?? 1) > 1;
  const reason = agent.retryReason ? (RETRY[agent.retryReason] ?? agent.retryReason) : "";
  const head: Part[] = [
    stateIcon(agent.state, AGENT_LABEL[agent.state]),
    span("task-name", agent.label, agent.label),
    agent.cached && tag("沿用", "沿用上一次运行的结果"),
    retried && tag(`第 ${agent.attempt} 次`, reason),
    span(running ? "chat-label task-line running" : `chat-label task-line ${agent.state}`, line, line),
    stats(usageText({ toolCalls: agent.toolCalls, tokens: agent.tokens, durationMs: running ? undefined : agent.durationMs }), running ? agent.startedAt : undefined),
  ];
  return fold(`w:${seq}:${agent.index}`, "task-row", context, head, () => {
    const facts = [AGENT_LABEL[agent.state], agent.model, retried && `第 ${agent.attempt} 次尝试${reason ? `（${reason}）` : ""}`, agent.activity && !running && agent.state !== "done" && `最后一步：${agent.activity}`];
    return [
      h("div", { class: "task-facts", textContent: facts.filter(Boolean).join(" · ") }),
      !!agent.error && agent.state !== "done" && alert(agent.state === "failed" ? "danger" : "warning", agent.error),
      !!agent.result && section("结果", resultView(agent.result, context.cwd)),
      !!agent.prompt && aside(`wp:${seq}:${agent.index}`, "任务", excerpt(agent.prompt), context, () => [h("div", { class: "task-prompt" }, renderMarkdown(agent.prompt!, context.cwd))], !agent.result),
    ];
  });
}

function phaseView(phase: PhaseView, seq: number, state: ShownState, context: ActivityContext): HTMLElement {
  if (!phase.title) return h("div", { class: "task-phase" }, ...phase.agents.map((agent) => agentRow(agent, seq, context)));
  const active = taskActive(state);
  const note = phase.agents.length ? `${phase.done}/${phase.agents.length}` : active ? "未开始" : state === "unknown" ? "" : "未执行";
  const head: Part[] = [
    stateIcon(phase.state),
    span("task-name", phase.title),
    span("chat-label task-line", phase.detail ?? "", phase.detail),
    !!note && span("task-stats", note),
  ];
  if (!phase.agents.length) return h("div", { class: "task-phase idle" }, ...present(head));
  // 运行中只展开正在跑和出了问题的阶段。
  const open = !active || phase.state === "running" || phase.state === "failed";
  return fold(`f:${seq}:${phase.index}`, "task-phase", context, head, () => phase.agents.map((agent) => agentRow(agent, seq, context)), open);
}

function progressBar(workflow: ChatWorkflow): HTMLElement | undefined {
  const { done, failed, total } = workflowProgress(workflow);
  if (!total) return undefined;
  const fill = (className: string, count: number) => {
    const node = h("span", { class: className });
    node.style.width = `${(count / total) * 100}%`;
    return node;
  };
  return h("div", { class: "task-bar" }, fill("done", done), fill("failed", failed));
}

function workflowBody(block: WorkflowBlock, workflow: ChatWorkflow, state: ShownState, context: ActivityContext): Part[] {
  const { item, seq } = block;
  const active = taskActive(state);
  const phases = workflowPhases(workflow, active);
  const error = item.task?.error ?? (state === "failed" ? plainText(toolText(item)) : "");
  const logs = workflow.logs ?? [];
  const facts = [
    ["运行编号", workflow.runId],
    ["接着运行", workflow.resumedFrom],
    ["脚本文件", workflow.scriptPath],
  ].filter((pair): pair is [string, string] => !!pair[1]);
  const extra = subagentTimeline(block, active);
  return [
    !!error && alert("danger", error),
    !!workflow.warning && alert("warning", workflow.warning),
    state === "unknown" &&
      h("div", {
        class: "task-facts",
        textContent: block.continued ? "这次运行的记录并入了后面继续运行的那一次。" : "这次运行的过程没有记录下来。在这段对话里继续发消息时，会尝试从虚拟机里补回。",
      }),
    phases.length > 0 && h("div", { class: "task-phases" }, ...phases.map((phase) => phaseView(phase, seq, state, context))),
    !phases.length && active && h("div", { class: "task-facts", textContent: item.task?.activity ?? "正在准备工作流…" }),
    extra.length > 0 && h("div", { class: "task-timeline" }, ...present(timeline(extra, active, context))),
    logs.length > 0 &&
      aside(`l:${seq}`, `日志（${logs.length}）`, logs.at(-1)!.split("\n")[0]!, context, () => [h("pre", { class: "chat-output", textContent: logs.join("\n") })]),
    !!workflow.result && aside(`r:${seq}`, "结果", excerpt(workflow.result), context, () => [resultView(workflow.result!, context.cwd)]),
    (facts.length > 0 || !!workflow.script || !!workflow.args) &&
      aside(`i:${seq}`, "脚本与详情", "", context, () => [
        facts.length > 0 && h("div", { class: "task-fields" }, ...facts.map(([key, value]) => h("div", { class: "task-field inline" }, span("task-key", key), span("task-value", value)))),
        !!workflow.args && h("pre", { class: "chat-input", textContent: workflow.args }),
        !!workflow.script && h("pre", { class: "chat-input", textContent: workflow.script }),
      ]),
  ];
}

export function workflowView(block: WorkflowBlock, context: ActivityContext): HTMLElement {
  const { item } = block;
  const workflow = workflowOf(item) ?? { phases: [], agents: [] };
  const state = shownState(item, block.entries, context);
  const active = taskActive(state);
  const name = workflowName(workflow);
  const line = workflowDetail(item, workflow, state, block.continued);
  const task = item.task;
  const sum = (pick: (agent: WorkflowAgent) => number | undefined) => workflow.agents.reduce((total, agent) => total + (pick(agent) ?? 0), 0);
  const usage = usageText({
    toolCalls: task?.toolCalls || sum((agent) => agent.toolCalls),
    tokens: task?.tokens || sum((agent) => agent.tokens),
    durationMs: active ? undefined : task?.durationMs,
  });
  const head: Part[] = [
    h("span", { class: "task-icon brand" }, lucide(Workflow)),
    h(
      "span",
      { class: "task-titles" },
      h("span", { class: "task-title-row" }, span("task-name", name, name), tag("工作流"), ...present([!!workflow.resumedFrom && tag("继续运行", `从 ${workflow.resumedFrom} 接着运行`)])),
      !!workflow.description && workflow.description !== name && h("span", { class: "task-desc", textContent: workflow.description, title: workflow.description }),
      h("span", { class: "task-title-row" }, stateIcon(state), span(state === "running" ? "chat-label running" : `chat-label task-line ${state}`, line)),
    ),
    stats(usage, active ? (task?.startedAt ?? item.at) : undefined),
  ];
  const card = fold(`g:${block.seq}`, "task-workflow", context, head, () => workflowBody(block, workflow, state, context), active);
  const bar = progressBar(workflow);
  if (bar) card.firstElementChild!.after(bar);
  return h("div", { class: "task-card" }, card);
}

/** 输入框上方：还在运行的任务，点一下跳过去。 */
export function taskStrip(tasks: { seq: number; workflow: boolean; name: string; detail: string }[], reveal: (seq: number) => void): HTMLElement[] {
  const shown = tasks.length > 3 ? tasks.slice(0, 2) : tasks;
  const chip = (seq: number, icon: IconNode, name: string, detail: string) =>
    h(
      "button",
      { type: "button", class: "task-chip", title: `${name}\n${detail}`, onclick: () => reveal(seq) },
      h("span", { class: "spinner" }),
      lucide(icon),
      span("task-name", name),
      span("chat-label", detail),
    );
  const chips = shown.map((task) => chip(task.seq, task.workflow ? Workflow : Bot, task.name, task.detail));
  if (tasks.length > shown.length) chips.push(chip(tasks[shown.length]!.seq, Users, `另有 ${tasks.length - shown.length} 个`, "正在运行"));
  return chips;
}
