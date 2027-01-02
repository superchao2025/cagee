// 把 Markdown 转成安全的 DOM，不执行原文里的 HTML。
import { h } from "./dom";

function previewUrl(baseDir: string, href: string): string | undefined {
  if (!href || href.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(href)) return undefined;
  const joined = href.startsWith("/") ? href : `${baseDir}/${href}`;
  const parts: string[] = [];
  for (const part of joined.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `cagemate-preview://local/${parts.map(encodeURIComponent).join("/")}`;
}

function inline(text: string, baseDir: string): (Node | string)[] {
  const nodes: (Node | string)[] = [];
  const pattern =
    /(`+)([^`]+?)\1|!\[([^\]]*)\]\(([^)]+)\)|\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|_([^_]+)_/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    if (match[2] != null) nodes.push(h("code", { textContent: match[2] }));
    else if (match[4] != null) {
      const src = previewUrl(baseDir, match[4].trim());
      nodes.push(src ? h("img", { src, alt: match[3] ?? "" }) : h("span", { textContent: match[3] || match[4] }));
    } else if (match[6] != null) {
      nodes.push(h("span", { class: "md-link", textContent: match[5] ?? match[6], title: match[6] }));
    } else if (match[7] != null || match[8] != null) nodes.push(h("strong", { textContent: match[7] ?? match[8] }));
    else nodes.push(h("em", { textContent: match[9] ?? match[10] }));
    last = match.index + match[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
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

export function renderMarkdown(source: string, baseDir: string): HTMLElement {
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
      root.append(h("pre", {}, h("code", { textContent: body.join("\n") })));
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
