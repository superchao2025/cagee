// Agent / Plan 模式的开关，以及消息区里的计划卡片和提问表单。状态和发送由对话页管。
import { Check, ChevronDown, ChevronUp, Circle, CircleCheck, CircleDot, Copy, Infinity as InfinityIcon, ListTodo, MessageCircle, MessageCircleQuestion, Pencil, Play, Square, SquareCheck, type IconNode } from "lucide";
import type { ReviewBlock } from "../core/chatGroups";
import {
  answered,
  hasProposal,
  proposalBody,
  proposalText,
  proposalTitle,
  WORK_MODES,
  type Answer,
  type Answers,
  type ChatAnswer,
  type ChatProposal,
  type ModeSwitch,
  type PlanChoice,
  type Question,
  type QuestionForm,
  type WorkMode,
} from "../core/chatPlan";
import type { ActivityContext } from "./chatActivity";
import { h, menu, toast } from "./dom";
import { lucide, lucideButton } from "./lucideIcon";
import { linkify, renderMarkdown } from "./markdown";

const MODE_ICON: Record<WorkMode, IconNode> = { agent: InfinityIcon, plan: ListTodo, ask: MessageCircle };

/** 输入框工具栏里的模式开关。blocked 是现在不能切换的原因。 */
export function modeButton(found: ModeSwitch, pick: (value: string) => void, blocked?: string, shortcut = true): HTMLButtonElement {
  const { label, hint } = WORK_MODES[found.current];
  const node: HTMLButtonElement = h(
    "button",
    {
      type: "button",
      class: `select chat-field chat-mode ${found.current}`,
      disabled: !!blocked,
      title: blocked ?? `${hint}${shortcut ? "\nShift+Tab 切换模式" : ""}`,
      onclick: () =>
        menu(
          node,
          found.values.map(({ mode, value }) => ({
            label: WORK_MODES[mode].label,
            hint: WORK_MODES[mode].hint,
            checked: mode === found.current,
            className: `chat-mode-item ${mode}`,
            action: () => {
              if (mode !== found.current) pick(value);
            },
          })),
        ),
    },
    lucide(MODE_ICON[found.current]),
    h("span", { textContent: label }),
  );
  node.setAttribute("aria-label", `工作模式：${label}`);
  return node;
}

// ---- 计划卡片 ----

/** 计划卡片此刻能做什么。 */
export interface ReviewState {
  /** 工具正停下来等确认。 */
  review?: { id: string; choices: PlanChoice[] };
  /** 回合已经结束，可以执行这份计划。 */
  open?: boolean;
  /** 执行后使用的权限模式。 */
  resume?: string;
  /** 后面有更新的一版。 */
  replaced?: boolean;
  busy?: boolean;
}

export interface ReviewActions {
  decide(id: string, optionId: string): void;
  execute(): void;
  /** 去输入框写修改意见。 */
  revise(): void;
}

const TODO_ICON = { pending: Circle, in_progress: CircleDot, completed: CircleCheck };
const LONG_LINES = 18;
const LONG_CHARS = 1_400;

function action(icon: IconNode | undefined, label: string, onclick: () => void, primary = false, title = ""): HTMLButtonElement {
  return h("button", { type: "button", class: primary ? "primary" : "", title, onclick }, icon && lucide(icon), h("span", { textContent: label }));
}

function todoNodes(todos: NonNullable<ChatProposal["todos"]>): HTMLElement {
  const nodes: HTMLElement[] = [];
  let phase: string | undefined;
  for (const todo of todos) {
    if (todo.phase && todo.phase !== phase) nodes.push(h("div", { class: "review-phase", textContent: todo.phase }));
    phase = todo.phase;
    nodes.push(h("div", { class: `review-todo ${todo.status}` }, lucide(TODO_ICON[todo.status]), h("span", { textContent: todo.content })));
  }
  return h("div", { class: "review-todos" }, h("div", { class: "review-todos-title", textContent: `待办 ${todos.length} 项` }), ...nodes);
}

function statusOf(proposal: ChatProposal, state: ReviewState, live: boolean): [string, string] {
  if (state.review) return ["waiting", "等你确认"];
  if (proposal.decision === "approved") return ["approved", "已确认执行"];
  if (state.replaced) return ["", "已有新版本"];
  if (proposal.decision === "declined") return ["", "继续修改中"];
  if (live) return ["", "生成中"];
  return state.open ? ["waiting", "等你确认"] : ["", "未执行"];
}

function reviewFooter(state: ReviewState, actions: ReviewActions): HTMLElement | undefined {
  const revise = action(Pencil, "继续修改", actions.revise, false, "在下方输入框写下要改的地方");
  const hint = h("span", { class: "review-hint", textContent: "要调整的话，直接在下方输入修改意见" });
  let buttons: HTMLElement[];
  const { review } = state;
  if (review) {
    const approvals = review.choices.filter((item) => item.approve);
    const first = approvals[0];
    buttons = [revise];
    if (first) {
      const run = action(Play, first.mode ? `执行计划 · ${first.label}` : first.label, () => actions.decide(review.id, first.optionId), true, first.mode ? `确认后以「${first.label}」的权限执行` : "确认后切到 Agent 模式执行");
      if (approvals.length > 1) {
        const more: HTMLButtonElement = h(
          "button",
          {
            type: "button",
            class: "primary review-more",
            title: "换一种权限执行",
            onclick: () => menu(more, approvals.map((item) => ({ label: item.label, checked: item === first, action: () => actions.decide(review.id, item.optionId) }))),
          },
          lucide(ChevronDown),
        );
        more.setAttribute("aria-label", "换一种权限执行");
        buttons.push(h("span", { class: "review-split" }, run, more));
      } else buttons.push(run);
    }
  } else if (state.open) {
    const run = action(Play, "执行计划", actions.execute, true, state.resume ? `切到 Agent 模式，以「${state.resume}」的权限执行` : "切到 Agent 模式执行");
    run.disabled = !!state.busy;
    buttons = [revise, run];
  } else return undefined;
  return h("div", { class: "review-actions" }, hint, h("span", { class: "spacer" }), ...buttons);
}

function proposalCard(seq: number, proposal: ChatProposal, state: ReviewState, context: ActivityContext, actions: ReviewActions): HTMLElement {
  const title = proposalTitle(proposal);
  const text = proposalBody(proposal);
  const todos = proposal.todos ?? [];
  const [tone, status] = statusOf(proposal, state, context.turnLive);
  const settled = !state.review && !state.open && (proposal.decision === "approved" || !!state.replaced || (!context.turnLive && proposal.decision === "declined"));
  const long = text.length > LONG_CHARS || text.split("\n").length + todos.length > LONG_LINES;
  const key = `review:${seq}`;

  const body = h(
    "div",
    { class: "review-body" },
    proposal.overview && h("p", { class: "review-overview" }, ...linkify(proposal.overview, context.cwd)),
    text && renderMarkdown(text, context.cwd),
    todos.length > 0 && todoNodes(todos),
  );
  const toggle = h("button", { type: "button", class: "review-toggle" });
  const card = h("div", { class: `chat-review ${tone}` });
  const paint = () => {
    const open = context.isOpen(key, !settled && !long);
    card.classList.toggle("clipped", !open && !settled);
    body.hidden = !open && settled;
    toggle.hidden = !settled && !long;
    toggle.replaceChildren(lucide(open ? ChevronUp : ChevronDown), h("span", { textContent: open ? "收起" : "展开全文" }));
    toggle.setAttribute("aria-expanded", String(open));
  };
  const flip = () => {
    context.toggled?.(key, !context.isOpen(key, !settled && !long));
    paint();
  };
  toggle.onclick = flip;
  const copy = lucideButton(Copy, "复制计划", () => {
    void window.cagemate.files.copyText(proposalText(proposal)).then(
      () => {
        copy.replaceChildren(lucide(Check));
        setTimeout(() => copy.replaceChildren(lucide(Copy)), 1_500);
      },
      (err: Error) => toast(err.message),
    );
  });
  const head = h(
    "div",
    { class: "review-head" },
    lucide(ListTodo),
    h("strong", { textContent: title, title }),
    h("span", { class: "review-status" }, tone === "approved" && lucide(Check), status),
    h("span", { class: "spacer" }),
    copy,
  );
  if (settled) {
    head.classList.add("foldable");
    head.onclick = (event) => {
      if (!(event.target as Element).closest("button") && window.getSelection()?.isCollapsed !== false) flip();
    };
  }
  card.append(...[head, body, toggle, reviewFooter(state, actions)].filter((node): node is HTMLElement => !!node));
  paint();
  return card;
}

function answersCard(answers: ChatAnswer[]): HTMLElement {
  return h(
    "div",
    { class: "chat-answers" },
    h("div", { class: "review-head" }, lucide(MessageCircleQuestion), h("strong", { textContent: "你的回答" })),
    ...answers.map((item) =>
      h("div", { class: "chat-answer" }, h("div", { class: "chat-answer-q", textContent: item.question }), h("div", { class: "chat-answer-a", textContent: item.answer })),
    ),
  );
}

export function reviewView(block: ReviewBlock, state: ReviewState, context: ActivityContext, actions: ReviewActions): HTMLElement {
  const { proposal, answers } = block.item;
  return hasProposal(proposal) ? proposalCard(block.seq, proposal, state, context, actions) : answersCard(answers ?? []);
}

/** 计划只写在回复里时，在消息末尾给出执行入口。 */
export function executeBar(busy: boolean, resume: string | undefined, actions: Pick<ReviewActions, "execute">): HTMLElement {
  const run = action(Play, "开始执行", actions.execute, true, resume ? `切到 Agent 模式，以「${resume}」的权限执行` : "切到 Agent 模式执行");
  run.disabled = busy;
  return h(
    "div",
    { class: "review-bar" },
    lucide(ListTodo),
    h("span", { class: "review-hint", textContent: "当前是 Plan 模式。方案确定后可以切到 Agent 模式执行。" }),
    h("span", { class: "spacer" }),
    run,
  );
}

// ---- 提问表单 ----

/** 填了一半的回答，切到别的对话再回来还在。 */
const drafts = new Map<string, Answers>();

export const dropForm = (id: string): void => void drafts.delete(id);

export function formCard(id: string, form: QuestionForm, from: string | undefined, cwd: string, reply: (answers: Answers | null) => void): HTMLElement {
  let answers = drafts.get(id);
  if (!answers) {
    answers = Object.fromEntries(form.questions.flatMap((item): [string, Answer][] => (item.initial === undefined ? [] : [[item.id, item.initial]])));
    drafts.set(id, answers);
  }
  const given = answers;
  const set = (key: string, value: Answer | undefined) => {
    if (value === undefined) delete given[key];
    else given[key] = value;
    paint();
  };
  const painters: (() => void)[] = [];
  let sent = false;
  const finish = (value: Answers | null) => {
    if (sent) return;
    sent = true;
    submit.disabled = skip.disabled = true;
    reply(value);
  };
  const submit = h("button", { type: "button", class: "primary", textContent: form.questions.length ? "提交" : "确认", onclick: () => finish({ ...given }) });
  const skip = h("button", { type: "button", textContent: form.questions.length ? "跳过" : "取消", title: "不回答，让它继续", onclick: () => finish(null) });
  const count = h("span", { class: "review-hint" });

  const ready = () => {
    const done = form.questions.filter((item) => answered(item, given)).length;
    return { done, ok: !form.questions.length || (done > 0 && form.questions.every((item) => !item.required || answered(item, given))) };
  };
  function paint(): void {
    for (const painter of painters) painter();
    const { done, ok } = ready();
    submit.disabled = sent || !ok;
    count.textContent = form.questions.length > 1 ? `已回答 ${done}/${form.questions.length}` : "";
  }
  const enter = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    if (!event.repeat && ready().ok) finish({ ...given });
  };
  const field = (key: string, question: Question, placeholder: string) => {
    const numeric = question.kind === "number";
    const input = h("input", {
      type: numeric ? "number" : question.secret ? "password" : "text",
      class: "ask-input",
      placeholder,
      value: given[key] === undefined ? "" : String(given[key]),
      autocomplete: "off",
    });
    if (numeric) input.step = question.integer ? "1" : "any";
    input.setAttribute("aria-label", placeholder);
    input.onkeydown = enter;
    return input;
  };

  const sections = form.questions.map((question) => {
    const parts: HTMLElement[] = [];
    if (question.kind === "text" || question.kind === "number") {
      const input = field(question.id, question, question.kind === "number" ? "输入数字" : "输入回答");
      input.oninput = () => {
        if (question.kind === "text") return set(question.id, input.value);
        const value = input.value.trim() === "" ? NaN : Number(input.value);
        set(question.id, Number.isFinite(value) && (!question.integer || Number.isInteger(value)) ? value : undefined);
      };
      parts.push(input);
    } else {
      const multi = question.kind === "multi";
      const picked = (value: string) => {
        const now = given[question.id];
        return Array.isArray(now) ? now.includes(value) : now !== undefined && String(now) === value;
      };
      const custom = question.custom && field(question.custom.id, question, multi ? "补充其他回答" : "其他回答");
      const group = h("div", { class: "ask-choices", role: multi ? "group" : "radiogroup" });
      group.setAttribute("aria-label", question.text);
      for (const choice of question.choices) {
        const mark = h("span", { class: "ask-mark" });
        const node = h(
          "button",
          {
            type: "button",
            class: "ask-choice",
            role: multi ? "checkbox" : "radio",
            onclick: () => {
              const on = picked(choice.value);
              if (multi) {
                const now = given[question.id];
                const list = Array.isArray(now) ? now : [];
                const next = question.choices.map((item) => item.value).filter((value) => (value === choice.value ? !on : list.includes(value)));
                return set(question.id, next);
              }
              if (on) return set(question.id, undefined);
              // 单选题里，自己填的回答和选项只留一个。
              if (custom && question.custom) {
                custom.value = "";
                delete given[question.custom.id];
              }
              set(question.id, question.kind === "boolean" ? choice.value === "true" : choice.value);
            },
          },
          mark,
          h("span", { class: "ask-choice-text" }, h("span", { textContent: choice.label }), choice.description && h("small", { textContent: choice.description })),
        );
        painters.push(() => {
          const on = picked(choice.value);
          node.classList.toggle("on", on);
          node.setAttribute("aria-checked", String(on));
          mark.replaceChildren(lucide(multi ? (on ? SquareCheck : Square) : on ? CircleDot : Circle));
        });
        group.append(node);
      }
      parts.push(group);
      if (custom && question.custom) {
        const key = question.custom.id;
        custom.oninput = () => {
          if (!multi && custom.value.trim()) delete given[question.id];
          set(key, custom.value);
        };
        parts.push(custom);
      }
    }
    return h(
      "div",
      { class: "ask-question" },
      h(
        "div",
        { class: "ask-text" },
        question.tag && h("span", { class: "task-tag", textContent: question.tag }),
        h("span", {}, ...linkify(question.text, cwd)),
        question.kind === "multi" && h("span", { class: "review-hint", textContent: "可多选" }),
      ),
      question.hint && h("div", { class: "review-hint", textContent: question.hint }),
      ...parts,
    );
  });
  paint();
  const card = h(
    "div",
    { class: "chat-ask", role: "form" },
    h("div", { class: "review-head" }, lucide(MessageCircleQuestion), h("strong", { textContent: form.title }), from && h("span", { class: "task-tag", textContent: `来自子代理 ${from}` })),
    ...sections,
    h("div", { class: "review-actions" }, count, h("span", { class: "spacer" }), skip, submit),
  );
  card.setAttribute("aria-label", form.title);
  return card;
}
