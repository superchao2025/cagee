// 文件页：中间多标签查看，右侧为可展开的项目文件树。
import type { FileContent, FileEntry, FileListing } from "../core/files";
import { projectDisplayName, syncProjectTree } from "../core/projectGroups";
import { $, h, icon, iconButton, keyed, menu, toast } from "./dom";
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
import { addProject, changed, show, state } from "./store";

interface FileTab {
  path: string;
  name: string;
}

const saved = JSON.parse(localStorage.getItem("files") ?? "{}") as {
  expanded?: string[];
  scope?: string;
};

const files = {
  tabs: [] as FileTab[],
  active: "",
  expanded: new Set(saved.expanded ?? []),
  listings: new Map<string, FileListing>(),
  listingErrors: new Map<string, string>(),
  contents: new Map<string, FileContent>(),
  contentError: new Map<string, string>(),
  listingAt: 0,
  listingBusy: false,
  reading: new Set<string>(),
  scope: saved.scope ?? "",
  source: false,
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

function persist(): void {
  localStorage.setItem("files", JSON.stringify({ expanded: [...files.expanded], scope: files.scope }));
}

function sizeLabel(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10_240 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function errorText(err: unknown): string {
  return (err as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, "");
}

function workspaces(): string[] {
  return state.status?.config.workspaces ?? [];
}

function projectName(dir: string): string {
  const config = state.status?.config;
  if (!config) return dir.split("/").filter(Boolean).pop() ?? dir;
  return projectDisplayName(syncProjectTree(config.projectTree, config.workspaces), dir);
}

function insideWorkspace(target: string): boolean {
  return workspaces().some((dir) => target === dir || target.startsWith(`${dir}/`));
}

function ancestors(file: string): string[] {
  const root = workspaces().find((dir) => file === dir || file.startsWith(`${dir}/`));
  if (!root) return [];
  const dirs = [root];
  const rest = file.slice(root.length).split("/").filter(Boolean);
  rest.pop();
  let current = root;
  for (const part of rest) {
    current = `${current}/${part}`;
    dirs.push(current);
  }
  return dirs;
}

function listingKey(dir?: string): string {
  return dir ?? "";
}

async function loadDir(dir: string | undefined, force = false): Promise<void> {
  const key = listingKey(dir);
  if (!force && files.listings.has(key) && Date.now() - files.listingAt < 2_000) return;
  try {
    const listing = await window.cage.files.list(dir || undefined);
    files.listings.set(listing.roots ? "" : listing.cwd, listing);
    if (!listing.roots && listing.cwd) files.listings.set(listing.cwd, listing);
    files.listingErrors.delete(key);
    files.listingErrors.delete(listing.cwd);
  } catch (err) {
    files.listingErrors.set(key, errorText(err));
  }
}

async function loadTree(force = false): Promise<void> {
  if (files.listingBusy) return;
  if (!force && files.listings.size && Date.now() - files.listingAt < 2_000) return;
  files.listingBusy = true;
  try {
    if (files.scope && insideWorkspace(files.scope)) {
      files.expanded.add(files.scope);
      await loadDir(files.scope, true);
    } else {
      files.scope = "";
      persist();
      return;
    }
    if (files.active) {
      for (const dir of ancestors(files.active)) files.expanded.add(dir);
    }
    await Promise.all([...files.expanded].filter((dir) => insideWorkspace(dir)).map((dir) => loadDir(dir, true)));
    files.listingAt = Date.now();
    persist();
  } finally {
    files.listingBusy = false;
    changed();
  }
}

async function loadContent(file: string): Promise<void> {
  if (files.reading.has(file) || files.contents.has(file)) return;
  files.reading.add(file);
  try {
    const content = await window.cage.files.read(file);
    files.contents.set(file, content);
    files.contentError.delete(file);
  } catch (err) {
    files.contentError.set(file, errorText(err));
    files.contents.delete(file);
  } finally {
    files.reading.delete(file);
    changed();
  }
}

function reveal(path: string): void {
  for (const dir of ancestors(path)) files.expanded.add(dir);
}

async function toggleDir(dir: string): Promise<void> {
  if (files.expanded.has(dir)) files.expanded.delete(dir);
  else {
    files.expanded.add(dir);
    await loadDir(dir, true);
  }
  persist();
  changed();
}

function openFile(entry: FileEntry): void {
  if (entry.kind === "dir") {
    void toggleDir(entry.path);
    return;
  }
  if (entry.kind !== "file") {
    toast("这个项目无法打开");
    return;
  }
  if (!files.tabs.some((tab) => tab.path === entry.path)) files.tabs.push({ path: entry.path, name: entry.name });
  files.active = entry.path;
  files.source = false;
  reveal(entry.path);
  persist();
  changed();
}

function closeUnder(target: string): void {
  files.tabs = files.tabs.filter((tab) => tab.path !== target && !tab.path.startsWith(`${target}/`));
  for (const path of [...files.drafts.keys()]) {
    if (path === target || path.startsWith(`${target}/`)) files.drafts.delete(path);
  }
  if (files.active && !files.tabs.some((tab) => tab.path === files.active)) files.active = files.tabs[0]?.path ?? "";
}

function editorText(path: string, fallback: string): string {
  return files.drafts.get(path) ?? fallback;
}

function isDirty(path: string): boolean {
  const draft = files.drafts.get(path);
  if (draft == null) return false;
  return draft !== (files.contents.get(path)?.text ?? "");
}

async function saveFile(path: string): Promise<void> {
  const content = files.contents.get(path);
  if (!content || content.kind !== "text" || content.truncated) {
    toast("这个文件不能保存");
    return;
  }
  if (!isDirty(path) || files.saving.has(path)) return;
  files.saving.add(path);
  renderCrumb();
  try {
    const next = await window.cage.files.write(path, editorText(path, content.text ?? ""));
    files.contents.set(path, next);
    files.drafts.delete(path);
    files.contentError.delete(path);
    toast("已保存");
  } catch (err) {
    toast(errorText(err));
  } finally {
    files.saving.delete(path);
    changed();
  }
}

async function refreshTree(): Promise<void> {
  files.listings.clear();
  files.listingAt = 0;
  await loadTree(true);
}

function fileMenu(event: MouseEvent, entry: FileEntry): void {
  event.preventDefault();
  event.stopPropagation();
  menu(
    event.currentTarget as HTMLElement,
    [
      {
        label: "复制完整路径",
        action: () =>
          void window.cage.files.copyText(entry.path).then(() => toast("已复制完整路径")).catch((err: Error) => toast(errorText(err))),
      },
      {
        label: "复制相对路径",
        action: () =>
          void window.cage.files
            .relative(entry.path)
            .then((value) => window.cage.files.copyText(value))
            .then(() => toast("已复制相对路径"))
            .catch((err: Error) => toast(errorText(err))),
      },
      {
        label: entry.kind === "dir" ? "复制文件夹" : "复制文件",
        action: () =>
          void window.cage.files
            .duplicate(entry.path)
            .then(() => refreshTree())
            .then(() => toast("已复制"))
            .catch((err: Error) => toast(errorText(err))),
      },
      {
        label: "重命名",
        action: () => {
          const name = prompt("新名称", entry.name)?.trim();
          if (!name || name === entry.name) return;
          void window.cage.files
            .rename(entry.path, name)
            .then((next) => {
              for (const tab of files.tabs) {
                if (tab.path === entry.path) {
                  tab.path = next;
                  tab.name = name;
                } else if (tab.path.startsWith(`${entry.path}/`)) {
                  tab.path = `${next}${tab.path.slice(entry.path.length)}`;
                }
              }
              if (files.active === entry.path) files.active = next;
              else if (files.active.startsWith(`${entry.path}/`)) files.active = `${next}${files.active.slice(entry.path.length)}`;
              const draft = files.drafts.get(entry.path);
              if (draft != null) {
                files.drafts.delete(entry.path);
                files.drafts.set(next, draft);
              }
              files.contents.clear();
              return refreshTree();
            })
            .catch((err: Error) => toast(errorText(err)));
        },
      },
      { label: "在访达中显示", action: () => void window.cage.files.reveal(entry.path).catch((err: Error) => toast(errorText(err))) },
      {
        label: "删除",
        action: () => {
          if (!confirm(`删除 ${entry.name}？`)) return;
          void window.cage.files
            .remove(entry.path)
            .then(() => {
              closeUnder(entry.path);
              files.contents.delete(entry.path);
              return refreshTree();
            })
            .catch((err: Error) => toast(errorText(err)));
        },
      },
    ],
    false,
    false,
    { x: event.clientX, y: event.clientY },
  );
}

function closeTab(path: string): void {
  const index = files.tabs.findIndex((tab) => tab.path === path);
  if (index < 0) return;
  if (isDirty(path) && !confirm("有未保存的修改，仍要关闭？")) return;
  files.tabs.splice(index, 1);
  files.contents.delete(path);
  files.contentError.delete(path);
  files.drafts.delete(path);
  if (files.active === path) files.active = files.tabs[index]?.path ?? files.tabs[index - 1]?.path ?? "";
  persist();
  changed();
}

function renderTabs(): void {
  keyed($("files-tabs"), [files.tabs, files.active, [...files.drafts.entries()]], () => {
    if (!files.tabs.length) return [h("span", { class: "files-tabs-empty muted", textContent: "未打开文件" })];
    return files.tabs.map((tab) =>
      h(
        "div",
        {
          class: `${tab.path === files.active ? "file-tab active" : "file-tab"}${isDirty(tab.path) ? " dirty" : ""}`,
          title: tab.path,
          onclick: () => {
            files.active = tab.path;
            reveal(tab.path);
            persist();
            changed();
          },
        },
        icon("file"),
        h("span", { class: "label", textContent: tab.name }),
        iconButton("close", "关闭", () => closeTab(tab.path)),
      ),
    );
  });
}

function previewFrame(src: string, sandbox?: string): HTMLIFrameElement {
  const frame = h("iframe", { class: "files-frame", src });
  if (sandbox) frame.setAttribute("sandbox", sandbox);
  return frame;
}

function canPreview(content: FileContent | undefined): boolean {
  if (!content || content.truncated) return false;
  const kind = previewKind(content.name, content.kind);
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
      files.drafts.set(path, editor.value);
      renderTabs();
      renderCrumb();
    }
    syncEditor();
    if (files.find.open) applyFind(false);
  });
  editor.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void saveFile(path);
      return;
    }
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
  const editor = viewerEditor();
  if (editor) return editor.selectionStart;
  return 0;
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
  const tab = files.tabs.find((item) => item.path === files.active);
  const content = tab ? files.contents.get(tab.path) : undefined;
  const dirty = tab ? isDirty(tab.path) : false;
  const editable = content?.kind === "text" && !content.truncated;
  keyed($("files-crumb"), [tab?.path ?? "", files.source, content?.kind, content?.name, dirty, editable, tab ? files.saving.has(tab.path) : false], () => {
    if (!tab || (!canPreview(content) && !dirty && !editable)) return [];
    return [
      h("span", { class: "spacer" }),
      editable &&
        h("button", {
          type: "button",
          class: "crumb-save",
          textContent: tab && files.saving.has(tab.path) ? "保存中…" : "保存",
          disabled: !dirty || (!!tab && files.saving.has(tab.path)),
          onclick: () => void saveFile(tab.path),
        }),
      canPreview(content) &&
        h("button", {
          type: "button",
          class: "crumb-toggle",
          textContent: files.source ? "预览" : "源码",
          onclick: () => {
            files.source = !files.source;
            changed();
          },
        }),
    ];
  });
}

function renderViewer(): void {
  const tab = files.tabs.find((item) => item.path === files.active);
  const content = tab ? files.contents.get(tab.path) : undefined;
  const error = tab ? files.contentError.get(tab.path) : undefined;
  keyed(
    $("files-viewer"),
    [tab?.path, content?.mtime, content?.kind, content?.truncated, error, files.source, files.reading.has(tab?.path ?? "")],
    () => {
      if (!tab) {
        return [
          h(
            "div",
            { class: "files-empty" },
            h("p", { textContent: files.scope ? "从右侧目录选择文件查看" : "点击左侧项目后查看文件列表和文件" }),
            files.scope && h("p", { class: "muted", textContent: "可同时打开多个文件，用上方标签切换。" }),
          ),
        ];
      }
      if (error) return [h("div", { class: "files-empty" }, h("p", { class: "error", textContent: error }))];
      if (!content) return [h("div", { class: "files-empty" }, h("p", { class: "muted", textContent: "正在读取…" }))];
      if (content.kind === "image" && content.dataUrl) {
        return [h("div", { class: "files-image" }, h("img", { src: content.dataUrl, alt: content.name }))];
      }
      const kind = previewKind(content.name, content.kind);
      if (!files.source && !content.truncated && kind === "markdown" && content.text != null) {
        return [renderMarkdown(editorText(content.path, content.text), content.path.slice(0, content.path.lastIndexOf("/")))];
      }
      if (!files.source && kind === "html") {
        return [previewFrame(previewHref(content.path), "allow-scripts")];
      }
      if (!files.source && kind === "pdf") {
        return [previewFrame(previewHref(content.path))];
      }
      if (!files.source && kind === "media") {
        const tag = /\.(mp4|webm|mov)$/i.test(content.name) ? "video" : "audio";
        return [h("div", { class: "files-media" }, h(tag, { src: previewHref(content.path), controls: true }))];
      }
      if (!files.source && kind === "json" && content.text != null) {
        return [sourceView(content.path, prettyJson(editorText(content.path, content.text)), true)];
      }
      if (!files.source && kind === "csv" && content.text != null) {
        const rows = parseCsv(editorText(content.path, content.text));
        const [head, ...body] = rows;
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
    },
  );
}

function treeRow(entry: FileEntry, depth: number): HTMLElement {
  const open = entry.kind === "dir" && files.expanded.has(entry.path);
  const twist =
    entry.kind === "dir"
      ? h("span", { class: open ? "tree-twist open" : "tree-twist" }, icon("chevron"))
      : h("span", { class: "tree-twist placeholder" });
  const row = h(
    "div",
    {
      class: entry.path === files.active ? "file-row active" : "file-row",
      title: entry.path,
      onclick: () => openFile(entry),
      oncontextmenu: (event: MouseEvent) => fileMenu(event, entry),
    },
    twist,
    icon(entry.kind === "dir" ? "folder" : "file"),
    h("span", { class: "label", textContent: entry.name }),
  );
  row.style.paddingLeft = `${8 + depth * 12}px`;
  return row;
}

function treeNote(text: string, depth: number, kind: "muted" | "error"): HTMLElement {
  const node = h("div", { class: `tree-note ${kind}`, textContent: text });
  node.style.paddingLeft = `${20 + depth * 12}px`;
  return node;
}

function treeNodes(dir: string, depth: number): HTMLElement[] {
  const error = files.listingErrors.get(dir);
  if (error) return [treeNote(error, depth, "error")];
  const listing = files.listings.get(dir);
  if (!listing) return [treeNote("正在读取…", depth, "muted")];
  if (!listing.entries.length) return [treeNote("空目录", depth, "muted")];
  return listing.entries.flatMap((entry) => {
    const row = treeRow(entry, depth);
    if (entry.kind === "dir" && files.expanded.has(entry.path)) return [row, ...treeNodes(entry.path, depth + 1)];
    return [row];
  });
}

function renderTree(): void {
  const roots = workspaces();
  const list = $("files-list");
  const top = list.scrollTop;
  keyed($("files-side-head"), [roots, files.listingAt, files.scope, state.status?.config.projectTree], () => [
    h("span", { textContent: files.scope ? projectName(files.scope) : "文件" }),
    iconButton("pulse", "刷新", () => void loadTree(true)),
  ]);
  keyed(
    list,
    [roots, files.scope, [...files.expanded], [...files.listings.entries()], [...files.listingErrors.entries()], files.active, state.status],
    () => {
      if (!state.status) return [h("p", { class: "muted files-empty compact", textContent: "守护进程未连接" })];
      if (!roots.length) {
        return [
          h(
            "div",
            { class: "files-empty compact" },
            h("p", { textContent: "还没有项目目录" }),
            h("button", { type: "button", class: "primary", textContent: "添加项目目录", onclick: () => void addProject() }),
          ),
        ];
      }
      if (!files.scope) {
        return [h("p", { class: "muted files-empty compact", textContent: "点击左侧项目查看文件" })];
      }
      if (files.listingErrors.get(files.scope)) {
        return [h("p", { class: "error files-empty compact", textContent: files.listingErrors.get(files.scope) })];
      }
      if (!files.listings.get(files.scope)) return [h("p", { class: "muted files-empty compact", textContent: "正在读取目录…" })];
      return treeNodes(files.scope, 0);
    },
  );
  list.scrollTop = top;
}

export function openProjectFiles(dir: string): void {
  files.scope = dir;
  files.tabs = [];
  files.active = "";
  files.contents.clear();
  files.contentError.clear();
  files.drafts.clear();
  files.expanded.add(dir);
  files.listingAt = 0;
  persist();
  show("files");
}

export function filesScope(): string {
  return state.view === "files" ? files.scope : "";
}

window.addEventListener("keydown", (event) => {
  if (state.view !== "files") return;
  const key = event.key.toLowerCase();
  if ((event.metaKey || event.ctrlKey) && key === "s") {
    event.preventDefault();
    if (files.active) void saveFile(files.active);
    return;
  }
  if ((event.metaKey || event.ctrlKey) && key === "f") {
    event.preventDefault();
    if (files.active) openFind();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && key === "g") {
    event.preventDefault();
    if (!files.find.open) openFind();
    else moveFind(event.shiftKey ? -1 : 1);
    return;
  }
  if (event.key === "F3") {
    event.preventDefault();
    if (!files.find.open) openFind();
    else moveFind(event.shiftKey ? -1 : 1);
    return;
  }
  if (event.key === "Escape" && files.find.open) {
    event.preventDefault();
    closeFind();
  }
});

export function renderFiles(): void {
  if (state.view !== "files") return;
  const roots = workspaces();
  files.tabs = files.tabs.filter((tab) => insideWorkspace(tab.path));
  files.expanded = new Set([...files.expanded].filter((dir) => insideWorkspace(dir)));
  if (files.scope && !insideWorkspace(files.scope)) files.scope = "";
  if (files.active && !files.tabs.some((tab) => tab.path === files.active)) files.active = "";
  if (files.active) reveal(files.active);
  renderTabs();
  renderCrumb();
  renderViewer();
  renderFind();
  if (files.find.open) applyFind(false);
  renderTree();
  if (roots.length && files.scope) void loadTree();
  if (files.active) void loadContent(files.active);
}

export function filesTitle(): string {
  const tab = files.tabs.find((item) => item.path === files.active);
  if (tab) return tab.name;
  if (files.scope) return projectName(files.scope);
  return "文件";
}
