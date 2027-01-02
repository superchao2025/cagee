// 工具活动的绘制：一段活动一行灰字，展开后每步一行；子代理单独成行。
import { ChevronRight } from "lucide";
import { toolChanges } from "../core/chatChanges";
import {
  activitySummary,
  isRunning,
  liveLines,
  stepLabel,
  stepState,
  subagentDetail,
  subagentName,
  type ChatBlock,
  type ChatTool,
} from "../core/chatGroups";
import type { ChatEntry } from "../core/chats";
import { thoughtCard, toolParts } from "./chatItems";
import { h } from "./dom";
import { lucide } from "./lucideIcon";
import { renderMarkdown } from "./markdown";

export interface ActivityContext {
  cwd: string;
  /** 这一组所在的回合还在进行。 */
  turnLive: boolean;
  isOpen: (key: string) => boolean;
}

type Part = HTMLElement | false | undefined | "";

const present = (parts: Part[]): HTMLElement[] => parts.filter((part): part is HTMLElement => !!part);

/** 展开时才生成内容：长对话里大部分是收起的，改动对比没必要提前算。 */
function fold(key: string, className: string, context: ActivityContext, head: Part[], build: () => Part[]): HTMLDetailsElement {
  const content = h("div", { class: "chat-fold-body" });
  const node = h("details", { class: `chat-fold ${className}` }, h("summary", {}, ...present(head), lucide(ChevronRight)), content);
  const fill = () => {
    if (node.open && !content.hasChildNodes()) content.append(...present(build()));
  };
  node.dataset.key = key;
  node.open = context.isOpen(key);
  fill();
  node.ontoggle = fill;
  return node;
}

const counts = (added: number, removed: number): Part[] => [
  added > 0 && h("span", { class: "add", textContent: `+${added}` }),
  removed > 0 && h("span", { class: "del", textContent: `−${removed}` }),
];

const mark = (state: string | undefined): Part => !!state && h("span", { class: "chat-state", textContent: state });

const stepBody = (item: ChatTool, cwd: string): Part[] => [
  !!item.input && h("pre", { class: "chat-input", textContent: item.input }),
  ...toolParts(item.content, cwd),
  !item.content.length && !!item.output && h("pre", { class: "chat-output", textContent: item.output }),
  !!item.subagent?.report && renderMarkdown(item.subagent.report, cwd),
];

function step({ seq, item }: ChatEntry, context: ActivityContext): Part {
  const key = `s:${seq}`;
  if (item.type === "thought") {
    return fold(key, "chat-step", context, [h("span", { class: "chat-label", textContent: "思考过程" })], () => [
      h("div", { class: "chat-thought-text", textContent: item.text }),
    ]);
  }
  if (item.type !== "tool") return undefined;
  const { verb, object } = stepLabel(item);
  const running = context.turnLive && isRunning(item);
  const files = toolChanges([item]);
  const head: Part[] = [
    h("span", { class: running ? "chat-label running" : "chat-label", textContent: verb ? `${verb} ${object}` : object, title: item.title }),
    ...counts(
      files.reduce((sum, file) => sum + (file.added ?? 0), 0),
      files.reduce((sum, file) => sum + (file.removed ?? 0), 0),
    ),
    mark(stepState(item, context.turnLive)),
  ];
  if (!item.input && !item.content.length && !item.output && !item.subagent?.report) return h("div", { class: "chat-step" }, ...present(head));
  return fold(key, "chat-step", context, head, () => stepBody(item, context.cwd));
}

export function activityView(block: Extract<ChatBlock, { type: "activity" }>, active: boolean, context: ActivityContext): HTMLElement {
  const items = block.entries.map((entry) => entry.item);
  const key = `a:${block.seq}`;
  if (!items.some((item) => item.type === "tool")) {
    const card = thoughtCard(items.map((item) => (item.type === "thought" ? item.text : "")).join("\n\n"));
    card.dataset.key = key;
    card.open = context.isOpen(key);
    return card;
  }
  const summary = activitySummary(items, active);
  const head = [h("span", { class: active ? "chat-label running" : "chat-label", textContent: summary.text }), ...counts(summary.added, summary.removed)];
  const live = active ? liveLines(items) : undefined;
  return h(
    "div",
    { class: "chat-activity" },
    fold(key, "chat-summary", context, head, () => block.entries.map((entry) => step(entry, context))),
    live &&
      h(
        "div",
        { class: "chat-live" },
        ...live.lines.map((line) => h("div", { textContent: line, title: line })),
        live.more > 0 && h("div", { textContent: `另有 ${live.more} 条` }),
      ),
  );
}

export function subagentView(block: Extract<ChatBlock, { type: "subagent" }>, context: ActivityContext): HTMLElement {
  const { item, entries } = block;
  const active = context.turnLive && (isRunning(item) || entries.some((entry) => isRunning(entry.item)));
  const detail = subagentDetail(item, entries, active);
  const head: Part[] = [
    h("span", { class: "chat-subagent-name", textContent: `子代理 ${subagentName(item)}`, title: item.input ?? "" }),
    h("span", { class: active ? "chat-label running" : "chat-label", textContent: detail }),
    !active && entries.length > 0 && mark(stepState(item, false)),
  ];
  const report = item.subagent?.report;
  return fold(`g:${block.seq}`, "chat-subagent", context, head, () => [
    !entries.length && !report && !!item.input && h("pre", { class: "chat-input", textContent: item.input }),
    ...entries.map((entry) => step(entry, context)),
    !!report && renderMarkdown(report, context.cwd),
  ]);
}
