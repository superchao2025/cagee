// 浏览和编辑虚拟机里的文件：经 ssh 以 cage 用户执行，能读写什么由虚拟机内的权限决定。
import path from "node:path";
import {
  IMAGE_LIMIT,
  TEXT_LIMIT,
  imageMime,
  looksBinary,
  sortEntries,
  type FileContent,
  type FileEntry,
  type FileListing,
} from "../files";
import { vmPathOf, vmUri } from "../vmPath";
import { quote } from "./ssh";

const LIST_LIMIT = 2_000;

const SCRIPT = `
import base64, errno, json, os, shutil, stat, sys

args = json.loads(base64.b64decode(sys.argv[1]))
target = args["path"]

class Refused(Exception):
    pass

def kind_of(full):
    try:
        info = os.stat(full)
    except OSError:
        return "other", 0, 0
    kind = "dir" if stat.S_ISDIR(info.st_mode) else "file" if stat.S_ISREG(info.st_mode) else "other"
    return kind, info.st_size, info.st_mtime * 1000

def canonical(full):
    return os.path.join(os.path.realpath(os.path.dirname(full)), os.path.basename(full))

def guard(full):
    # 挂载点是 Mac 上的共享目录，删除或移动它的上级会连带宿主文件。
    real = canonical(full)
    mounts = []
    try:
        with open(args.get("mounts") or "/proc/mounts") as table:
            mounts = [line.split()[1].replace("\\\\040", " ") for line in table if len(line.split()) > 1]
    except OSError:
        pass
    if real == "/" or any(item == real or item.startswith(real + "/") for item in mounts if item != "/"):
        raise Refused("这是挂载目录或它的上级，不能删除、移动或整个复制")
    return real

def require_file(full):
    if not stat.S_ISREG(os.stat(full).st_mode):
        raise Refused("不是文件")

def run():
    op = args["op"]
    if op == "list":
        names = os.listdir(target)
        entries = []
        for name in names:
            kind, size, mtime = kind_of(os.path.join(target, name))
            entries.append({"name": name, "kind": kind, "size": size, "mtime": mtime})
        entries.sort(key=lambda item: (item["kind"] != "dir", item["name"].lower()))
        return {"entries": entries[: args["limit"]], "truncated": len(entries) > args["limit"]}
    if op == "stat":
        kinds = {}
        for item in args["paths"]:
            kind = kind_of(item)[0]
            if kind != "other":
                kinds[item] = kind
        return kinds
    if op == "read":
        require_file(target)
        info = os.stat(target)
        limit = args["imageLimit"] if args["image"] else args["textLimit"]
        result = {"size": info.st_size, "mtime": info.st_mtime * 1000}
        if args["image"] and info.st_size > limit:
            return result
        with open(target, "rb") as handle:
            data = handle.read(limit + 1)
        result["truncated"] = len(data) > limit
        result["data"] = base64.b64encode(data[:limit]).decode()
        return result
    if op == "write":
        require_file(target)
        data = sys.stdin.buffer.read()
        with open(target, "r+b") as handle:
            head = handle.read(8192)
            if b"\\0" in head:
                raise Refused("不能保存二进制内容")
            if os.fstat(handle.fileno()).st_size > args["textLimit"]:
                raise Refused("文件太大，无法保存")
            handle.seek(0)
            handle.write(data)
            handle.truncate()
        return {}
    if op == "rename":
        source = guard(target)
        dest = os.path.join(os.path.dirname(source), args["name"])
        if dest != source:
            if os.path.lexists(dest):
                raise Refused("已有同名文件")
            os.rename(source, dest)
        return {"path": dest}
    if op == "duplicate":
        source = guard(target)
        folder = os.path.isdir(source) and not os.path.islink(source)
        stem, ext = (os.path.basename(source), "") if folder else os.path.splitext(os.path.basename(source))
        parent = os.path.dirname(source)
        dest, index = os.path.join(parent, stem + " 副本" + ext), 2
        while os.path.lexists(dest):
            dest, index = os.path.join(parent, "%s 副本 %d%s" % (stem, index, ext)), index + 1
        if folder:
            shutil.copytree(source, dest, symlinks=True)
        else:
            shutil.copy2(source, dest, follow_symlinks=False)
        return {"path": dest}
    if op == "remove":
        source = guard(target)
        if os.path.isdir(source) and not os.path.islink(source):
            shutil.rmtree(source)
        else:
            os.remove(source)
        return {}
    raise Refused("不支持的操作")

MESSAGES = {
    errno.EACCES: "没有权限（以虚拟机里的 cage 用户操作）",
    errno.EPERM: "没有权限（以虚拟机里的 cage 用户操作）",
    errno.EROFS: "只读目录，不能修改",
    errno.ENOENT: "文件不存在",
    errno.ENOTDIR: "不是目录",
}

try:
    output = run()
except Refused as error:
    output = {"error": str(error)}
except shutil.Error:
    output = {"error": "部分内容复制失败"}
except OSError as error:
    output = {"error": MESSAGES.get(error.errno) or error.strerror or str(error)}
print(json.dumps(output))
`;

export type VmRun = (command: string, options: { input?: string; timeoutMs: number }) => Promise<string>;

interface RawRead {
  size: number;
  mtime: number;
  truncated?: boolean;
  data?: string;
}

export function vmFiles(run: VmRun, mountsFile?: string) {
  async function call<T>(args: Record<string, unknown>, input?: string): Promise<T> {
    const payload = Buffer.from(JSON.stringify({ ...args, mounts: mountsFile }), "utf8").toString("base64");
    const timeoutMs = args.op === "list" || args.op === "stat" ? 15_000 : 60_000;
    const output = await run(`PYTHONUTF8=1 python3 -c ${quote(SCRIPT)} ${quote(payload)}`, { input, timeoutMs });
    const result = JSON.parse(output) as T & { error?: string };
    if (result.error) throw new Error(result.error);
    return result;
  }

  async function read(file: string): Promise<FileContent> {
    const target = vmPathOf(file);
    const name = path.posix.basename(target);
    const image = imageMime(name);
    const raw = await call<RawRead>({ op: "read", path: target, image: !!image, textLimit: TEXT_LIMIT, imageLimit: IMAGE_LIMIT });
    const base = { path: file, name, size: raw.size, mtime: raw.mtime, mime: image ?? "application/octet-stream" };
    if (raw.data === undefined) return { ...base, kind: "too-large" };
    if (image) {
      return raw.truncated ? { ...base, kind: "too-large" } : { ...base, kind: "image", dataUrl: `data:${image};base64,${raw.data}` };
    }
    const data = Buffer.from(raw.data, "base64");
    if (looksBinary(data)) return { ...base, kind: raw.truncated ? "too-large" : "binary" };
    return { ...base, kind: "text", mime: "text/plain", text: data.toString("utf8"), ...(raw.truncated && { truncated: true }) };
  }

  return {
    read,

    /** 这些绝对路径里确实存在的文件和目录。 */
    async stat(files: string[]): Promise<Record<string, "file" | "dir">> {
      return files.length ? call<Record<string, "file" | "dir">>({ op: "stat", path: "/", paths: files }) : {};
    },

    /** 文件开头的一段原始内容。 */
    async bytes(file: string, limit: number): Promise<{ size: number; mtime: number; data: Buffer }> {
      const raw = await call<RawRead>({ op: "read", path: vmPathOf(file), image: false, textLimit: limit, imageLimit: limit });
      return { size: raw.size, mtime: raw.mtime, data: Buffer.from(raw.data ?? "", "base64") };
    },

    async list(dir: string): Promise<FileListing> {
      const target = vmPathOf(dir);
      const raw = await call<{ entries: Omit<FileEntry, "path">[]; truncated: boolean }>({ op: "list", path: target, limit: LIST_LIMIT });
      const entries = raw.entries.map((entry) => ({ ...entry, path: vmUri(path.posix.join(target, entry.name)) }));
      return { cwd: dir, parent: null, roots: false, entries: sortEntries(entries), truncated: raw.truncated };
    },

    async write(file: string, text: string): Promise<FileContent> {
      const target = vmPathOf(file);
      if (imageMime(target)) throw new Error("这个文件不能保存");
      if (Buffer.byteLength(text, "utf8") > TEXT_LIMIT) throw new Error("文件太大，无法保存");
      if (text.includes("\0")) throw new Error("不能保存二进制内容");
      await call({ op: "write", path: target, textLimit: TEXT_LIMIT }, text);
      return read(file);
    },

    async rename(file: string, name: string): Promise<string> {
      const next = name.trim();
      if (!next || next === "." || next === ".." || next.includes("/") || next.includes("\0")) throw new Error("名称无效");
      return vmUri((await call<{ path: string }>({ op: "rename", path: vmPathOf(file), name: next })).path);
    },

    async duplicate(file: string): Promise<string> {
      return vmUri((await call<{ path: string }>({ op: "duplicate", path: vmPathOf(file) })).path);
    },

    async remove(file: string): Promise<void> {
      await call({ op: "remove", path: vmPathOf(file) });
    },
  };
}
