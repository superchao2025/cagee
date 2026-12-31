// 当前文件查找：匹配计算、源码高亮层、预览 DOM 高亮。
export interface FindQuery {
  text: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
}

export interface FindHit {
  start: number;
  end: number;
}

const HIT_LIMIT = 10_000;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function collectHits(source: string, query: FindQuery): { hits: FindHit[]; error?: string } {
  if (!query.text) return { hits: [] };
  let pattern: RegExp;
  try {
    const flags = query.caseSensitive ? "gu" : "giu";
    let body = query.regex ? query.text : escapeRegExp(query.text);
    if (query.wholeWord) body = `(?<![\\p{L}\\p{N}_])(?:${body})(?![\\p{L}\\p{N}_])`;
    pattern = new RegExp(body, flags);
  } catch (err) {
    return { hits: [], error: (err as Error).message };
  }
  const hits: FindHit[] = [];
  for (const match of source.matchAll(pattern)) {
    const text = match[0] ?? "";
    if (!text || match.index == null) continue;
    hits.push({ start: match.index, end: match.index + text.length });
    if (hits.length >= HIT_LIMIT) break;
  }
  return { hits };
}

export function firstHitFrom(hits: FindHit[], offset: number): number {
  if (!hits.length) return 0;
  const index = hits.findIndex((hit) => hit.start >= offset);
  return index < 0 ? 0 : index;
}

export function paintSourceHits(layer: HTMLElement, source: string, hits: FindHit[], current: number): void {
  const pre = layer.querySelector("pre") ?? layer.appendChild(document.createElement("pre"));
  pre.replaceChildren();
  if (!hits.length) {
    pre.textContent = source;
    return;
  }
  let last = 0;
  hits.forEach((hit, index) => {
    if (hit.start > last) pre.append(source.slice(last, hit.start));
    const mark = document.createElement("mark");
    mark.className = index === current ? "find-hit current" : "find-hit";
    mark.textContent = source.slice(hit.start, hit.end);
    pre.append(mark);
    last = hit.end;
  });
  pre.append(source.slice(last));
}

export function clearDomHits(root: HTMLElement): void {
  for (const mark of [...root.querySelectorAll("mark.find-hit")]) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize();
  }
}

function textSpans(root: HTMLElement): { node: Text; start: number; end: number }[] {
  const spans: { node: Text; start: number; end: number }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let offset = 0;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const length = node.data.length;
    spans.push({ node, start: offset, end: offset + length });
    offset += length;
  }
  return spans;
}

export function domText(root: HTMLElement): string {
  return textSpans(root)
    .map((span) => span.node.data)
    .join("");
}

export function highlightDomHits(root: HTMLElement, hits: FindHit[], current: number): HTMLElement | undefined {
  clearDomHits(root);
  if (!hits.length) return undefined;
  const spans = textSpans(root);
  let currentMark: HTMLElement | undefined;
  for (let index = hits.length - 1; index >= 0; index -= 1) {
    const hit = hits[index]!;
    for (let spanIndex = spans.length - 1; spanIndex >= 0; spanIndex -= 1) {
      const span = spans[spanIndex]!;
      const start = Math.max(hit.start, span.start);
      const end = Math.min(hit.end, span.end);
      if (start >= end) continue;
      const node = span.node;
      const localStart = start - span.start;
      const localEnd = end - span.start;
      if (localEnd < node.data.length) node.splitText(localEnd);
      const middle = localStart > 0 ? node.splitText(localStart) : node;
      const mark = document.createElement("mark");
      mark.className = index === current ? "find-hit current" : "find-hit";
      middle.parentNode?.insertBefore(mark, middle);
      mark.append(middle);
      if (index === current) currentMark = mark;
    }
  }
  return currentMark;
}

export function syncFindLayer(layer: HTMLElement, editor: HTMLTextAreaElement): void {
  layer.scrollTop = editor.scrollTop;
  layer.scrollLeft = editor.scrollLeft;
}
