// 文件标签的内容：查看、编辑、预览和页内查找。草稿按路径保存，切换项目和标签都不丢。
import type { FileContent } from "../core/files";
import { isVmPath } from "../core/vmPath";
import { $, h, iconButton, keyed, toast } from "./dom";
import {
  clearDomHits,
  collectHits,
  domText,
  firstHitFrom,
  highlightDomHits,
  paintSourceHits,
  syncFindLayer,
  type FindHit,
} from "./fileFind";
import { previewHref, renderMarkdown } from "./markdown";
import { parseCsv, prettyJson, previewKind } from "./preview";
import { changed } from "./store";

const files = {
  active: "",
  contents: new Map<string, FileContent>(),
  contentError: new Map<string, string>(),
  reading: new Set<string>(),
  /** 用源码方式查看的文件。 */
  source: new Set<string>(),
  drafts: new Map<string, string>(),
  saving: new Set<string>(),
  find: {
    open: false,
    query: "",
    caseSensitive: false,
    wholeWord: false,
    regex: false,
    index: 0,
    hits: [] as FindHit[],
    error: "",
    reveal: false,
  },
};

let dirtyListener: () => void = () => undefined;

/** 未保存状态变化时通知标签栏。 */
export function onDirtyChange(listener: () => void): void {
  dirtyListener = listener;
}

function sizeLabel(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10_240 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export function errorText(err: unknown): string {
  return (err as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, "");
}

function editorText(path: string, fallback: string): string {
  return files.drafts.get(path) ?? fallback;
}

export function isDirty(path: string): boolean {
  const draft = files.drafts.get(path);
  if (draft == null) return false;
  return draft !== (files.contents.get(path)?.text ?? "");
}

async function loadContent(file: string): Promise<void> {
  if (files.reading.has(file) || files.contents.has(file) || files.contentError.has(file)) return;
  files.reading.add(file);
  try {
    const content = await window.cagemate.files.read(file);
    files.contents.set(file, content);
  } catch (err) {
    files.contentError.set(file, errorText(err));
  } finally {
    files.reading.delete(file);
    changed();
  }
}

/** 重新切到一个文件时再读一次，agent 可能已经改过它。有草稿时保留原内容。 */
async function refreshContent(file: string): Promise<void> {
  if (files.reading.has(file) || isDirty(file)) return;
  try {
    const content = await window.cagemate.files.read(file);
    if (isDirty(file)) return;
    if (jumped?.path === file && files.contents.get(file)?.mtime !== content.mtime) jumps.set(file, jumped.line);
    files.contents.set(file, content);
    files.contentError.delete(file);
  } catch (err) {
    files.contentError.set(file, errorText(err));
    files.contents.delete(file);
  }
  changed();
}

/** 打开文件后要跳到的行。 */
const jumps = new Map<string, number>();
let jumped: { path: string; line: number } | undefined;

export function jumpToLine(path: string, line: number): void {
  jumps.set(path, line);
  files.source.add(path);
}

function applyJump(path: string): void {
  const line = jumps.get(path);
  const editor = line && viewerEditor();
  if (!line || !editor) return;
  jumps.delete(path);
  jumped = { path, line };
  requestAnimationFrame(() => {
    const lines = editor.value.split("\n");
    const index = Math.min(line, lines.length) - 1;
    const start = lines.slice(0, index).reduce((sum, item) => sum + item.length + 1, 0);
    editor.focus({ preventScroll: true });
    revealSourceHit(editor, { start, end: start + lines[index]!.length });
    editor.dispatchEvent(new Event("select"));
  });
}

/** 丢掉一个文件的内容和草稿。 */
export function discardFile(path: string): void {
  jumps.delete(path);
  files.contents.delete(path);
  files.contentError.delete(path);
  files.drafts.delete(path);
  files.source.delete(path);
  if (files.active === path) files.active = "";
}

export function discardUnder(target: string): void {
  for (const path of new Set([...files.contents.keys(), ...files.drafts.keys(), ...files.contentError.keys()])) {
    if (path === target || path.startsWith(`${target}/`)) discardFile(path);
  }
}

export function renameDrafts(from: string, to: string): void {
  for (const [path, draft] of [...files.drafts]) {
    if (path !== from && !path.startsWith(`${from}/`)) continue;
    files.drafts.delete(path);
    files.drafts.set(`${to}${path.slice(from.length)}`, draft);
  }
  files.contents.clear();
  files.contentError.clear();
}

export async function saveFile(path: string): Promise<void> {
  const content = files.contents.get(path);
  if (!content || content.kind !== "text" || content.truncated) {
    toast("这个文件不能保存");
    return;
  }
  if (!isDirty(path) || files.saving.has(path)) return;
  files.saving.add(path);
  renderCrumb();
  try {
    const next = await window.cagemate.files.write(path, editorText(path, content.text ?? ""));
    files.contents.set(path, next);
    files.drafts.delete(path);
    files.contentError.delete(path);
    toast("已保存");
  } catch (err) {
    toast(errorText(err));
  } finally {
    files.saving.delete(path);
    dirtyListener();
    changed();
  }
}

function previewFrame(src: string, sandbox?: string): HTMLIFrameElement {
  const frame = h("iframe", { class: "files-frame", src });
  if (sandbox) frame.setAttribute("sandbox", sandbox);
  return frame;
}

/** 虚拟机里的网页、PDF 和音视频没有预览通道，按文本或二进制处理。 */
function previewType(content: FileContent): ReturnType<typeof previewKind> {
  const kind = previewKind(content.name, content.kind);
  return isVmPath(content.path) && (kind === "html" || kind === "pdf" || kind === "media") ? "text" : kind;
}

function canPreview(content: FileContent | undefined): boolean {
  if (!content || content.truncated) return false;
  const kind = previewType(content);
  return kind !== "text" && kind !== "image";
}

function lineCount(text: string): number {
  return Math.max(text.split("\n").length, 1);
}

function caretLine(editor: HTMLTextAreaElement): number {
  return editor.value.slice(0, editor.selectionStart).split("\n").length;
}

function fillGutter(gutter: HTMLElement, count: number): void {
  if (gutter.childElementCount === count) return;
  gutter.replaceChildren(
    ...Array.from({ length: count }, (_, index) => h("div", { class: "files-gutter-line", textContent: String(index + 1) })),
  );
  gutter.style.minWidth = `${Math.max(44, String(count).length * 10 + 22)}px`;
}

function sourceView(path: string, text: string, readOnly = false): HTMLElement {
  const value = readOnly ? text : editorText(path, text);
  const gutter = h("div", { class: "files-gutter" });
  const highlight = h("div", { class: "files-current-line" });
  const findLayer = h("div", { class: "files-find-layer", ariaHidden: "true" }, h("pre"));
  const editor = h("textarea", {
    class: "files-text",
    value,
    spellcheck: false,
    readOnly,
    wrap: "off",
  });
  const syncEditor = () => {
    const count = lineCount(editor.value);
    const active = Math.min(caretLine(editor), count);
    fillGutter(gutter, count);
    for (const [index, line] of [...gutter.children].entries()) {
      line.classList.toggle("active", index + 1 === active);
    }
    gutter.scrollTop = editor.scrollTop;
    const style = getComputedStyle(editor);
    const lineHeight = Number.parseFloat(style.lineHeight);
    const padTop = Number.parseFloat(style.paddingTop);
    highlight.style.height = `${lineHeight}px`;
    highlight.style.transform = `translateY(${padTop + (active - 1) * lineHeight - editor.scrollTop}px)`;
    syncFindLayer(findLayer, editor);
  };
  fillGutter(gutter, lineCount(value));
  editor.addEventListener("scroll", syncEditor);
  editor.addEventListener("click", syncEditor);
  editor.addEventListener("keyup", syncEditor);
  editor.addEventListener("select", syncEditor);
  editor.addEventListener("focus", syncEditor);
  editor.addEventListener("input", () => {
    if (!readOnly) {
      const before = isDirty(path);
      files.drafts.set(path, editor.value);
      if (before !== isDirty(path)) dirtyListener();
      renderCrumb();
    }
    syncEditor();
    if (files.find.open) applyFind(false);
  });
  editor.addEventListener("keydown", (event) => {
    if (event.key !== "Tab" || readOnly) return;
    event.preventDefault();
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    editor.value = `${editor.value.slice(0, start)}\t${editor.value.slice(end)}`;
    editor.selectionStart = editor.selectionEnd = start + 1;
    editor.dispatchEvent(new Event("input"));
  });
  queueMicrotask(() => {
    syncEditor();
    if (files.find.open) applyFind(false);
  });
  return h("div", { class: "files-editor" }, gutter, h("div", { class: "files-pane" }, highlight, findLayer, editor));
}

function findQuery() {
  return {
    text: files.find.query,
    caseSensitive: files.find.caseSensitive,
    wholeWord: files.find.wholeWord,
    regex: files.find.regex,
  };
}

function viewerEditor(): HTMLTextAreaElement | undefined {
  return $("files-viewer").querySelector<HTMLTextAreaElement>(".files-text") ?? undefined;
}

function viewerPreview(): HTMLElement | undefined {
  return $("files-viewer").querySelector<HTMLElement>(".files-markdown, .files-csv") ?? undefined;
}

function selectedFindSeed(): string {
  const editor = viewerEditor();
  if (editor && editor.selectionStart !== editor.selectionEnd) {
    const selected = editor.value.slice(editor.selectionStart, editor.selectionEnd);
    if (selected && !selected.includes("\n")) return selected;
  }
  const selected = window.getSelection()?.toString() ?? "";
  if (selected && !selected.includes("\n") && $("files-viewer").contains(window.getSelection()?.anchorNode ?? null)) {
    return selected;
  }
  return "";
}

function caretOffset(): number {
  return viewerEditor()?.selectionStart ?? 0;
}

function revealSourceHit(editor: HTMLTextAreaElement, hit: FindHit): void {
  editor.setSelectionRange(hit.start, hit.end);
  const before = editor.value.slice(0, hit.start);
  const line = before.split("\n").length;
  const style = getComputedStyle(editor);
  const lineHeight = Number.parseFloat(style.lineHeight);
  const padTop = Number.parseFloat(style.paddingTop);
  const top = padTop + (line - 1) * lineHeight;
  if (top < editor.scrollTop + lineHeight || top > editor.scrollTop + editor.clientHeight - lineHeight * 2) {
    editor.scrollTop = Math.max(0, top - editor.clientHeight / 3);
  }
  const lineStart = before.lastIndexOf("\n") + 1;
  const column = hit.start - lineStart;
  const charWidth = 7.2;
  const left = 16 + column * charWidth;
  if (left < editor.scrollLeft + 24 || left > editor.scrollLeft + editor.clientWidth - 48) {
    editor.scrollLeft = Math.max(0, left - editor.clientWidth / 3);
  }
  const layer = editor.parentElement?.querySelector<HTMLElement>(".files-find-layer");
  if (layer) syncFindLayer(layer, editor);
  editor.dispatchEvent(new Event("select"));
}

function paintFindCount(): void {
  const count = $("files-find").querySelector<HTMLElement>(".files-find-count");
  const input = $("files-find").querySelector<HTMLInputElement>(".files-find-input");
  if (!count || !input) return;
  input.classList.toggle("invalid", !!files.find.error);
  input.title = files.find.error;
  if (!files.find.query) {
    count.textContent = "";
    count.classList.remove("miss");
    return;
  }
  if (files.find.error || !files.find.hits.length) {
    count.textContent = "无结果";
    count.classList.add("miss");
    return;
  }
  count.textContent = `${files.find.index + 1} / ${files.find.hits.length}`;
  count.classList.remove("miss");
}

function clearFindPaint(): void {
  const editor = viewerEditor();
  const layer = editor?.parentElement?.querySelector<HTMLElement>(".files-find-layer");
  if (layer) paintSourceHits(layer, editor?.value ?? "", [], 0);
  const preview = viewerPreview();
  if (preview) clearDomHits(preview);
}

function applyFind(fromCaret = false): void {
  if (!files.find.open) {
    clearFindPaint();
    return;
  }
  const editor = viewerEditor();
  const preview = viewerPreview();
  if (preview && !editor && !files.find.reveal && !fromCaret && preview.querySelector("mark.find-hit.current")) {
    paintFindCount();
    return;
  }
  const source = editor ? editor.value : preview ? (clearDomHits(preview), domText(preview)) : "";
  const result = collectHits(source, findQuery());
  files.find.hits = result.hits;
  files.find.error = result.error ?? "";
  if (!files.find.hits.length) files.find.index = 0;
  else if (fromCaret) files.find.index = firstHitFrom(files.find.hits, caretOffset());
  else files.find.index = Math.min(files.find.index, files.find.hits.length - 1);
  const current = files.find.hits[files.find.index];
  if (editor) {
    const layer = editor.parentElement?.querySelector<HTMLElement>(".files-find-layer");
    if (layer) {
      paintSourceHits(layer, editor.value, files.find.hits, files.find.index);
      syncFindLayer(layer, editor);
    }
    if (files.find.reveal && current) revealSourceHit(editor, current);
  } else if (preview) {
    const mark = highlightDomHits(preview, files.find.hits, files.find.index);
    if (files.find.reveal) mark?.scrollIntoView({ block: "center", inline: "nearest" });
  }
  files.find.reveal = false;
  paintFindCount();
}

function moveFind(step: number): void {
  if (!files.find.hits.length) return;
  files.find.index = (files.find.index + step + files.find.hits.length) % files.find.hits.length;
  files.find.reveal = true;
  applyFind(false);
}

function closeFind(): void {
  files.find.open = false;
  files.find.reveal = false;
  $("files-find").hidden = true;
  clearFindPaint();
  viewerEditor()?.focus();
}

function openFind(): void {
  const seed = selectedFindSeed();
  if (seed) files.find.query = seed;
  files.find.open = true;
  files.find.reveal = true;
  renderFind();
  applyFind(true);
  const input = $("files-find").querySelector<HTMLInputElement>(".files-find-input");
  input?.focus();
  input?.select();
}

function toggleFindOption(key: "caseSensitive" | "wholeWord" | "regex"): void {
  files.find[key] = !files.find[key];
  files.find.reveal = true;
  renderFind();
  applyFind(true);
  $("files-find").querySelector<HTMLInputElement>(".files-find-input")?.focus();
}

function renderFind(): void {
  const bar = $("files-find");
  if (!files.find.open || !files.active) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  if (!bar.childElementCount) {
    const input = h("input", {
      class: "files-find-input",
      placeholder: "查找",
      spellcheck: false,
    });
    input.addEventListener("input", () => {
      files.find.query = input.value;
      files.find.reveal = true;
      applyFind(true);
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        moveFind(event.shiftKey ? -1 : 1);
      } else if (event.key === "Escape") {
        event.preventDefault();
        closeFind();
      }
    });
    bar.append(
      h(
        "div",
        { class: "files-find-box" },
        input,
        h("button", { type: "button", class: "files-find-flag", title: "区分大小写", textContent: "Aa" }),
        h("button", { type: "button", class: "files-find-flag", title: "全字匹配", textContent: "ab" }),
        h("button", { type: "button", class: "files-find-flag", title: "使用正则表达式", textContent: ".*" }),
      ),
      h("span", { class: "files-find-count" }),
      iconButton("up", "上一个匹配", () => moveFind(-1)),
      iconButton("down", "下一个匹配", () => moveFind(1)),
      iconButton("close", "关闭", () => closeFind()),
    );
    const flags = [...bar.querySelectorAll<HTMLButtonElement>(".files-find-flag")];
    flags[0]!.onclick = () => toggleFindOption("caseSensitive");
    flags[1]!.onclick = () => toggleFindOption("wholeWord");
    flags[2]!.onclick = () => toggleFindOption("regex");
  }
  const input = bar.querySelector<HTMLInputElement>(".files-find-input")!;
  if (input.value !== files.find.query) input.value = files.find.query;
  const flags = [...bar.querySelectorAll<HTMLButtonElement>(".files-find-flag")];
  flags[0]?.classList.toggle("on", files.find.caseSensitive);
  flags[1]?.classList.toggle("on", files.find.wholeWord);
  flags[2]?.classList.toggle("on", files.find.regex);
  paintFindCount();
}

function renderCrumb(): void {
  const path = files.active;
  const content = path ? files.contents.get(path) : undefined;
  const dirty = !!path && isDirty(path);
  const editable = content?.kind === "text" && !content.truncated;
  const source = files.source.has(path);
  const saving = files.saving.has(path);
  keyed($("files-crumb"), [path, source, content?.kind, content?.name, dirty, editable, saving], () => {
    if (!path || (!canPreview(content) && !dirty && !editable)) return [];
    return [
      h("span", { class: "spacer" }),
      editable &&
        h("button", {
          type: "button",
          class: "crumb-save",
          textContent: saving ? "保存中…" : "保存",
          title: "保存（Cmd+S）",
          disabled: !dirty || saving,
          onclick: () => void saveFile(path),
        }),
      canPreview(content) &&
        h("button", {
          type: "button",
          class: "crumb-toggle",
          textContent: source ? "预览" : "源码",
          onclick: () => {
            if (source) files.source.delete(path);
            else files.source.add(path);
            changed();
          },
        }),
    ];
  });
}

function renderViewer(): void {
  const path = files.active;
  const content = files.contents.get(path);
  const error = files.contentError.get(path);
  const source = files.source.has(path);
  keyed($("files-viewer"), [path, content?.mtime, content?.kind, content?.truncated, error, source, files.reading.has(path)], () => {
    if (!path) return [];
    if (error) return [h("div", { class: "files-empty" }, h("p", { class: "error", textContent: error }))];
    if (!content) return [h("div", { class: "files-empty" }, h("p", { class: "muted", textContent: "正在读取…" }))];
    if (content.kind === "image" && content.dataUrl) {
      return [h("div", { class: "files-image" }, h("img", { src: content.dataUrl, alt: content.name }))];
    }
    const kind = previewType(content);
    if (!source && !content.truncated && kind === "markdown" && content.text != null) {
      return [renderMarkdown(editorText(content.path, content.text), content.path.slice(0, content.path.lastIndexOf("/")), false)];
    }
    if (!source && kind === "html") {
      return [previewFrame(previewHref(content.path), "allow-scripts")];
    }
    if (!source && kind === "pdf") {
      return [previewFrame(previewHref(content.path))];
    }
    if (!source && kind === "media") {
      const tag = /\.(mp4|webm|mov)$/i.test(content.name) ? "video" : "audio";
      return [h("div", { class: "files-media" }, h(tag, { src: previewHref(content.path), controls: true }))];
    }
    if (!source && kind === "json" && content.text != null) {
      return [sourceView(content.path, prettyJson(editorText(content.path, content.text)), true)];
    }
    if (!source && kind === "csv" && content.text != null) {
      const [head, ...body] = parseCsv(editorText(content.path, content.text));
      return [
        h(
          "div",
          { class: "files-csv" },
          h(
            "table",
            {},
            head && h("thead", {}, h("tr", {}, ...head.map((cell) => h("th", { textContent: cell })))),
            h("tbody", {}, ...body.map((row) => h("tr", {}, ...row.map((cell) => h("td", { textContent: cell }))))),
          ),
        ),
      ];
    }
    if (content.kind === "text" || content.text != null) {
      return [
        content.truncated && h("div", { class: "files-note", textContent: `文件较大，只显示前 ${sizeLabel(content.text?.length ?? 0)}` }),
        sourceView(content.path, content.text ?? "", content.kind !== "text" || !!content.truncated),
      ];
    }
    if (kind === "pdf" || kind === "media" || kind === "html") {
      return [previewFrame(previewHref(content.path), kind === "html" ? "allow-scripts" : undefined)];
    }
    const reason = content.kind === "too-large" ? "文件太大，无法在这里预览" : "这是二进制文件，无法预览";
    return [
      h(
        "div",
        { class: "files-empty" },
        h("p", { textContent: reason }),
        h("p", { class: "muted", textContent: `${content.name} · ${sizeLabel(content.size)}` }),
      ),
    ];
  });
}

/** 当前标签不是文件时传空串。 */
export function renderFileEditor(path: string): void {
  const switched = files.active !== path;
  files.active = path;
  if (!path) return;
  if (switched) {
    jumped = undefined;
    files.find.reveal = false;
    if (files.contents.has(path)) void refreshContent(path);
    else files.contentError.delete(path);
  }
  renderCrumb();
  renderViewer();
  applyJump(path);
  renderFind();
  if (files.find.open) applyFind(false);
  void loadContent(path);
}

/** 文件标签激活时的快捷键；处理过返回 true。 */
export function handleEditorKey(event: KeyboardEvent): boolean {
  if (!files.active) return false;
  const key = event.key.toLowerCase();
  const command = event.metaKey || event.ctrlKey;
  if (command && key === "s") void saveFile(files.active);
  else if (command && key === "f") openFind();
  else if ((command && key === "g") || event.key === "F3") {
    if (!files.find.open) openFind();
    else moveFind(event.shiftKey ? -1 : 1);
  } else if (event.key === "Escape" && files.find.open) closeFind();
  else return false;
  event.preventDefault();
  return true;
}
