// 只允许操作已共享的项目目录，避免界面读到或改到宿主上的其他文件。
import fs from "node:fs";
import path from "node:path";
import { workspaceFor } from "./config";

export type FileKind = "file" | "dir" | "other";
export type ContentKind = "text" | "image" | "binary" | "too-large";

export interface FileEntry {
  name: string;
  path: string;
  kind: FileKind;
  size: number;
  mtime: number;
}

export interface FileListing {
  cwd: string;
  parent: string | null;
  roots: boolean;
  entries: FileEntry[];
  /** 条目过多时只给出前面一部分。 */
  truncated?: boolean;
}

export interface FileContent {
  path: string;
  name: string;
  kind: ContentKind;
  mime: string;
  size: number;
  mtime: number;
  text?: string;
  dataUrl?: string;
  truncated?: boolean;
}

export const TEXT_LIMIT = 1_500_000;
export const IMAGE_LIMIT = 8_000_000;
const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
};

export const imageMime = (name: string): string | undefined => IMAGE_MIME[path.extname(name).toLowerCase()];

export function existingWorkspaces(workspaces: string[]): string[] {
  const roots: string[] = [];
  for (const dir of workspaces) {
    try {
      const real = fs.realpathSync(dir);
      if (fs.statSync(real).isDirectory() && !roots.includes(real)) roots.push(real);
    } catch {
      // 目录被移走时跳过，列表里不再出现。
    }
  }
  return roots;
}

function resolveInside(target: string, roots: string[]): string {
  let real: string;
  try {
    real = fs.realpathSync(path.resolve(target));
  } catch {
    throw new Error("文件不存在");
  }
  if (!workspaceFor(real, roots)) throw new Error("只能访问已添加的项目目录");
  return real;
}

function kindOf(full: string, roots: string[]): FileKind {
  try {
    const lst = fs.lstatSync(full);
    if (lst.isSymbolicLink()) {
      const real = fs.realpathSync(full);
      if (!workspaceFor(real, roots)) return "other";
      const stat = fs.statSync(real);
      if (stat.isDirectory()) return "dir";
      if (stat.isFile()) return "file";
      return "other";
    }
    if (lst.isDirectory()) return "dir";
    if (lst.isFile()) return "file";
    return "other";
  } catch {
    return "other";
  }
}

function entryOf(full: string, name: string, roots: string[]): FileEntry {
  const kind = kindOf(full, roots);
  let size = 0;
  let mtime = 0;
  try {
    const stat = fs.statSync(full);
    size = stat.size;
    mtime = stat.mtimeMs;
  } catch {
    // 损坏的软链仍列出，打开时再报错。
  }
  return { name, path: full, kind, size, mtime };
}

export function sortEntries(entries: FileEntry[]): FileEntry[] {
  return entries.sort((a, b) => {
    if (a.kind === "dir" && b.kind !== "dir") return -1;
    if (a.kind !== "dir" && b.kind === "dir") return 1;
    return a.name.localeCompare(b.name, "zh-CN", { sensitivity: "base" });
  });
}

function parentOf(cwd: string, roots: string[]): string | null {
  if (roots.includes(cwd)) return roots.length > 1 ? "" : null;
  const parent = path.dirname(cwd);
  return workspaceFor(parent, roots) ? parent : null;
}

/** `dir` 为空时：多个项目先列出根目录，只有一个项目则直接进入该目录。 */
export function listWorkspace(dir: string | undefined, workspaces: string[]): FileListing {
  const roots = existingWorkspaces(workspaces);
  if (!roots.length) return { cwd: "", parent: null, roots: true, entries: [] };
  if (!dir) {
    if (roots.length === 1) return listWorkspace(roots[0], roots);
    return {
      cwd: "",
      parent: null,
      roots: true,
      entries: sortEntries(roots.map((root) => entryOf(root, path.basename(root) || root, roots))),
    };
  }
  const cwd = resolveInside(dir, roots);
  if (!fs.statSync(cwd).isDirectory()) throw new Error("不是目录");
  const names = fs.readdirSync(cwd);
  return {
    cwd,
    parent: parentOf(cwd, roots),
    roots: false,
    entries: sortEntries(names.map((name) => entryOf(path.join(cwd, name), name, roots))),
  };
}

export function looksBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8_192));
  return sample.includes(0);
}

export function readWorkspaceFile(file: string, workspaces: string[]): FileContent {
  const roots = existingWorkspaces(workspaces);
  const real = resolveInside(file, roots);
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new Error("不是文件");
  const name = path.basename(real);
  const ext = path.extname(name).toLowerCase();
  const mime = IMAGE_MIME[ext] ?? "application/octet-stream";
  const base = { path: real, name, size: stat.size, mtime: stat.mtimeMs, mime };

  if (IMAGE_MIME[ext]) {
    if (stat.size > IMAGE_LIMIT) return { ...base, kind: "too-large" };
    const data = fs.readFileSync(real);
    return { ...base, kind: "image", dataUrl: `data:${mime};base64,${data.toString("base64")}` };
  }

  if (stat.size > TEXT_LIMIT) {
    const fd = fs.openSync(real, "r");
    try {
      const buffer = Buffer.alloc(TEXT_LIMIT);
      const read = fs.readSync(fd, buffer, 0, TEXT_LIMIT, 0);
      const slice = buffer.subarray(0, read);
      if (looksBinary(slice)) return { ...base, kind: "too-large" };
      return { ...base, kind: "text", mime: "text/plain", text: slice.toString("utf8"), truncated: true };
    } finally {
      fs.closeSync(fd);
    }
  }

  const data = fs.readFileSync(real);
  if (looksBinary(data)) return { ...base, kind: "binary", mime: "application/octet-stream" };
  return { ...base, kind: "text", mime: "text/plain", text: data.toString("utf8") };
}

export function writeWorkspaceFile(file: string, text: string, workspaces: string[]): FileContent {
  const roots = existingWorkspaces(workspaces);
  const real = resolveInside(file, roots);
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new Error("不是文件");
  const ext = path.extname(real).toLowerCase();
  if (IMAGE_MIME[ext]) throw new Error("这个文件不能保存");
  if (stat.size > TEXT_LIMIT) throw new Error("文件太大，无法保存");
  if (Buffer.byteLength(text, "utf8") > TEXT_LIMIT) throw new Error("文件太大，无法保存");
  if (text.includes("\0")) throw new Error("不能保存二进制内容");
  const existing = fs.readFileSync(real);
  if (looksBinary(existing)) throw new Error("不能保存二进制内容");
  fs.writeFileSync(real, text, { encoding: "utf8" });
  return readWorkspaceFile(real, roots);
}

export function resolveWorkspacePath(target: string, workspaces: string[]): string {
  return resolveInside(target, existingWorkspaces(workspaces));
}

export function mimeOf(file: string): string {
  const ext = path.extname(file).toLowerCase();
  return (
    IMAGE_MIME[ext] ??
    {
      ".html": "text/html; charset=utf-8",
      ".htm": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".mjs": "text/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".svg": "image/svg+xml",
      ".pdf": "application/pdf",
      ".txt": "text/plain; charset=utf-8",
      ".md": "text/markdown; charset=utf-8",
      ".woff": "font/woff",
      ".woff2": "font/woff2",
      ".ttf": "font/ttf",
      ".mp3": "audio/mpeg",
      ".mp4": "video/mp4",
      ".webm": "video/webm",
      ".wasm": "application/wasm",
    }[ext] ??
    "application/octet-stream"
  );
}

function uniqueCopyPath(target: string): string {
  const dir = path.dirname(target);
  const ext = fs.statSync(target).isDirectory() ? "" : path.extname(target);
  const stem = path.basename(target, ext);
  let candidate = path.join(dir, `${stem} 副本${ext}`);
  let index = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${stem} 副本 ${index}${ext}`);
    index += 1;
  }
  return candidate;
}

function assertNotRoot(target: string, roots: string[]): void {
  if (roots.includes(target)) throw new Error("不能删除或移动项目根目录");
}

export function duplicateWorkspacePath(target: string, workspaces: string[]): string {
  const roots = existingWorkspaces(workspaces);
  const real = resolveInside(target, roots);
  assertNotRoot(real, roots);
  const dest = uniqueCopyPath(real);
  fs.cpSync(real, dest, { recursive: true, errorOnExist: true });
  return dest;
}

export function removeWorkspacePath(target: string, workspaces: string[]): void {
  const roots = existingWorkspaces(workspaces);
  const real = resolveInside(target, roots);
  assertNotRoot(real, roots);
  fs.rmSync(real, { recursive: true, force: false });
}

export function renameWorkspacePath(target: string, name: string, workspaces: string[]): string {
  const roots = existingWorkspaces(workspaces);
  const real = resolveInside(target, roots);
  assertNotRoot(real, roots);
  const next = name.trim();
  if (!next || next === "." || next === ".." || next.includes("/") || next.includes("\\") || next.includes("\0")) {
    throw new Error("名称无效");
  }
  const dest = path.join(path.dirname(real), next);
  if (dest === real) return real;
  if (fs.existsSync(dest)) throw new Error("已有同名文件");
  if (!workspaceFor(path.dirname(real), roots)) throw new Error("只能访问已添加的项目目录");
  fs.renameSync(real, dest);
  return dest;
}

export function relativeWorkspacePath(target: string, workspaces: string[]): string {
  const roots = existingWorkspaces(workspaces);
  const real = resolveInside(target, roots);
  const root = workspaceFor(real, roots);
  if (!root) throw new Error("只能访问已添加的项目目录");
  return path.relative(root, real) || path.basename(root);
}
