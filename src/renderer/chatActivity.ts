// 工具活动的绘制：进行中显示当前动作和各类操作，结束后收成一行，展开后每步一行。子代理和工作流在 chatTasks.ts 里画。
import { Bot, Brain, ChevronRight, FilePen, FilePlus, FileText, FileX, FolderInput, Globe, ListChecks, MessageSquare, Search, SquareTerminal, Wrench, type IconNode } from "lucide";
import { toolChanges } from "../core/chatChanges";
import {
  activityParts,
  activitySummary,
  isRunning,
  liveActivity,
  messageBody,
  stepKind,
  stepLabel,
  stepState,
  type ChatBlock,
  type ChatTool,
  type StepKind,
} from "../core/chatGroups";
import { isImagePath } from "../core/chatLinks";
import type { ChatEntry } from "../core/chats";
import { outputBlock, toolParts } from "./chatItems";
import { chatImage, fileLinkNode } from "./chatLinks";
import { h } from "./dom";
import { lucide } from "./lucideIcon";
import { linkify, renderMarkdown } from "./markdown";

export interface ActivityContext {
  cwd: string;
  /** 所在的对话，读另存的全文时用。 */
  chat?: string;
  /** 这一组所在的回合还在进行。 */
  turnLive: boolean;
  /** 进程里还在运行的子代理和工作流。 */
  tasks?: readonly string[];
  /** 用户没有动过时用 fallback。 */
  isOpen: (key: string, fallback?: boolean) => boolean;
  toggled?: (key: string, open: boolean) => void;
}

export type Part = HTMLElement | false | undefined | "";

export const present = (parts: Part[]): HTMLElement[] => parts.filter((part): part is HTMLElement => !!part);

/** 展开时才生成内容：长对话里大部分是收起的，改动对比没必要提前算。 */
export function fold(key: string, className: string, context: ActivityContext, head: Part[], build: () => Part[], fallback = false): HTMLDetailsElement {
  const content = h("div", { class: "chat-fold-body" });
  const summary = h("summary", {}, ...present(head), lucide(ChevronRight));
  const node = h("details", { class: `chat-fold ${className}` }, summary, content);
  const fill = () => {
    if (node.open && !content.hasChildNodes()) content.append(...present(build()));
  };
  // 只记用户亲手点的；点击发生在切换之前。
  summary.addEventListener("click", (event) => {
    if (!event.defaultPrevented && !(event.target as Element).closest("a, button")) context.toggled?.(key, !node.open);
  });
  node.dataset.key = key;
  node.open = context.isOpen(key, fallback);
  fill();
  node.ontoggle = fill;
  return node;
}

export const counts = (added: number, removed: number): Part[] => [
  added > 0 && h("span", { class: "add", textContent: `+${added}` }),
  removed > 0 && h("span", { class: "del", textContent: `−${removed}` }),
];

const mark = (state: string | undefined): Part => !!state && h("span", { class: "chat-state", textContent: state });

const stepBody = (item: ChatTool, cwd: string): Part[] => {
  const message = messageBody(item);
  if (message) return [renderMarkdown(message, cwd), ...(item.status === "failed" ? toolParts(item.content, cwd) : [])];
  return plainBody(item, cwd);
};

const stepFiles = (item: ChatTool): string[] =>
  item.kind === "delete" || item.subagent ? [] : [...new Set(item.locations)].filter((file) => file && !item.content.some((part) => part.type === "diff" && part.path === file)).slice(0, 8);

const plainBody = (item: ChatTool, cwd: string): Part[] => {
  const files = stepFiles(item);
  const pictures = item.content.length ? [] : files.filter(isImagePath).slice(0, 4);
  return [
    files.length > 0 &&
      h(
        "div",
        { class: "chat-step-files" },
        ...files.map((file) => fileLinkNode(file, cwd, [lucide(FileText), file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file])),
      ),
    pictures.length > 0 && h("div", { class: "chat-gallery" }, ...pictures.map((path) => chatImage({ kind: "file", path }, cwd, "图片", () => h("span")))),
    !!item.input && outputBlock("chat-input", item.input, cwd),
    ...toolParts(item.content, cwd, item.locations),
    !item.content.length && !!item.output && outputBlock("chat-output", item.output, cwd),
    !!item.subagent?.report && renderMarkdown(item.subagent.report, cwd),
  ];
};

const KIND_ICON: Record<StepKind, IconNode> = {
  think: Brain,
  edit: FilePen,
  create: FilePlus,
  delete: FileX,
  move: FolderInput,
  read: FileText,
  search: Search,
  fetch: Globe,
  execute: SquareTerminal,
  message: MessageSquare,
  agent: Bot,
  other: Wrench,
};

const kindIcon = (kind: StepKind | IconNode): HTMLElement => h("span", { class: "chat-kind" }, lucide(typeof kind === "string" ? KIND_ICON[kind] : kind));

/** 进度一变节点就重建，按时钟对齐动画，免得每次从头开始。 */
export function steady<T extends HTMLElement>(node: T): T {
  const now = performance.now();
  node.style.setProperty("--spin-phase", `-${Math.round(now % 700)}ms`);
  node.style.setProperty("--shimmer-phase", `-${Math.round(now % 1800)}ms`);
  return node;
}

export const busyIcon = (): HTMLElement => h("span", { class: "chat-kind busy" }, h("span", { class: "spinner" }));

export function step({ seq, item }: ChatEntry, context: ActivityContext): Part {
  const key = `s:${seq}`;
  if (item.type === "thought") {
    return fold(key, "chat-step", context, [kindIcon("think"), h("span", { class: "chat-label", textContent: "思考过程" })], () => [
      h("div", { class: "chat-thought-text" }, ...linkify(item.text, context.cwd)),
    ]);
  }
  if (item.type !== "tool") return undefined;
  const { verb, object } = stepLabel(item);
  const running = context.turnLive && isRunning(item);
  const files = toolChanges([item]);
  const head: Part[] = [
    running ? busyIcon() : kindIcon(stepKind(item)),
    h("span", { class: running ? "chat-label running" : "chat-label", textContent: verb ? `${verb} ${object}` : object, title: item.title }),
    ...counts(
      files.reduce((sum, file) => sum + (file.added ?? 0), 0),
      files.reduce((sum, file) => sum + (file.removed ?? 0), 0),
    ),
    mark(stepState(item, context.turnLive)),
  ];
  if (!item.input && !item.content.length && !item.output && !item.subagent?.report && !stepFiles(item).length) return h("div", { class: "chat-step" }, ...present(head));
  return fold(key, "chat-step", context, head, () => stepBody(item, context.cwd));
}

/** 进行中的活动：第一行是当前动作，下面按类别列出已经做过的事。 */
function liveView(block: Extract<ChatBlock, { type: "activity" }>, key: string, context: ActivityContext, build: () => Part[]): HTMLElement {
  const items = block.entries.map((entry) => entry.item);
  const live = liveActivity(items);
  const parts = activityParts(items, true);
  const title = h(
    "span",
    { class: "chat-now" },
    h("span", { class: "chat-label running", textContent: live.title }),
    !!live.detail && h("span", { class: live.mono ? "chat-label chat-now-detail mono" : "chat-label chat-now-detail", textContent: live.detail, title: live.detail }),
  );
  const commands =
    live.commands.length > 0 &&
    h(
      "span",
      { class: "chat-live" },
      ...live.commands.map((line) => h("span", { textContent: line, title: line })),
      live.more > 0 && h("span", { textContent: `另有 ${live.more} 条` }),
    );
  const chips =
    parts.length > 0 &&
    h(
      "span",
      { class: "chat-chips" },
      ...parts.map((part) => h("span", { class: "chat-chip", title: part.text }, kindIcon(part.kind), h("span", { class: "chat-label", textContent: part.text }))),
    );
  return steady(h("div", { class: "chat-activity live" }, fold(key, "chat-summary", context, [busyIcon(), title, commands, chips], build)));
}

export function activityView(block: Extract<ChatBlock, { type: "activity" }>, active: boolean, context: ActivityContext): HTMLElement {
  const items = block.entries.map((entry) => entry.item);
  const key = `a:${block.seq}`;
  const thinking = !items.some((item) => item.type === "tool");
  const build = (): Part[] =>
    thinking
      ? [h("div", { class: "chat-thought-text" }, ...linkify(items.map((item) => (item.type === "thought" ? item.text : "")).join("\n\n"), context.cwd))]
      : block.entries.map((entry) => step(entry, context));
  if (active) return liveView(block, key, context, build);
  const summary = activitySummary(items, false);
  const parts = activityParts(items, false);
  const head = [
    kindIcon(thinking ? "think" : parts.length === 1 ? parts[0]!.kind : ListChecks),
    h("span", { class: "chat-label", textContent: parts.length ? parts.map((part) => part.text).join(" · ") : summary.text, title: summary.text }),
    ...counts(summary.added, summary.removed),
  ];
  return steady(h("div", { class: "chat-activity" }, fold(key, "chat-summary", context, head, build)));
}
