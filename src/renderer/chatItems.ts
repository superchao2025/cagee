// 对话消息的绘制：回复、思考过程、改动对比和计划清单。
import { structuredPatch } from "diff";
import { Bot, Brain, ChevronRight, Circle, CircleCheck, CircleDot, Clock, ExternalLink, FileText, Folder } from "lucide";
import { isImagePath, parseHref, type LinkTarget } from "../core/chatLinks";
import type { ChatChange, ChatFile, ChatImage, ChatItem, ChatToolContent } from "../core/chats";
import { recoveryText, resetFromText } from "../core/quota";
import { imageSource } from "./chatImages";
import { chatImage, fileLinkNode } from "./chatLinks";
import { h } from "./dom";
import { lucide } from "./lucideIcon";
import { linkify, renderMarkdown } from "./markdown";
import { toolName } from "./store";

const DIFF_LINES = 400;

export { imageSource };

const relative = (file: string, cwd: string) => (file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file);

export function diffBlock(part: Extract<ChatToolContent, { type: "diff" }>, cwd: string): HTMLElement {
  const patch = structuredPatch(part.path, part.path, part.oldText, part.newText, "", "", { context: 3 });
  let added = 0;
  let removed = 0;
  const lines: HTMLElement[] = [];
  let total = 0;
  for (const hunk of patch.hunks) {
    if (total++ < DIFF_LINES) lines.push(h("span", { class: "hunk", textContent: `@@ -${hunk.oldStart} +${hunk.newStart} @@` }));
    for (const line of hunk.lines) {
      const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
      if (kind === "add") added++;
      if (kind === "del") removed++;
      if (total++ < DIFF_LINES) lines.push(h("span", { class: kind, textContent: line || " " }));
    }
  }
  if (total > DIFF_LINES) lines.push(h("span", { class: "hunk", textContent: `还有 ${total - DIFF_LINES} 行未显示` }));
  return h(
    "div",
    { class: "chat-diff" },
    h(
      "div",
      { class: "chat-diff-head" },
      fileLinkNode(part.path, cwd, [relative(part.path, cwd)], "path"),
      h("span", { class: "add", textContent: `+${added}` }),
      h("span", { class: "del", textContent: `−${removed}` }),
    ),
    h("pre", {}, ...lines),
  );
}

/** 工具的输入输出，里面的网址和文件地址可以点。 */
export const outputBlock = (className: string, text: string, cwd: string): HTMLElement => h("pre", { class: className }, ...linkify(text, cwd, 60));

/** 工具结果里的图片：另存的数据，或结果本身就是一个图片地址。 */
function partImage(part: Extract<ChatToolContent, { type: "text" }>, locations: string[]): LinkTarget | undefined {
  if (part.image) return { kind: "stored", ref: part.image };
  const text = part.text.trim();
  if (text === "[图片]") {
    const file = locations.find(isImagePath);
    return file ? { kind: "file", path: file } : undefined;
  }
  if (text.includes("\n") || !/^(file:\/\/)?\//.test(text) || !isImagePath(text)) return undefined;
  return parseHref(text);
}

export function toolParts(content: ChatToolContent[], cwd: string, locations: string[] = []): HTMLElement[] {
  return content.map((part) => {
    if (part.type === "diff") return diffBlock(part, cwd);
    const image = partImage(part, locations);
    const output = () => outputBlock("chat-output", part.text, cwd);
    return image ? h("div", { class: "chat-gallery" }, chatImage(image, cwd, "图片", output)) : output();
  });
}

export function thoughtCard(text: string, cwd = ""): HTMLDetailsElement {
  return h(
    "details",
    { class: "chat-thought" },
    h("summary", {}, lucide(Brain), h("span", { textContent: "思考过程" })),
    h("div", {}, ...linkify(text, cwd)),
  );
}

function planCard(item: Extract<ChatItem, { type: "plan" }>): HTMLElement {
  const icons = { pending: Circle, in_progress: CircleDot, completed: CircleCheck };
  return h(
    "div",
    { class: "chat-plan" },
    h("strong", { textContent: `计划（${item.entries.filter((entry) => entry.status === "completed").length}/${item.entries.length}）` }),
    ...item.entries.map((entry) => h("div", { class: entry.status }, lucide(icons[entry.status]), h("span", { textContent: entry.content }))),
  );
}

export type ChatDiff = Extract<ChatToolContent, { type: "diff" }>;

const CHANGES_SHOWN = 5;

const counts = (added?: number, removed?: number): (HTMLElement | undefined)[] => [
  added ? h("span", { class: "add", textContent: `+${added}` }) : undefined,
  removed ? h("span", { class: "del", textContent: `−${removed}` }) : undefined,
];

/** 一行一个文件：有改动内容的点开看对比，打开文件由对话页处理。 */
function changeRow(file: ChatChange, cwd: string, diffs: ChatDiff[]): HTMLElement {
  const shown = relative(file.path, cwd);
  const slash = shown.lastIndexOf("/");
  const open = file.deleted ? undefined : h("button", { type: "button", class: "icon-button", title: "打开文件" }, lucide(ExternalLink));
  if (open) open.dataset.open = file.path;
  const head = [
    lucide(FileText),
    h("span", { class: "chat-file-name", textContent: shown.slice(slash + 1) || shown, title: file.path }),
    h("span", { class: "meta", textContent: shown.slice(0, Math.max(slash, 0)) }),
    file.deleted ? h("span", { class: "meta", textContent: "已删除" }) : undefined,
    ...counts(file.added, file.removed),
    open,
  ].filter((node): node is HTMLElement => !!node);
  const own = diffs.filter((diff) => file.path === diff.path || file.path.endsWith(`/${diff.path}`));
  if (!own.length) {
    const row = h("div", { class: "chat-change" }, h("div", { class: "chat-change-head" }, ...head));
    if (!file.deleted) row.dataset.open = file.path;
    return row;
  }
  return h("details", { class: "chat-change" }, h("summary", { class: "chat-change-head" }, ...head), ...own.map((diff) => diffBlock(diff, cwd)));
}

function changesCard(item: Extract<ChatItem, { type: "changes" }>, cwd: string, diffs: ChatDiff[]): HTMLElement {
  const rows = item.files.map((file) => changeRow(file, cwd, diffs));
  const total = (key: "added" | "removed") => item.files.reduce((sum, file) => sum + (file[key] ?? 0), 0);
  const rest = rows.slice(CHANGES_SHOWN);
  for (const row of rest) row.hidden = true;
  const more = h("button", { type: "button", class: "chat-change-more", textContent: `再显示 ${rest.length} 个` });
  more.onclick = () => {
    for (const row of rest) row.hidden = false;
    more.remove();
  };
  const reviewable = rows.filter((row): row is HTMLDetailsElement => row instanceof HTMLDetailsElement);
  const review = h("button", { type: "button", class: "chat-change-review", textContent: "审阅", title: "展开或收起所有改动对比" });
  review.onclick = () => {
    const open = !reviewable.every((row) => row.open);
    if (open) more.click();
    for (const row of reviewable) row.open = open;
  };
  return h(
    "div",
    { class: "chat-changes" },
    h(
      "div",
      { class: "chat-changes-head" },
      h("strong", { textContent: `${item.files.length} 个文件有改动` }),
      ...counts(total("added"), total("removed")),
      h("span", { class: "spacer" }),
      reviewable.length > 0 && review,
    ),
    ...rows,
    rest.length > 0 && more,
  );
}

/** 点击由对话页统一处理：弹出预览，右键有更多操作。 */
function fileLink(file: ChatFile): HTMLElement {
  const link = h(
    "button",
    { type: "button", class: "chat-file", title: `点击预览\n${file.path}` },
    lucide(file.folder ? Folder : FileText),
    h("span", { class: "chat-file-name", textContent: file.name }),
  );
  link.dataset.file = file.id;
  link.dataset.name = file.name;
  return link;
}

/** 工具调用不在这里画，见 chatActivity。 */
export type ChatMessage = Exclude<ChatItem, { type: "tool" }>;

let recoveryTimer = 0;

function paintRecovery(label: HTMLElement): void {
  const text = recoveryText(Number(label.dataset.resetAt), Date.now());
  if (label.textContent !== text) label.textContent = text;
}

/** 剩余时间跟着走。 */
function recoveryLine(stamp: number): HTMLElement {
  const label = h("span");
  label.dataset.resetAt = String(stamp);
  paintRecovery(label);
  recoveryTimer ||= window.setInterval(() => document.querySelectorAll<HTMLElement>(".chat-recovery [data-reset-at]").forEach(paintRecovery), 20_000);
  return h("div", { class: "chat-recovery" }, lucide(Clock), label);
}

/** 展开着的内置任务指令，重画后保持。 */
const openTasks = new Set<number>();

/** 内置任务的指令很长，默认只显示操作名称。 */
function taskBubble(item: Extract<ChatItem, { type: "user" }>, cwd: string): HTMLElement {
  const arrow = lucide(ChevronRight);
  arrow.classList.add("chat-task-arrow");
  const node = h(
    "details",
    { class: "chat-bubble chat-task-prompt", open: openTasks.has(item.at) },
    h("summary", { title: "查看发给 Agent 的完整指令" }, lucide(Bot), h("span", { textContent: item.task ?? "" }), arrow),
    h("div", {}, ...linkify(item.text, cwd)),
  );
  node.ontoggle = () => (node.open ? openTasks.add(item.at) : openTasks.delete(item.at));
  return node;
}

function body(item: ChatMessage, cwd: string, diffs: ChatDiff[]): HTMLElement {
  if (item.type === "changes") return changesCard(item, cwd, diffs);
  if (item.type === "notice") {
    // 以前记下的和从终端导入的提示没有恢复时间，从原文里读。
    const resetAt = item.resetAt ?? (item.tone === "error" ? resetFromText(item.text, item.at) : undefined);
    return h("div", { class: `chat-notice ${item.tone}` }, ...linkify(item.text, cwd), resetAt ? recoveryLine(resetAt) : undefined);
  }
  if (item.type === "user") {
    return h(
      "div",
      { class: "chat-user" },
      item.images?.length ? h("div", { class: "chat-images" }, ...item.images.map((image) => h("img", { src: imageSource(image), alt: "图片" }))) : undefined,
      item.files?.length ? h("div", { class: "chat-files" }, ...item.files.map(fileLink)) : undefined,
      item.task ? taskBubble(item, cwd) : item.text && h("div", { class: "chat-bubble" }, ...linkify(item.text, cwd)),
    );
  }
  if (item.type === "plan") return planCard(item);
  if (item.type === "assistant") return renderMarkdown(item.text, cwd);
  return thoughtCard(item.text, cwd);
}

/** 一条消息的外框；换了说话方时在前面标出是哪个工具。 */
export function itemShell(item: ChatItem, previous: ChatItem | undefined, content: HTMLElement): HTMLElement {
  const speaker = item.type !== "user" && (!previous || previous.type === "user" || previous.agent !== item.agent);
  return h(
    "div",
    { class: `chat-item ${item.type}` },
    speaker ? h("div", { class: "chat-speaker", textContent: toolName(item.agent, item.cli) }) : undefined,
    content,
  );
}

export function renderItem(item: ChatMessage, cwd: string, previous: ChatItem | undefined, diffs: ChatDiff[] = []): HTMLElement {
  return itemShell(item, previous, body(item, cwd, diffs));
}
