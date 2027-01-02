// 对话消息的绘制：回复、思考过程、工具卡片、改动对比和计划清单。
import { structuredPatch } from "diff";
import {
  ArrowRightLeft,
  Brain,
  Check,
  Circle,
  CircleCheck,
  CircleDot,
  FilePen,
  FileText,
  Folder,
  FolderInput,
  Globe,
  Search,
  SquareTerminal,
  Trash2,
  Wrench,
  X,
  type IconNode,
} from "lucide";
import type { ChatFile, ChatImage, ChatItem, ChatToolContent } from "../core/chats";
import { h } from "./dom";
import { lucide } from "./lucideIcon";
import { renderMarkdown } from "./markdown";
import { toolName } from "./store";

const DIFF_LINES = 400;

const KIND_ICON: Record<string, IconNode> = {
  read: FileText,
  edit: FilePen,
  delete: Trash2,
  move: FolderInput,
  search: Search,
  execute: SquareTerminal,
  think: Brain,
  fetch: Globe,
  switch_mode: ArrowRightLeft,
  other: Wrench,
};

export const imageSource = (image: ChatImage) => `data:${image.mimeType};base64,${image.data}`;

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
      h("span", { class: "path", textContent: relative(part.path, cwd), title: part.path }),
      h("span", { class: "add", textContent: `+${added}` }),
      h("span", { class: "del", textContent: `−${removed}` }),
    ),
    h("pre", {}, ...lines),
  );
}

export function toolParts(content: ChatToolContent[], cwd: string): HTMLElement[] {
  return content.map((part) => (part.type === "diff" ? diffBlock(part, cwd) : h("pre", { class: "chat-output", textContent: part.text })));
}

function statusMark(status: string): HTMLElement {
  if (status === "completed") return h("span", { class: "chat-status ok", title: "完成" }, lucide(Check));
  if (status === "failed") return h("span", { class: "chat-status fail", title: "失败" }, lucide(X));
  return h("span", { class: "spinner", title: "进行中" });
}

function toolCard(item: Extract<ChatItem, { type: "tool" }>, cwd: string): HTMLElement {
  const location = item.locations[0] ? relative(item.locations[0], cwd) : "";
  const body = [
    item.input && h("pre", { class: "chat-input", textContent: item.input }),
    ...toolParts(item.content, cwd),
    !item.content.length && item.output ? h("pre", { class: "chat-output", textContent: item.output }) : undefined,
  ];
  return h(
    "details",
    { class: `chat-tool ${item.status}`, open: item.content.some((part) => part.type === "diff") },
    h(
      "summary",
      {},
      lucide(KIND_ICON[item.kind] ?? Wrench),
      h("span", { class: "label", textContent: item.title }),
      location && !item.title.includes(location) && h("span", { class: "meta", textContent: location }),
      statusMark(item.status),
    ),
    h("div", { class: "chat-tool-body" }, ...body),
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

/** 点击由对话页统一处理：在访达中定位。 */
function fileLink(file: ChatFile): HTMLElement {
  const link = h(
    "button",
    { type: "button", class: "chat-file", title: `在访达中显示\n${file.path}` },
    lucide(file.folder ? Folder : FileText),
    h("span", { class: "chat-file-name", textContent: file.name }),
  );
  link.dataset.file = file.id;
  return link;
}

function body(item: ChatItem, cwd: string): HTMLElement {
  if (item.type === "notice") return h("div", { class: `chat-notice ${item.tone}`, textContent: item.text });
  if (item.type === "user") {
    return h(
      "div",
      { class: "chat-user" },
      item.images?.length ? h("div", { class: "chat-images" }, ...item.images.map((image) => h("img", { src: imageSource(image), alt: "图片" }))) : undefined,
      item.files?.length ? h("div", { class: "chat-files" }, ...item.files.map(fileLink)) : undefined,
      item.text && h("div", { class: "chat-bubble", textContent: item.text }),
    );
  }
  if (item.type === "tool") return toolCard(item, cwd);
  if (item.type === "plan") return planCard(item);
  if (item.type === "assistant") return renderMarkdown(item.text, cwd);
  return h(
    "details",
    { class: "chat-thought" },
    h("summary", {}, lucide(Brain), h("span", { textContent: "思考过程" })),
    h("div", { textContent: item.text }),
  );
}

/** 换了说话方时在前面标出是哪个工具。 */
export function renderItem(item: ChatItem, cwd: string, previous: ChatItem | undefined): HTMLElement {
  const speaker = item.type !== "user" && (!previous || previous.type === "user" || previous.agent !== item.agent || previous.cli !== item.cli);
  return h(
    "div",
    { class: `chat-item ${item.type}` },
    speaker ? h("div", { class: "chat-speaker", textContent: toolName(item.agent, item.cli) }) : undefined,
    body(item, cwd),
  );
}
