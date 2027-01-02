// 对话里的链接：网址到虚拟机浏览器打开，文件地址在标签页打开，文件和图片弹出预览。
import { ArrowLeft, FileText, Folder, X } from "lucide";
import { isBinaryPath, isImagePath, isMediaPath, isOfficePath, resolvePath, type LinkTarget, type LocatedFile } from "../core/chatLinks";
import type { FileEntry } from "../core/files";
import { hostUrlForGuestLink } from "../core/hostLink";
import { isVmPath, vmPathOf } from "../core/vmPath";
import { tabId } from "../core/workspaceTabs";
import type { ChatPreview } from "../main/chatPreview";
import { openInBrowser } from "./browserView";
import { zoomImage, type ZoomAction } from "./chatImages";
import { dialog, h, menu, toast, type MenuItem } from "./dom";
import { errorText, jumpToLine } from "./fileEditor";
import { lucide, lucideButton } from "./lucideIcon";
import { previewHref, renderMarkdown, setLinkHooks } from "./markdown";
import { parseCsv, prettyJson, previewKind } from "./preview";
import { changed, refresh, show, state } from "./store";
import { inside, revealTab, workspace } from "./workspaceState";

export interface LinkContext {
  chat: string;
  cwd: string;
  scope: string;
  accountId: string;
}

let context: () => LinkContext = () => ({ chat: "", cwd: workspace.project, scope: workspace.project, accountId: "" });

/** 对话页告诉这里当前是哪段对话。 */
export function setLinkContext(next: () => LinkContext): void {
  context = next;
}

const fail = (err: unknown) => toast(errorText(err));
const baseName = (file: string) => file.replace(/\/$/, "").slice(file.replace(/\/$/, "").lastIndexOf("/") + 1) || file;
const dirName = (file: string) => file.slice(0, Math.max(file.lastIndexOf("/"), 0)) || "/";
const inWorkspace = (file: string) => (state.status?.config.workspaces ?? []).some((root) => inside(file, root));

function sizeLabel(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

const copy = (text: string) => void window.cagemate.files.copyText(text).then(() => toast("已复制"), fail);

// ---- 网址 ----

function openWeb(url: string): void {
  closePreview();
  const { accountId } = context();
  if (!state.status?.vm.running) {
    toast("虚拟机未启动，无法在浏览器中打开");
    return;
  }
  void openInBrowser(url, accountId).catch(fail);
  // 已经并排显示时留在原处。
  if (!(state.view === "workspace" && state.split)) show("browser");
}

async function openHost(url: string): Promise<void> {
  try {
    await refresh();
    await window.cagemate.openHostLink(hostUrlForGuestLink(url, state.status?.ports ?? [], state.status?.config.forwardPorts ?? false));
  } catch (err) {
    fail(err);
  }
}

// ---- 定位 ----

/** vm: 开头的目录来自虚拟机文件的预览。 */
function query(base: string, file: string): [string, string] {
  if (!isVmPath(base)) return [base, file];
  return [vmPathOf(base), file.startsWith("~") ? file : resolvePath(vmPathOf(base), file)];
}

const KNOWN_TTL = 15_000;
const known = new Map<string, { at: number; found: Promise<LocatedFile | undefined> }>();
const batches = new Map<string, Map<string, (found: LocatedFile | undefined) => void>>();

function check(base: string, file: string): Promise<LocatedFile | undefined> {
  const [cwd, target] = query(base, file);
  const key = `${cwd}\n${target}`;
  const cached = known.get(key);
  if (cached && Date.now() - cached.at < KNOWN_TTL) return cached.found;
  const found = new Promise<LocatedFile | undefined>((resolve) => {
    let batch = batches.get(cwd);
    if (!batch) {
      const pending = (batch = new Map());
      batches.set(cwd, pending);
      setTimeout(() => {
        batches.delete(cwd);
        const names = [...pending.keys()];
        for (let i = 0; i < names.length; i += 400) {
          const part = names.slice(i, i + 400);
          void window.cagemate.chats
            .locate(cwd, part)
            .catch(() => ({}) as Record<string, LocatedFile>)
            .then((hits) => part.forEach((name) => pending.get(name)!(hits[name])));
        }
      }, 30);
    }
    batch.set(target, resolve);
  });
  if (known.size > 3000) known.clear();
  known.set(key, { at: Date.now(), found });
  return found;
}

const settled = new Map<string, LocatedFile>();

async function locate(base: string, file: string, anchor?: HTMLElement): Promise<LocatedFile | undefined> {
  const found = await window.cagemate.chats.locateOne(...query(base, file));
  if (!found.others?.length || !anchor) return found;
  return new Promise((resolve) => {
    menu(
      anchor,
      found.others!.map((path) => ({
        label: path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path,
        title: path,
        action: () => resolve({ path, shown: path, kind: found.kind }),
      })),
    );
  });
}

// ---- 打开与预览 ----

interface Subject {
  file: LocatedFile;
  name: string;
  /** 附件凭编号读取。 */
  attachment?: { chainId: string; fileId: string };
  line?: number;
}

const subjectOf = (file: LocatedFile, line?: number): Subject => ({ file, name: baseName(file.shown), ...(line ? { line } : {}) });

function openTab(subject: Subject): void {
  closePreview();
  if (subject.line) jumpToLine(subject.file.path, subject.line);
  revealTab(workspace.project || context().scope, tabId("file", subject.file.path));
  if (state.view !== "workspace") show("workspace");
  else changed();
}

function revealer(subject: Subject): (() => void) | undefined {
  const { attachment, file } = subject;
  if (attachment) return () => void window.cagemate.chats.revealFile(attachment.chainId, attachment.fileId).catch(fail);
  if (file.path && !isVmPath(file.path)) return () => void window.cagemate.files.reveal(file.path).catch(fail);
  return undefined;
}

const load = (subject: Subject): Promise<ChatPreview> => window.cagemate.chats.preview(subject.attachment ?? { path: subject.file.path });

function zoomActions(subject: Subject): ZoomAction[] {
  const reveal = revealer(subject);
  return [
    ...(subject.file.path ? [{ label: "在标签页打开", run: () => openTab(subject) }] : []),
    ...(reveal ? [{ label: "在访达中显示", run: reveal }] : []),
  ];
}

/** 标签页里看不了的格式改用预览。 */
function tabless(subject: Subject): boolean {
  const { name, file } = subject;
  if (!file.path || file.kind === "dir" || isOfficePath(name) || isBinaryPath(name)) return true;
  if (isImagePath(name)) return !/\.(png|jpe?g|gif|webp|bmp|ico|svg)$/i.test(name);
  return isVmPath(file.path) && (isMediaPath(name) || /\.html?$/i.test(name));
}

function activate(subject: Subject, mode: "open" | "preview"): void {
  if (mode === "open" && !tabless(subject)) openTab(subject);
  else void preview(subject);
}

async function preview(subject: Subject, back?: Subject): Promise<void> {
  if (subject.file.kind === "file" && isImagePath(subject.name)) {
    try {
      const { content } = await load(subject);
      if (content.dataUrl) return zoomImage(content.dataUrl, zoomActions(subject), subject.name);
      return showPreview(subject, back, { content });
    } catch (err) {
      return fail(err);
    }
  }
  showPreview(subject, back);
}

export async function previewAttachment(fileId: string, name: string): Promise<void> {
  const attachment = { chainId: context().chat, fileId };
  try {
    const file = await window.cagemate.chats.attachment(attachment.chainId, fileId);
    await preview({ file, name, attachment });
  } catch (err) {
    fail(err);
  }
}

export function attachmentMenu(event: MouseEvent, anchor: HTMLElement, fileId: string, name: string): void {
  event.preventDefault();
  const attachment = { chainId: context().chat, fileId };
  void window.cagemate.chats.attachment(attachment.chainId, fileId).then((file) => showMenu(event, anchor, fileMenu({ file, name, attachment })), fail);
}

function showMenu(event: MouseEvent, anchor: HTMLElement, items: MenuItem[]): void {
  menu(anchor, items, false, false, { x: event.clientX, y: event.clientY });
}

function fileMenu(subject: Subject): MenuItem[] {
  const reveal = revealer(subject);
  return [
    { label: "预览", action: () => void preview(subject) },
    ...(subject.file.path && subject.file.kind === "file" ? [{ label: "在标签页打开", action: () => openTab(subject) }] : []),
    ...(reveal ? [{ label: "在访达中显示", action: reveal }] : []),
    { label: "复制路径", action: () => copy(subject.file.shown) },
  ];
}

let closePreview: () => void = () => undefined;

const note = (text: string, detail = "", error = false) =>
  h("div", { class: "files-empty" }, h("p", { class: error ? "error" : "", textContent: text }), detail && h("p", { class: "muted", textContent: detail }));

const CSV_ROWS = 1000;

function frame(src: string, sandbox?: string): HTMLIFrameElement {
  const node = h("iframe", { class: "files-frame", src });
  if (sandbox !== undefined) node.setAttribute("sandbox", sandbox);
  return node;
}

function previewBody(subject: Subject, { content, url, view }: ChatPreview, source: boolean): HTMLElement[] {
  const text = content.text;
  const cut = content.truncated ? [h("div", { class: "files-note", textContent: "文件较大，只显示开头一部分" })] : [];
  const plain = (value: string) => [...cut, h("pre", { class: "chat-preview-text", textContent: value })];
  if (content.dataUrl) return [h("div", { class: "files-image" }, h("img", { src: content.dataUrl, alt: content.name }))];
  if (source && text != null) return plain(text);
  if (url && view === "html") {
    // 项目里的网页要带着旁边的脚本和样式；办公文档转出来的网页不需要脚本。
    const local = !isOfficePath(content.name) && !!subject.file.path && !isVmPath(subject.file.path);
    return [frame(local ? previewHref(subject.file.path) : url, isOfficePath(content.name) ? "" : "allow-scripts")];
  }
  if (url && view === "pdf") return [frame(url)];
  if (url && (view === "audio" || view === "video")) return [h("div", { class: "files-media" }, h(view, { src: url, controls: true }))];
  if (text == null) return [note(content.kind === "too-large" ? "文件太大，无法在这里预览" : "这种文件无法预览", `${content.name} · ${sizeLabel(content.size)}`)];
  const kind = previewKind(content.name, content.kind);
  if (kind === "markdown") return [...cut, renderMarkdown(text, dirName(subject.file.path || subject.file.shown), false)];
  if (kind === "json" && !content.truncated) return plain(prettyJson(text));
  if (kind === "csv" || /\.tsv$/i.test(content.name)) {
    const [head, ...rows] = kind === "csv" ? parseCsv(text) : text.split(/\r?\n/).filter(Boolean).map((row) => row.split("\t"));
    return [
      ...cut,
      ...(rows.length > CSV_ROWS ? [h("div", { class: "files-note", textContent: `共 ${rows.length} 行，只显示前 ${CSV_ROWS} 行` })] : []),
      h(
        "div",
        { class: "files-csv" },
        h(
          "table",
          {},
          head && h("thead", {}, h("tr", {}, ...head.map((cell) => h("th", { textContent: cell })))),
          h("tbody", {}, ...rows.slice(0, CSV_ROWS).map((row) => h("tr", {}, ...row.map((cell) => h("td", { textContent: cell }))))),
        ),
      ),
    ];
  }
  return plain(text);
}

const entrySubject = (entry: FileEntry): Subject => subjectOf({ path: entry.path, shown: vmPathOf(entry.path), kind: entry.kind === "dir" ? "dir" : "file" });

function showPreview(subject: Subject, back?: Subject, ready?: ChatPreview): void {
  const body = h("div", { class: "chat-preview-body" }, note("正在读取…"));
  const where = `${isVmPath(subject.file.path) ? "虚拟机 " : ""}${subject.file.shown}`;
  const meta = h("span", { class: "chat-preview-path", textContent: where, title: where });
  const tools = h("div", { class: "chat-preview-tools" });
  const action = (label: string, run: () => void) => h("button", { type: "button", textContent: label, onclick: run });
  const reveal = revealer(subject);
  const common = [
    subject.file.path && subject.file.kind === "file" && action("在标签页打开", () => openTab(subject)),
    reveal && action("在访达中显示", reveal),
    action("复制路径", () => copy(subject.file.shown)),
  ].filter((node): node is HTMLButtonElement => !!node);
  tools.append(...common);
  const close = () => closePreview();
  const panel = h(
    "div",
    { class: "chat-preview" },
    h(
      "div",
      { class: "chat-preview-head" },
      back && lucideButton(ArrowLeft, "返回", () => void preview(back)),
      h("div", { class: "chat-preview-title" }, h("strong", { textContent: subject.name }), meta),
      tools,
      lucideButton(X, "关闭", close),
    ),
    body,
  );
  const dismiss = dialog(subject.name, panel, [], () => (closePreview = () => undefined));
  closePreview = () => {
    dismiss();
    closePreview = () => undefined;
  };

  const paint = (loaded: ChatPreview) => {
    meta.textContent = `${where} · ${sizeLabel(loaded.content.size)}`;
    let source = false;
    const draw = () => body.replaceChildren(...previewBody(subject, loaded, source));
    const kind = previewKind(loaded.content.name, loaded.content.kind);
    if (loaded.content.text != null && (kind !== "text" || /\.tsv$/i.test(loaded.content.name))) {
      const toggle = action("源码", () => {
        source = !source;
        toggle.textContent = source ? "预览" : "源码";
        draw();
      });
      tools.prepend(toggle);
    }
    draw();
  };
  const failed = (err: unknown) => body.replaceChildren(note(errorText(err), "", true));

  if (subject.file.kind === "dir") {
    if (!subject.file.path) return body.replaceChildren(note("这个文件夹不在项目里，无法预览"));
    void window.cagemate.files.list(subject.file.path).then((listing) => {
      if (!listing.entries.length) return body.replaceChildren(note("文件夹是空的"));
      body.replaceChildren(
        h(
          "div",
          { class: "chat-preview-list" },
          ...listing.entries.map((entry) =>
            h(
              "button",
              { type: "button", disabled: entry.kind === "other", onclick: () => void preview(entrySubject(entry), subject) },
              lucide(entry.kind === "dir" ? Folder : FileText),
              h("span", { class: "chat-file-name", textContent: entry.name }),
              entry.kind === "file" && h("span", { class: "muted", textContent: sizeLabel(entry.size) }),
            ),
          ),
        ),
      );
    }, failed);
  } else if (ready) paint(ready);
  else void load(subject).then(paint, failed);
}

// ---- 图片 ----

const stored = new Map<string, Promise<string | null>>();

function storedImage(ref: string): Promise<string | null> {
  let found = stored.get(ref);
  if (!found) {
    const chat = context().chat;
    const read = () => window.cagemate.api<{ text: string | null }>("POST", "/chats/texts", { chainId: chat, id: ref }).then(({ text }) => text);
    // 刚收到的图片可能还在保存。
    found = read()
      .then((text) => text ?? new Promise((resolve) => setTimeout(resolve, 800)).then(read))
      .then((text) => (text && /^data:image\/(png|jpeg|gif|webp);base64,/.test(text) ? text : null))
      .catch(() => null)
      .then((text) => {
        if (!text) stored.delete(ref);
        return text;
      });
    stored.set(ref, found);
    if (stored.size > 20) stored.delete(stored.keys().next().value!);
  }
  return found;
}

const thumbs = new Map<string, { at: number; src: Promise<string | null> }>();

function fileImage(file: LocatedFile): Promise<string | null> {
  if (!isVmPath(file.path) && /\.(png|jpe?g|gif|webp|bmp|ico|svg)$/i.test(file.path)) return Promise.resolve(previewHref(file.path));
  const cached = thumbs.get(file.path);
  if (cached && Date.now() - cached.at < 60_000) return cached.src;
  const src = window.cagemate.chats.preview({ path: file.path }).then(({ content }) => content.dataUrl ?? null, () => null);
  thumbs.set(file.path, { at: Date.now(), src });
  if (thumbs.size > 20) thumbs.delete(thumbs.keys().next().value!);
  return src;
}

/** 图片加载完撑开时，原本停在底部的对话仍停在底部。 */
function keepBottom(img: HTMLImageElement): void {
  img.addEventListener("load", () => {
    const scroll = img.closest<HTMLElement>(".chat-scroll");
    if (scroll && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight - img.offsetHeight < 80) scroll.scrollTop = scroll.scrollHeight;
  });
}

/** 对话里的一张图片，点开大图；读不到时换成 fallback。 */
export function chatImage(target: LinkTarget, base: string, alt: string, fallback?: () => HTMLElement): HTMLElement {
  const img = h("img", { class: "chat-picture", alt: alt || "图片", title: alt || "点击放大", hidden: true });
  keepBottom(img);
  const missing = () => img.replaceWith(fallback ? fallback() : h("span", { class: "chat-picture-missing", textContent: `[图片${alt && alt !== "图片" ? `：${alt}` : ""}]` }));
  img.onerror = missing;
  const fill = (src: string | null, subject?: Subject) => {
    if (!src) return missing();
    img.src = src;
    img.hidden = false;
    img.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      zoomImage(src, subject ? zoomActions(subject) : [], subject?.name ?? "");
    };
    if (subject)
      img.oncontextmenu = (event) => {
        event.preventDefault();
        showMenu(event, img, fileMenu(subject));
      };
  };
  if (target.kind === "stored") void storedImage(target.ref).then((src) => fill(src));
  else if (target.kind === "file") {
    const [cwd, file] = query(base, target.path);
    const full = resolvePath(cwd, file);
    // 项目里的图片直接显示，重画时不闪。
    if (!file.startsWith("~") && inWorkspace(full) && /\.(png|jpe?g|gif|webp|bmp|ico|svg)$/i.test(full)) fill(previewHref(full), subjectOf({ path: full, shown: full, kind: "file" }));
    else void check(base, target.path).then(async (found) => (found?.kind === "file" ? fill(await fileImage(found), subjectOf(found)) : missing()));
  } else queueMicrotask(missing);
  return img;
}

// ---- 链接 ----

type Mode = "open" | "preview";

function run(target: LinkTarget, base: string, mode: Mode, event: MouseEvent | KeyboardEvent, anchor: HTMLElement): void {
  if (target.kind === "web") {
    if (event.metaKey || event.ctrlKey) void openHost(target.url);
    else openWeb(target.url);
  } else if (target.kind === "stored") {
    void storedImage(target.ref).then((src) => (src ? zoomImage(src) : toast("图片已不存在")));
  } else {
    void locate(base, target.path, anchor).then((found) => found && activate(subjectOf(found, target.line), mode), fail);
  }
}

/** 给节点挂上点击和右键菜单。 */
export function bindLink(node: HTMLElement, target: LinkTarget, base: string, mode: Mode = "open"): HTMLElement {
  node.classList.add("chat-link");
  node.setAttribute("role", "link");
  node.tabIndex = 0;
  if (target.kind === "web") node.title = `${target.url}\n点击在浏览器中打开，⌘ 点击在本机浏览器打开`;
  else if (target.kind === "file") node.title = `${target.path}${target.line ? `:${target.line}` : ""}`;
  node.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const selection = getSelection();
    if (selection && !selection.isCollapsed && node.contains(selection.anchorNode)) return;
    run(target, base, mode, event, node);
  });
  node.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    event.stopPropagation();
    run(target, base, mode, event, node);
  });
  node.addEventListener("contextmenu", (event) => {
    if (target.kind === "stored") return;
    event.preventDefault();
    event.stopPropagation();
    if (target.kind === "web") {
      showMenu(event, node, [
        { label: "在浏览器中打开", action: () => openWeb(target.url) },
        { label: "在本机浏览器打开", action: () => void openHost(target.url) },
        { label: "复制链接", action: () => copy(target.url) },
      ]);
    } else void locate(base, target.path).then((found) => found && showMenu(event, node, fileMenu(subjectOf(found, target.line))), fail);
  });
  return node;
}

export function fileLinkNode(file: string, base: string, children: (Node | string)[], className = ""): HTMLElement {
  return bindLink(h("span", { class: className }, ...children), { kind: "file", path: file }, base);
}

export function openFile(file: string, base: string): void {
  void locate(base, file).then((found) => found && activate(subjectOf(found), "open"), fail);
}

export function initChatLinks(): void {
  window.cagemate.onPreviewLink((url, host) => (host ? void openHost(url) : openWeb(url)));
  setLinkHooks({
    link(target, base, children, { mode, check: verify }) {
      const node = h("span", { class: verify ? "chat-maybe-link" : "md-link" }, ...children);
      if (!verify || target.kind !== "file") return bindLink(node, target, base, mode);
      // 正文里像地址的文字，确认文件存在才变成链接。
      const key = `${base}\n${target.path}`;
      const enable = () => {
        node.classList.remove("chat-maybe-link");
        bindLink(node, target, base, mode);
      };
      if (settled.has(key)) enable();
      else
        void check(base, target.path).then((found) => {
          if (!found) return;
          if (settled.size > 3000) settled.clear();
          settled.set(key, found);
          enable();
        });
      return node;
    },
    image: (target, base, alt) => chatImage(target, base, alt),
  });
}
