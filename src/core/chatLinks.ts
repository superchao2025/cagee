// 识别对话里的网址和文件地址。只做文本判断，界面和主进程共用。

export type LinkTarget =
  | { kind: "web"; url: string }
  /** path 可能是相对路径或以 ~ 开头，由主进程按对话目录解析。 */
  | { kind: "file"; path: string; line?: number }
  /** agent 直接给出、另存起来的图片。 */
  | { kind: "stored"; ref: string };

export interface LinkHit {
  start: number;
  end: number;
  target: LinkTarget;
}

export const STORED_IMAGE = "cagemate-image:";

const words = (text: string) => new Set(text.split(/\s+/).filter(Boolean));

const IMAGE_EXT = words("png jpg jpeg gif webp bmp ico svg avif heic heif tif tiff");
const OFFICE_EXT = words("doc docx xls xlsx ppt pptx rtf pages numbers");
const MEDIA_EXT = words("pdf mp3 wav ogg m4a mp4 webm mov m4v");
const TEXT_EXT = words(
  `md markdown mdx txt log csv tsv json jsonl ndjson yaml yml toml ini conf cfg properties env xml html htm css scss sass less
  js jsx mjs cjs ts tsx mts cts vue svelte astro py pyi ipynb rb go rs java kt kts scala groovy gradle swift m mm c h cc cpp hpp cs
  php pl lua r dart ex exs erl hs clj zig sh bash zsh fish ps1 bat sql graphql gql proto tf hcl lock diff patch mk cmake dockerfile
  gitignore editorconfig plist pem crt srt vtt tex rst adoc org sum mod map`,
);
const BINARY_EXT = words("zip tar gz tgz bz2 xz 7z rar dmg pkg apk aab ipa exe msi deb rpm jar war aar so dylib dll wasm db sqlite sqlite3 bin app ttf otf woff woff2 psd sketch fig");
const BARE_NAMES = words("Makefile Dockerfile Podfile Gemfile Jenkinsfile Procfile Vagrantfile Brewfile");
const TLDS = words("com org net io dev ai app cn co edu gov me info xyz tech cloud jp uk de");

export const extOf = (file: string): string => {
  const name = file.slice(file.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
};

export const isImagePath = (file: string): boolean => IMAGE_EXT.has(extOf(file));
export const isOfficePath = (file: string): boolean => OFFICE_EXT.has(extOf(file));
export const isMediaPath = (file: string): boolean => MEDIA_EXT.has(extOf(file));
export const isBinaryPath = (file: string): boolean => BINARY_EXT.has(extOf(file));

const knownExt = (file: string): boolean => {
  const ext = extOf(file);
  return TEXT_EXT.has(ext) || IMAGE_EXT.has(ext) || OFFICE_EXT.has(ext) || MEDIA_EXT.has(ext) || BINARY_EXT.has(ext);
};

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function webUrl(text: string): string | undefined {
  try {
    const url = new URL(text);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** 去掉 :12、:12:3、#L12-L20 这类行号。 */
function splitLine(text: string): { path: string; line?: number } {
  const match = /(?::(\d+)(?::\d+)?(?:-\d+)?|#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/.exec(text);
  if (!match || !match.index) return { path: text };
  const line = Number(match[1] ?? match[2]);
  return { path: text.slice(0, match.index), ...(line > 0 ? { line } : {}) };
}

/** Markdown 链接的目标。认不出来的协议和页内锚点返回 undefined。 */
export function parseHref(raw: string): LinkTarget | undefined {
  let href = raw.trim();
  const angled = /^<([^>]*)>/.exec(href);
  href = angled ? angled[1]! : href.replace(/\s+(?:"[^"]*"|'[^']*')$/, "");
  if (!href || href.startsWith("#")) return undefined;
  if (href.startsWith(STORED_IMAGE)) {
    const ref = href.slice(STORED_IMAGE.length);
    return /^[a-f0-9]{32}$/.test(ref) ? { kind: "stored", ref } : undefined;
  }
  if (/^https?:\/\//i.test(href)) {
    const url = webUrl(href);
    return url ? { kind: "web", url } : undefined;
  }
  if (/^www\./i.test(href)) {
    const url = webUrl(`https://${href}`);
    return url ? { kind: "web", url } : undefined;
  }
  if (/^file:\/\//i.test(href)) href = href.replace(/^file:\/\/(localhost)?/i, "");
  else if (/^[a-z][a-z0-9+-]*:/i.test(href) && !/^[^/]*\.[^/]*:\d/.test(href)) return undefined;
  const { path, line } = splitLine(href);
  const clean = decode(path.replace(/[?#].*$/, ""));
  return clean ? { kind: "file", path: clean, ...(line ? { line } : {}) } : undefined;
}

const ROOTS = /^\/(Users|home|tmp|var|private|etc|opt|usr|mnt|srv|root|Volumes|Applications|workspace|data|app|media|run)\//;

/** 一段文字整个是不是文件地址。loose 用于行内代码，允许只有文件名。 */
export function pathTarget(raw: string, loose = false): LinkTarget | undefined {
  const text = raw.trim();
  if (!text || text.length > 400 || /[\s*?<>|"'`$={};,()[\]\\]/.test(text)) return undefined;
  if (/^https?:\/\//i.test(text)) return parseHref(text);
  if (/^file:\/\/\//i.test(text)) return parseHref(text);
  const { path, line } = splitLine(text);
  if (path.includes(":") || path.includes("//") || path.startsWith("-") || path.startsWith("@")) return undefined;
  const target: LinkTarget = { kind: "file", path, ...(line ? { line } : {}) };
  if (ROOTS.test(path) || /^~\/./.test(path) || /^\.{1,2}\/./.test(path)) return target;
  if (path.startsWith("/") || path.startsWith("~")) return undefined;
  const name = path.slice(path.lastIndexOf("/") + 1);
  const named = (knownExt(name) && /[^.\d]/.test(name.slice(0, Math.max(0, name.lastIndexOf("."))))) || /^\.(env|gitignore|editorconfig|npmrc|prettierrc|eslintrc)$/.test(name);
  if (path.includes("/")) {
    if (named) return target;
    if (!loose) return undefined;
    if (/^[\w.@\-\u4e00-\u9fff]+(\/[\w.@\-\u4e00-\u9fff]+)*\/$/.test(path)) return target;
    return /^[A-Za-z_.][\w.-]*(\/[\w.-]+)+$/.test(path) && !/^\d/.test(name) ? target : undefined;
  }
  if (loose && BARE_NAMES.has(name)) return target;
  if (!named) return undefined;
  // 正文里的单个文件名只认明确的几种，避免把 Node.js 之类当成文件。
  if (loose || line) return target;
  return /^(md|csv|tsv|json|ya?ml|toml|txt|log|html?|pdf|png|jpe?g|gif|webp|svg|xlsx|docx|pptx|zip|py|tsx?|jsx|kt|java|go|rs|swift|sh|sql|xml|css)$/.test(extOf(name)) ? target : undefined;
}

function trimUrl(url: string): string {
  let end = url;
  for (;;) {
    const next = end.replace(/[.,;:!?'"*_~]+$/, "");
    const open = (next.match(/\(/g) ?? []).length;
    const close = (next.match(/\)/g) ?? []).length;
    const fixed = next.endsWith(")") && close > open ? next.slice(0, -1) : next.endsWith("]") && !next.includes("[") ? next.slice(0, -1) : next;
    if (fixed === end) return end;
    end = fixed;
  }
}

const URL_PATTERN = /(?:https?:\/\/|www\.)[^\s<>"'`，。；：！？、（）【】《》「」『』“”‘’\u3000]+/gi;
const PATH_PATTERN = /(?:file:\/\/)?(?:~|\.{1,2})?\/?[A-Za-z0-9_.@+\-\u4e00-\u9fff]+(?:\/[A-Za-z0-9_.@+\-\u4e00-\u9fff]*)*(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?/g;

/** 找出正文里直接写出的网址和文件地址。limit 限制个数，长输出里不生成太多节点。 */
export function findLinks(text: string, limit = 200): LinkHit[] {
  const hits: LinkHit[] = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    if (hits.length >= limit) break;
    if (match.index > 0 && /[\w/.]/.test(text[match.index - 1]!)) continue;
    let found = trimUrl(match[0]);
    // 网址后面紧跟中文说明时截断；路径里的中文保留。
    const tail = /[\u4e00-\u9fff]+$/.exec(found);
    if (tail && /[A-Za-z0-9]/.test(found[tail.index - 1] ?? "")) found = trimUrl(found.slice(0, tail.index));
    const url = webUrl(/^www\./i.test(found) ? `https://${found}` : found);
    if (url && (!/^www\./i.test(found) || found.split(".").length > 2)) hits.push({ start: match.index, end: match.index + found.length, target: { kind: "web", url } });
  }
  const urls = [...hits];
  let cursor = 0;
  for (const match of text.matchAll(PATH_PATTERN)) {
    if (hits.length >= limit) break;
    const start = match.index;
    while (urls[cursor] && urls[cursor]!.end <= start) cursor++;
    if (urls[cursor] && urls[cursor]!.start < start + match[0].length) continue;
    const before = text[start - 1] ?? "";
    if (/[\w/@:$\\-]/.test(before)) continue;
    let found = match[0].replace(/\.+$/, "");
    let offset = 0;
    // “见README.md”这类前面粘着中文的情况。
    const lead = /^[\u4e00-\u9fff]+(?=[A-Za-z0-9_~/.])/.exec(found);
    if (lead) {
      offset = lead[0].length;
      found = found.slice(offset);
    }
    if (!found.includes(".") && !found.includes("/")) continue;
    const after = text[start + match[0].length] ?? "";
    if (after === "@" || (after === "(" && !found.includes("/"))) continue;
    let target = pathTarget(found);
    if (!target && TLDS.has(extOf(found.split("/")[0]!)) && /^[a-z0-9-]+(\.[a-z0-9-]+)+\/./i.test(found)) {
      const url = webUrl(`https://${found}`);
      if (url) target = { kind: "web", url };
    }
    if (target) hits.push({ start: start + offset, end: start + offset + found.length, target });
  }
  return hits.sort((a, b) => a.start - b.start);
}

/** 链接文字本身就是这个文件的地址。 */
export function labelIsPath(label: string, target: LinkTarget): boolean {
  if (target.kind !== "file") return false;
  const text = splitLine(label.replace(/`/g, "").trim()).path.replace(/\/$/, "");
  const path = target.path.replace(/\/$/, "");
  if (!text) return false;
  return text === path || path.endsWith(`/${text.replace(/^(\.\.?\/)+/, "")}`) || (!!pathTarget(text, true) && !/\s/.test(text));
}

export function resolvePath(base: string, file: string): string {
  const parts: string[] = [];
  for (const part of (file.startsWith("/") ? file : `${base}/${file}`).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** 主进程找到的文件。 */
export interface LocatedFile {
  /** 项目里的文件是本机路径，其余是 vm: 开头的虚拟机路径。 */
  path: string;
  /** 给人看的绝对路径。 */
  shown: string;
  kind: "file" | "dir";
  /** 同名文件不止一个时的其他候选。 */
  others?: string[];
}
