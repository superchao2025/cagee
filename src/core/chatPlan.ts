// 对话的 Agent / Plan 模式：各工具用不同的选项表示，这里统一成一个开关，并整理计划审批和提问。
// 界面和主进程共用，不碰 DOM 和 Node。
import type { ChatEntry, ChatItem, ChatPlanEntry } from "./chats";
import { clipText, defined, fieldsOf, numberOf, textOf, type Fields } from "./chatTasks";

interface Choice {
  value: string;
  name: string;
  description?: string;
}

interface Option {
  id: string;
  name: string;
  category?: string;
  value: string;
  choices: Choice[];
}

interface Setup {
  modes?: { current: string; available: Choice[] };
  options: Option[];
  /** 进入 Plan 之前的权限模式，切回 Agent 时恢复。 */
  resume?: string;
}

/** 与 chatOptions 的 MODE 一致，表示旧式的 modes。 */
const LEGACY_MODE = "__mode";
const PLAN = "plan";
const PLAN_LIMIT = 100_000;

export type WorkMode = "agent" | "plan" | "ask";

export const WORK_MODES: Record<WorkMode, { label: string; hint: string }> = {
  agent: { label: "Agent", hint: "直接动手，可以改文件、执行命令" },
  plan: { label: "Plan", hint: "先调研并给出计划，你确认后再执行" },
  ask: { label: "Ask", hint: "只回答问题，不改文件、不执行命令" },
};

export const isCollaboration = (option: { id: string; category?: string }): boolean =>
  option.category === "collaboration_mode" || option.id === "collaboration_mode";

export interface ModeSwitch {
  /** 承载这个开关的配置项。 */
  id: string;
  current: WorkMode;
  /** 各档对应的配置值。 */
  values: { mode: WorkMode; value: string }[];
  /** 这一项只管工作模式，设置里不用再列。 */
  exclusive: boolean;
  /** 和权限模式合在一项里时，其余的权限模式。 */
  permissions: Choice[];
  /** 当前或退出 Plan 后的权限模式。 */
  agent: string;
}

/** 承载工作模式的配置项：Codex 的协作模式，或者带 plan 的模式列表。 */
function carrier(setup: Setup): Option | undefined {
  const hasPlan = (option: Option | undefined): option is Option =>
    !!option && option.choices.some((item) => item.value === PLAN) && option.choices.length > 1;
  const collaboration = setup.options.find(isCollaboration);
  if (hasPlan(collaboration)) return collaboration;
  const mode = setup.options.find((item) => item.category === "mode");
  if (mode) return hasPlan(mode) ? mode : undefined;
  const legacy = setup.modes && { id: LEGACY_MODE, name: "Mode", category: "mode", value: setup.modes.current, choices: setup.modes.available };
  return hasPlan(legacy) ? legacy : undefined;
}

export const inPlanMode = (setup: Setup): boolean => carrier(setup)?.value === PLAN;

/** 进入 Plan 时要记住的权限模式：之前正在用的那一档。不在 Plan 或与权限无关时返回 undefined。 */
export function resumeOf(now: Setup, before?: Setup): string | undefined {
  const option = carrier(now);
  if (option?.value !== PLAN || !before || modeSwitch(now)?.exclusive) return undefined;
  const earlier = carrier(before);
  const value = earlier && earlier.value !== PLAN ? earlier.value : before.resume;
  return value && option.choices.some((item) => item.value === value) ? value : undefined;
}

export function modeSwitch(setup: Setup): ModeSwitch | undefined {
  const option = carrier(setup);
  if (!option) return undefined;
  const others = option.choices.filter((item) => item.value !== PLAN);
  const has = (value: string | undefined): value is string => !!value && others.some((item) => item.value === value);
  const planning = option.value === PLAN;
  // Grok 的 Agent 档叫 default；只有 default 和 plan 时也可能是权限模式，带 ask 才算工作模式。
  const simple =
    isCollaboration(option) ||
    others.every((item) => item.value === "agent" || item.value === "ask") ||
    (has("ask") && others.every((item) => item.value === "default" || item.value === "ask"));
  if (simple) {
    const agent = (others.find((item) => item.value === "agent" || item.value === "default") ?? others[0]!).value;
    const ask = has("ask") && agent !== "ask";
    return {
      id: option.id,
      current: planning ? "plan" : ask && option.value === "ask" ? "ask" : "agent",
      values: [{ mode: "agent", value: agent }, { mode: "plan", value: PLAN }, ...(ask ? [{ mode: "ask" as const, value: "ask" }] : [])],
      exclusive: true,
      permissions: [],
      agent,
    };
  }
  // 不知道之前用的是哪一档时取默认的全部放行。
  const agent = !planning ? option.value : has(setup.resume) ? setup.resume : has("bypassPermissions") ? "bypassPermissions" : has("default") ? "default" : others[0]!.value;
  return {
    id: option.id,
    current: planning ? "plan" : "agent",
    values: [{ mode: "agent", value: agent }, { mode: "plan", value: PLAN }],
    exclusive: false,
    permissions: others,
    agent,
  };
}

export const modeValue = (found: ModeSwitch, mode: WorkMode): string | undefined => found.values.find((item) => item.mode === mode)?.value;

/** Shift+Tab 切到的下一档。 */
export function nextMode(found: ModeSwitch): string {
  const at = found.values.findIndex((item) => item.mode === found.current);
  return found.values[(at + 1) % found.values.length]!.value;
}

// ---- 计划 ----

export interface ChatProposal {
  title?: string;
  overview?: string;
  /** Markdown 正文。 */
  text: string;
  todos?: (ChatPlanEntry & { id?: string; phase?: string })[];
  /** approved：同意执行；declined：留在 Plan 模式继续修改。没有表示还没决定。 */
  decision?: "approved" | "declined";
  /** Grok 把计划存在虚拟机的文件里，之后直接改这个文件。 */
  file?: { uri: string; content: string };
}

/** Codex 先流式给出计划，再用带这个前缀的调用请用户确认。 */
export const CODEX_PLAN = "plan-review:";
const UNTITLED = "执行计划";

export const hasProposal = (proposal: ChatProposal | undefined): proposal is ChatProposal =>
  !!proposal && (!!proposal.text.trim() || !!proposal.todos?.length);

/** 计划的标题：工具给的名字，或者正文开头的一级标题。 */
export function proposalTitle(proposal: ChatProposal): string {
  return proposal.title?.trim() || /^#\s+(.+)$/m.exec(proposal.text.trimStart().split("\n")[0] ?? "")?.[1]?.trim() || UNTITLED;
}

/** 标题已经显示在卡片头上，正文开头同样的标题去掉。 */
export function proposalBody(proposal: ChatProposal): string {
  const text = proposal.text.trim();
  const head = /^#\s+(.+)(?:\n|$)/.exec(text);
  return head && head[1]!.trim() === proposalTitle(proposal) ? text.slice(head[0].length).trim() : text;
}

export function todoList(value: unknown, phase?: string): NonNullable<ChatProposal["todos"]> {
  return (Array.isArray(value) ? value : []).flatMap((raw) => {
    const todo = fieldsOf(raw);
    const content = textOf(todo.content)?.trim();
    if (!content || todo.status === "cancelled") return [];
    const status = todo.status === "completed" || todo.status === "in_progress" ? todo.status : "pending";
    return [{ content, status, ...defined({ id: textOf(todo.id), phase }) } as ChatPlanEntry];
  });
}

/** cursor/create_plan 的内容。 */
export function cursorProposal(raw: unknown, before?: ChatProposal): ChatProposal {
  const plan = fieldsOf(raw);
  const phases = (Array.isArray(plan.phases) ? plan.phases : []).flatMap((phase) => todoList(fieldsOf(phase).todos, textOf(fieldsOf(phase).name)));
  const todos = [...todoList(plan.todos), ...phases];
  return {
    ...before,
    ...defined({ title: textOf(plan.name)?.trim(), overview: textOf(plan.overview)?.trim() }),
    text: clipText(textOf(plan.plan) ?? before?.text ?? "", PLAN_LIMIT),
    ...(todos.length ? { todos } : {}),
  };
}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "", N: "\u0085", _: "\u00a0", L: "\u2028", P: "\u2029" };

/** 计划文件头里的一个 YAML 值。 */
function scalar(raw: string): string {
  const value = raw.trim();
  if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[\s\S])/g, (_, code: string) => {
      if (code.length > 1) {
        const point = parseInt(code.slice(1), 16);
        return point <= 0x10ffff ? String.fromCodePoint(point) : "";
      }
      return ESCAPES[code] ?? code;
    });
  }
  if (value.length > 1 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  return value === "~" || value === "null" ? "" : value.replace(/\s+#.*$/, "");
}

/** 只认 Grok 写出的那部分 YAML：顶层的几个值和一层待办列表。模型手改时可能用到的多行写法也尽量读出来。 */
function frontMatter(head: string): { fields: Record<string, string>; todos: Record<string, string>[] } {
  const fields: Record<string, string> = {};
  const todos: Record<string, string>[] = [];
  const lines = head.split(/\r?\n/);
  let section = "";
  for (let i = 0; i < lines.length; i++) {
    const found = /^(\s*)(-\s+)?([\w-]+):(?:\s+(.*))?$/.exec(lines[i]!);
    if (!found) continue;
    const [, indent = "", dash, key = "", rest = ""] = found;
    const depth = indent.length + (dash?.length ?? 0);
    const more: string[] = [];
    while (rest.trim() && i + 1 < lines.length && (!lines[i + 1]!.trim() || /^\s*/.exec(lines[i + 1]!)![0].length > depth)) more.push(lines[++i]!);
    const block = /^([|>])[-+0-9]*$/.exec(rest.trim());
    const value = block ? more.map((line) => line.trim()).join(block[1] === "|" ? "\n" : " ").trim() : scalar([rest, ...more.map((line) => line.trim())].join(" "));
    if (depth === 0) {
      section = key;
      fields[key] = value;
    } else if (section === "todos") {
      if (dash) todos.push({});
      const todo = todos.at(-1);
      if (todo) todo[key] = value;
    }
  }
  return { fields, todos };
}

/** Grok 的计划文件：开头一段 YAML 写名字、概述和待办，后面是正文。 */
export function grokProposal(content: string, uri?: string): ChatProposal {
  const head = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  const { fields, todos } = frontMatter(head?.[1] ?? "");
  const list = todoList(todos);
  return {
    ...defined({ title: fields.name?.trim() || undefined, overview: fields.overview?.trim() || undefined }),
    text: clipText((head ? content.slice(head[0].length) : content).trim(), PLAN_LIMIT),
    ...(list.length ? { todos: list } : {}),
    ...(uri && content.length <= PLAN_LIMIT ? { file: { uri, content } } : {}),
  };
}

/** file:// 地址对应的路径。 */
export function planPath(uri: string): string | undefined {
  const found = /^file:\/\/(\/.*)$/.exec(uri)?.[1];
  try {
    return found ? decodeURIComponent(found) : undefined;
  } catch {
    return undefined;
  }
}

export const withPlanText = (before: ChatProposal | undefined, text: string | undefined): ChatProposal => ({
  ...before,
  text: text ? clipText(text, PLAN_LIMIT) : (before?.text ?? ""),
});

/** 复制或交接用的全文。 */
export function proposalText(proposal: ChatProposal): string {
  const title = proposal.title && !proposal.text.trimStart().startsWith(`# ${proposal.title}`) ? `# ${proposal.title}` : "";
  const todos = (proposal.todos ?? []).map((todo) => `- [${todo.status === "completed" ? "x" : " "}] ${todo.phase ? `${todo.phase}：` : ""}${todo.content}`);
  return [title, proposal.overview, proposal.text.trim(), todos.join("\n")].filter(Boolean).join("\n\n");
}

export function executePrompt(proposal: ChatProposal | undefined): string {
  if (!proposal) return "按上面讨论的方案开始执行。";
  const title = proposalTitle(proposal);
  return title === UNTITLED ? "按上面的计划开始执行。" : `按上面的计划「${title}」开始执行。`;
}

// ---- 审批 ----

export interface PlanChoice {
  optionId: string;
  label: string;
  approve: boolean;
  /** 同意后 Claude 使用的权限模式。 */
  mode?: string;
}

const CLAUDE_EXIT: Record<string, [string, string]> = {
  "exit-plan-auto": ["auto", "自动判断"],
  "exit-plan-bypass": ["bypassPermissions", "全部放行"],
  "exit-plan-accept-edits": ["acceptEdits", "自动接受修改"],
  "exit-plan-default": ["default", "每次询问"],
};

/** 审批计划的选项，首选的同意项排在最前，拒绝项在最后。 */
export function planChoices(options: { optionId: string; name: string; kind: string }[], resume?: string): PlanChoice[] {
  const choices = options.map(({ optionId, name, kind }): PlanChoice => {
    const exit = CLAUDE_EXIT[optionId];
    if (exit) return { optionId, label: exit[1], approve: true, mode: exit[0] };
    const approve = kind.startsWith("allow");
    return { optionId, label: approve ? (optionId === "implement_plan" ? "执行计划" : name) : "继续修改", approve };
  });
  const approvals = choices.filter((item) => item.approve);
  // 优先回到进入 Plan 之前的权限；没有对应的一档时取更稳妥的。不知道之前的权限时用默认的全部放行。
  const wanted =
    approvals.find((item) => resume && item.mode === resume) ??
    (resume ? approvals.find((item) => item.mode === "default") : undefined) ??
    approvals.find((item) => item.mode === "bypassPermissions");
  const ordered = wanted ? [wanted, ...approvals.filter((item) => item !== wanted)] : approvals;
  return [...ordered, ...choices.filter((item) => !item.approve)];
}

// ---- 回合结束后还能执行哪份计划 ----

export interface OpenPlan {
  /** 计划卡片的位置；计划只写在回复里时是那一轮的开头。 */
  seq: number;
  at: number;
  proposal?: ChatProposal;
}

const begins = (item: ChatItem) => item.type === "user" || (item.type === "notice" && !!item.takeover);

/**
 * 最近一轮在 Plan 模式下给出、还没执行的计划。
 * 之后又追问过但没有新计划时，仍可以执行前面那份。
 */
export function openPlan(entries: ChatEntry[]): OpenPlan | undefined {
  let fallback: OpenPlan | undefined;
  let replied = false;
  let broken = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const { seq, item } = entries[i]!;
    if (item.type === "tool" && item.proposal && !item.parent) {
      if (item.proposal.decision === "approved") return undefined;
      if (hasProposal(item.proposal)) return { seq, at: item.at, proposal: item.proposal };
      continue;
    }
    if (item.type === "assistant") replied = true;
    // 重启后自动继续的部分和被中断的那一轮算在一起。
    if (item.type === "notice" && item.resumed) continue;
    // 这一轮出错或被停止，回复多半不完整。
    if (item.type === "notice" && !item.compact && !fallback) broken = true;
    if (!begins(item)) continue;
    if (item.type !== "user" || !item.planning) return fallback;
    if (replied && !broken) fallback ??= { seq, at: item.at };
    replied = false;
    broken = true;
  }
  return fallback;
}

// ---- 提问 ----

export interface QuestionChoice {
  value: string;
  label: string;
  description?: string;
}

export interface Question {
  id: string;
  /** 问题上方的小标题。 */
  tag?: string;
  text: string;
  hint?: string;
  kind: "single" | "multi" | "text" | "number" | "boolean";
  choices: QuestionChoice[];
  required?: boolean;
  /** 可以另外填写的回答。 */
  custom?: { id: string; /** 只填了自定义回答时，选项要填的值。 */ other?: string };
  secret?: boolean;
  integer?: boolean;
  initial?: Answer;
}

export type Answer = string | number | boolean | string[];
export type Answers = Record<string, Answer>;

export interface QuestionForm {
  title: string;
  questions: Question[];
}

const CODEX_OTHER = "None of the above";
const GENERIC_TITLES = ["Please answer the following questions.", "Codex needs your input to continue."];

function choicesOf(schema: Fields): QuestionChoice[] {
  const titled = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : undefined;
  if (titled) {
    return titled.flatMap((raw) => {
      const item = fieldsOf(raw);
      if (typeof item.const !== "string") return [];
      return [{ value: item.const, label: textOf(item.title) ?? item.const, ...defined({ description: textOf(item.description) }) }];
    });
  }
  return (Array.isArray(schema.enum) ? schema.enum : []).flatMap((value) => (typeof value === "string" ? [{ value, label: value }] : []));
}

const isAnswer = (value: unknown): value is Answer =>
  typeof value === "string" || typeof value === "boolean" || numberOf(value) !== undefined || (Array.isArray(value) && value.every((item) => typeof item === "string"));

/** 自定义回答对应哪道题：Claude 叫 question_0_custom，Codex 在 _meta 里标明。 */
function companionOf(id: string, field: Fields, all: Fields): string | undefined {
  const codex = fieldsOf(fieldsOf(field._meta).codex);
  if (codex.role === "user_note" && typeof codex.questionId === "string" && Object.hasOwn(all, codex.questionId)) return codex.questionId;
  const claude = /^(question_\d+)_custom$/.exec(id)?.[1];
  return claude && Object.hasOwn(all, claude) && field.title === "Other" ? claude : undefined;
}

/** ACP 表单转成界面上的问题；有画不出来的字段时返回 undefined。 */
export function formOf(raw: unknown): QuestionForm | undefined {
  const request = fieldsOf(raw);
  if (request.mode !== "form") return undefined;
  const schema = fieldsOf(request.requestedSchema);
  const all = fieldsOf(schema.properties);
  const required = Array.isArray(schema.required) ? schema.required : [];
  const message = textOf(request.message)?.trim() ?? "";
  const companions = new Map<string, string>();
  for (const [id, field] of Object.entries(all)) {
    const owner = companionOf(id, fieldsOf(field), all);
    if (owner) companions.set(owner, id);
  }
  const attached = new Set(companions.values());
  const questions: Question[] = [];
  for (const [id, value] of Object.entries(all)) {
    if (attached.has(id)) continue;
    const field = fieldsOf(value);
    const codex = fieldsOf(fieldsOf(field._meta).codex);
    const fromCodex = Object.keys(codex).length > 0;
    const title = textOf(field.title)?.trim();
    const description = textOf(field.description)?.trim();
    // Codex 把问题放在 title、小标题放在 description；Claude 正相反。
    const asked = /^question_\d+$/.test(id) && companions.has(id);
    const text = fromCodex ? (title ?? id) : asked ? (description ?? title ?? id) : (title ?? description ?? id);
    const tag = fromCodex ? description : asked && description ? title : undefined;
    const hint = !fromCodex && !asked && title && description !== title ? description : undefined;
    const base = {
      id,
      text,
      ...defined({
        tag: tag !== text ? tag : undefined,
        hint,
        required: required.includes(id) || undefined,
        secret: codex.isSecret === true || undefined,
        initial: isAnswer(field.default) ? field.default : undefined,
      }),
    };
    const companion = companions.get(id);
    if (field.type === "array") {
      const choices = choicesOf(fieldsOf(field.items));
      if (!choices.length) return undefined;
      questions.push({ ...base, kind: "multi", choices, ...(companion ? { custom: { id: companion } } : {}) });
    } else if (field.type === "string") {
      let choices = choicesOf(field);
      if (!choices.length) {
        questions.push({ ...base, kind: "text", choices });
        continue;
      }
      const other = fromCodex && companion && choices.some((item) => item.value === CODEX_OTHER) ? CODEX_OTHER : undefined;
      if (other) choices = choices.filter((item) => item.value !== other);
      questions.push({ ...base, kind: "single", choices, ...(companion ? { custom: { id: companion, ...defined({ other }) } } : {}) });
    } else if (field.type === "number" || field.type === "integer") {
      questions.push({ ...base, kind: "number", choices: [], ...(field.type === "integer" ? { integer: true } : {}) });
    } else if (field.type === "boolean") {
      questions.push({ ...base, kind: "boolean", choices: [{ value: "true", label: "是" }, { value: "false", label: "否" }] });
    } else return undefined;
  }
  const generic = !message || GENERIC_TITLES.includes(message);
  const only = questions.length === 1 ? questions[0]! : undefined;
  // Claude 只有一道题时，问题写在表单标题里。
  if (only && !generic && !textOf(fieldsOf(all[only.id]).title) && !textOf(fieldsOf(all[only.id]).description)) {
    only.text = message;
    return { title: "需要你回答", questions };
  }
  if (only && !generic && /^question_\d+$/.test(only.id) && only.custom && !textOf(fieldsOf(all[only.id]).description)) {
    if (only.text !== only.id) only.tag = only.text;
    only.text = message;
    return { title: "需要你回答", questions };
  }
  return { title: generic ? "需要你回答" : message, questions };
}

/** Codex 不阻塞回合的提问：文字已经在回复里，关掉表单还会替用户回一句。 */
export const isAsyncForm = (raw: unknown): boolean => fieldsOf(fieldsOf(fieldsOf(raw)._meta).codex).delivery === "async";

export function cursorForm(raw: unknown): QuestionForm | undefined {
  const request = fieldsOf(raw);
  const questions = (Array.isArray(request.questions) ? request.questions : []).flatMap((value): Question[] => {
    const item = fieldsOf(value);
    const choices = (Array.isArray(item.options) ? item.options : []).flatMap((option): QuestionChoice[] => {
      const { id, label } = fieldsOf(option);
      return typeof id === "string" ? [{ value: id, label: textOf(label) ?? id }] : [];
    });
    if (typeof item.id !== "string" || !choices.length) return [];
    return [{ id: item.id, text: textOf(item.prompt) ?? item.id, kind: item.allowMultiple === true ? "multi" : "single", choices }];
  });
  return questions.length ? { title: textOf(request.title)?.trim() ?? "需要你回答", questions } : undefined;
}

const filled = (value: Answer | undefined): value is Answer =>
  value !== undefined && !(typeof value === "string" && !value.trim()) && !(Array.isArray(value) && !value.length);

export const answered = (question: Question, answers: Answers): boolean =>
  filled(answers[question.id]) || (!!question.custom && filled(answers[question.custom.id]));

/** 只留下表单里有的字段，类型不对的丢掉。 */
export function cleanAnswers(form: QuestionForm, raw: unknown): Answers {
  const given = fieldsOf(raw);
  const result: [string, Answer][] = [];
  for (const question of form.questions) {
    const value = Object.hasOwn(given, question.id) ? given[question.id] : undefined;
    const known = (item: unknown): item is string => typeof item === "string" && question.choices.some((choice) => choice.value === item);
    const extra = question.custom && Object.hasOwn(given, question.custom.id) ? textOf(given[question.custom.id])?.trim() : undefined;
    let answer: Answer | undefined;
    if (question.kind === "single") answer = known(value) ? value : extra ? question.custom?.other : undefined;
    else if (question.kind === "multi") answer = Array.isArray(value) ? [...new Set(value.filter(known))] : undefined;
    else if (question.kind === "text") answer = textOf(value)?.trim();
    else if (question.kind === "boolean") answer = typeof value === "boolean" ? value : undefined;
    else answer = numberOf(value) !== undefined && (!question.integer || Number.isInteger(value)) ? (value as number) : undefined;
    if (filled(answer)) result.push([question.id, answer]);
    if (extra) result.push([question.custom!.id, extra]);
  }
  return Object.fromEntries(result);
}

export function cursorAnswers(form: QuestionForm, answers: Answers): { questionId: string; selectedOptionIds: string[] }[] {
  return form.questions.flatMap((question) => {
    const value = answers[question.id];
    const picked = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
    return picked.length ? [{ questionId: question.id, selectedOptionIds: picked }] : [];
  });
}

/** Grok 的提问按问题原文作答，每道题都可以另外填写。 */
export function grokForm(raw: unknown): QuestionForm | undefined {
  const request = fieldsOf(raw);
  const questions = (Array.isArray(request.questions) ? request.questions : []).flatMap((value, index): Question[] => {
    const item = fieldsOf(value);
    const text = textOf(item.question);
    if (!text) return [];
    const choices = (Array.isArray(item.options) ? item.options : []).flatMap((option): QuestionChoice[] => {
      const { label, description } = fieldsOf(option);
      return typeof label === "string" && label ? [{ value: label, label, ...defined({ description: textOf(description) }) }] : [];
    });
    const id = `q${index}`;
    if (!choices.length) return [{ id, text, kind: "text", choices }];
    return [{ id, text, kind: item.multiSelect === true ? "multi" : "single", choices, custom: { id: `${id}_custom` } }];
  });
  return questions.length ? { title: "需要你回答", questions } : undefined;
}

export function grokAnswers(form: QuestionForm, answers: Answers): Record<string, string[]> {
  return Object.fromEntries(
    form.questions.flatMap((question) => {
      const value = answers[question.id];
      const extra = question.custom ? answers[question.custom.id] : undefined;
      const picked = [...(Array.isArray(value) ? value : typeof value === "string" ? [value] : []), ...(typeof extra === "string" ? [extra] : [])];
      return picked.length ? [[question.text, picked]] : [];
    }),
  );
}

export interface ChatAnswer {
  question: string;
  answer: string;
}

/** 留在对话记录里的问答。 */
export function answerRecord(form: QuestionForm, answers: Answers): ChatAnswer[] {
  return form.questions.map((question) => {
    const label = (value: string) => question.choices.find((item) => item.value === value)?.label ?? value;
    const value = answers[question.id];
    const main =
      value === undefined || value === question.custom?.other
        ? ""
        : Array.isArray(value)
          ? value.map(label).join("、")
          : typeof value === "boolean"
            ? value ? "是" : "否"
            : typeof value === "string"
              ? label(value)
              : String(value);
    const extra = question.custom ? String(answers[question.custom.id] ?? "") : "";
    const text = [main, extra].filter(Boolean).join("；");
    return { question: clipText(question.text, 2_000), answer: !text ? "未回答" : question.secret ? "（已隐藏）" : clipText(text, 4_000) };
  });
}
