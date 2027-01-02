// 把 Markdown 转成安全的 DOM，不执行原文里的 HTML。
import { findLinks, isImagePath, labelIsPath, parseHref, pathTarget, resolvePath, type LinkTarget } from "../core/chatLinks";
import { isVmPath } from "../core/vmPath";
import { h } from "./dom";

/** 链接和图片的交互由 chatLinks.ts 提供；没接上时只显示文字。 */
export interface LinkHooks {
  link(target: LinkTarget, baseDir: string, children: (Node | string)[], options: { title: string; mode: "open" | "preview"; check?: boolean }): HTMLElement;
  image(target: LinkTarget, baseDir: string, alt: string): HTMLElement;
}

let hooks: LinkHooks | undefined;
export const setLinkHooks = (next: LinkHooks): void => void (hooks = next);

/** 当前这次渲染是否识别正文里直接写出的地址。 */
let scan = false;

/** 纯文本里的网址和文件地址变成链接。 */
export function linkify(text: string, baseDir: string, limit?: number): (Node | string)[] {
  if (!hooks || !text) return [text];
  const nodes: (Node | string)[] = [];
  let last = 0;
  for (const hit of findLinks(text, limit)) {
    if (hit.start > last) nodes.push(text.slice(last, hit.start));
    const shown = text.slice(hit.start, hit.end);
    nodes.push(hooks.link(hit.target, baseDir, [shown], { title: shown, mode: "open", check: hit.target.kind === "file" }));
    last = hit.end;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

const plain = (text: string, baseDir: string): (Node | string)[] => (scan ? linkify(text, baseDir) : [text]);

function previewUrl(baseDir: string, href: string): string | undefined {
  const target = parseHref(href);
  if (target?.kind !== "file" || target.path.startsWith("~") || isVmPath(baseDir)) return undefined;
  return previewHref(resolvePath(baseDir, target.path));
}

function linkNode(label: string, href: string, baseDir: string): HTMLElement {
  const target = hooks && parseHref(href);
  const children = inline(label, baseDir, false);
  if (!hooks || !target) return h("span", { class: "md-link", title: href }, ...children);
  const mode = target.kind === "file" && (labelIsPath(label, target) || target.line) ? "open" : "preview";
  return hooks.link(target, baseDir, children, { title: target.kind === "web" ? target.url : href, mode });
}

function imageNode(alt: string, href: string, baseDir: string): HTMLElement {
  const target = hooks && parseHref(href);
  if (hooks && target) {
    // 网上的图片不在界面里加载，点开到浏览器里看。
    if (target.kind === "web" || (target.kind === "file" && !isImagePath(target.path))) return linkNode(alt || href, href, baseDir);
    return hooks.image(target, baseDir, alt);
  }
  const src = previewUrl(baseDir, href);
  return src ? h("img", { src, alt }) : h("span", { textContent: alt || href });
}

function codeNode(text: string, baseDir: string, links: boolean): HTMLElement {
  const code = h("code", { textContent: text });
  const target = hooks && scan && links ? pathTarget(text, true) : undefined;
  return hooks && target ? hooks.link(target, baseDir, [code], { title: text, mode: "open", check: target.kind === "file" }) : code;
}

const HREF = String.raw`(<[^>\n]+>|(?:[^()\s]|\([^()\s]*\))+(?:\s+"[^"]*")?)`;
const INLINE = new RegExp(
  [
    String.raw`(?<ticks>\x60+)(?<code>[^\x60]+?)\k<ticks>`,
    String.raw`!\[(?<alt>[^\]]*)\]\(${HREF.replace("(", "(?<src>")}\)`,
    String.raw`\[(?<label>(?:[^\[\]]|\[[^\[\]]*\])+)\]\(${HREF.replace("(", "(?<href>")}\)`,
    String.raw`<(?<auto>https?://[^>\s]+)>`,
    String.raw`(?<bare>https?://[^\s<>"'*\x60，。；：！？、（）【】《》「」『』“”‘’\]]+)`,
    String.raw`\*\*(?<bold>(?:[^*]|\*[^*]+\*)+?)\*\*`,
    String.raw`(?<![\w])__(?<bold2>[^_]+)__(?![\w])`,
    String.raw`\*(?<em>[^*\s](?:[^*]*[^*\s])?)\*`,
    String.raw`(?<![\w/.])_(?<em2>[^_\s](?:[^_]*[^_\s])?)_(?![\w])`,
  ].join("|"),
  "g",
);

function inline(text: string, baseDir: string, links = true): (Node | string)[] {
  const nodes: (Node | string)[] = [];
  const push = (part: string) => part && nodes.push(...(links ? plain(part, baseDir) : [part]));
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const g = match.groups!;
    push(text.slice(last, match.index));
    if (g.code != null) nodes.push(codeNode(g.code, baseDir, links));
    else if (g.src != null) nodes.push(imageNode(g.alt ?? "", g.src.trim(), baseDir));
    else if (g.href != null) nodes.push(links ? linkNode(g.label ?? g.href, g.href.trim(), baseDir) : match[0]);
    else if (g.auto != null) nodes.push(...(links && hooks ? [linkNode(g.auto, g.auto, baseDir)] : [match[0]]));
    else if (g.bare != null) push(match[0]);
    else if (g.bold != null || g.bold2 != null) nodes.push(h("strong", {}, ...inline(g.bold ?? g.bold2 ?? "", baseDir, links)));
    else nodes.push(h("em", {}, ...inline(g.em ?? g.em2 ?? "", baseDir, links)));
    last = match.index + match[0].length;
  }
  push(text.slice(last));
  return nodes;
}

function paragraph(text: string, baseDir: string): HTMLElement {
  return h("p", {}, ...inline(text, baseDir));
}

function table(rows: string[], baseDir: string): HTMLElement {
  const cells = rows
    .filter((row) => !/^\s*\|?\s*:?-{3,}/.test(row))
    .map((row) =>
      row
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((cell) => cell.trim()),
    );
  const [head, ...body] = cells;
  return h(
    "table",
    {},
    head && h("thead", {}, h("tr", {}, ...head.map((cell) => h("th", {}, ...inline(cell, baseDir))))),
    h("tbody", {}, ...body.map((row) => h("tr", {}, ...row.map((cell) => h("td", {}, ...inline(cell, baseDir)))))),
  );
}

/** scanPaths 为真时，正文和行内代码里直接写出的网址、文件地址也变成链接。 */
export function renderMarkdown(source: string, baseDir: string, scanPaths = true): HTMLElement {
  const before = scan;
  scan = scanPaths;
  try {
    return blocks(source, baseDir);
  } finally {
    scan = before;
  }
}

function blocks(source: string, baseDir: string): HTMLElement {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const root = h("div", { class: "files-markdown" });
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const fence = line.match(/^```([\w-]*)\s*$/);
    if (fence) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i] ?? "")) {
        body.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      const text = body.join("\n");
      root.append(h("pre", {}, h("code", {}, ...(scan && text.length < 20_000 ? linkify(text, baseDir, 50) : [text]))));
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const node = document.createElement(`h${heading[1]!.length}`);
      node.append(...inline(heading[2] ?? "", baseDir).filter((child): child is Node | string => child != null));
      root.append(node);
      i += 1;
      continue;
    }
    if (/^---+$|^\*\*\*+$/.test(line.trim())) {
      root.append(h("hr"));
      i += 1;
      continue;
    }
    if (line.trim().startsWith("|") && (lines[i + 1] ?? "").includes("---")) {
      const rows = [line];
      i += 1;
      while (i < lines.length && (lines[i] ?? "").includes("|")) {
        rows.push(lines[i] ?? "");
        i += 1;
      }
      root.append(table(rows, baseDir));
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line);
      const list = h(ordered ? "ol" : "ul");
      while (i < lines.length && (ordered ? /^\s*\d+\.\s+/ : /^\s*[-*+]\s+/).test(lines[i] ?? "")) {
        const item = (lines[i] ?? "").replace(ordered ? /^\s*\d+\.\s+/ : /^\s*[-*+]\s+/, "");
        list.append(h("li", {}, ...inline(item, baseDir)));
        i += 1;
      }
      root.append(list);
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? "")) {
        quote.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
        i += 1;
      }
      root.append(h("blockquote", {}, paragraph(quote.join(" "), baseDir)));
      continue;
    }
    const block = [line];
    i += 1;
    while (i < lines.length && (lines[i] ?? "").trim() && !/^(#{1,6}\s+|```|\s*[-*+]\s+|\s*\d+\.\s+|\s*>\s?|\|)/.test(lines[i] ?? "")) {
      block.push(lines[i] ?? "");
      i += 1;
    }
    root.append(paragraph(block.join(" "), baseDir));
  }
  return root;
}

export function previewHref(file: string): string {
  return `cagemate-preview://local/${file.split("/").filter(Boolean).map(encodeURIComponent).join("/")}`;
}
