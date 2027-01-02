// 项目 Git 面板里的 git 查询、切换和更新，在 Mac 上执行。
// 仓库的 .git 虚拟机里可以改写，所以这里禁用钩子，并拒绝能在本机执行命令的仓库配置。
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { workspaceFor } from "./config";
import { existingWorkspaces } from "./files";
import { killGroup } from "./vm/sshGroup";

const run = promisify(execFile);
const QUERY_TIMEOUT_MS = 20_000;
const PULL_TIMEOUT_MS = 120_000;
const MAX_REPOS = 30;
const MAX_FILES = 200;

export type GitOperation = "" | "merge" | "rebase" | "cherry-pick" | "revert";

export interface GitFile {
  path: string;
  /** 修改、新增、删除、改名、未跟踪、冲突。 */
  state: "M" | "A" | "D" | "R" | "?" | "U";
}

export interface GitRepo {
  path: string;
  name: string;
  /** 游离 HEAD 时为空。 */
  branch: string;
  upstream: string;
  ahead: number;
  behind: number;
  changed: number;
  /** 改动的文件，最多 MAX_FILES 个；总数看 changed。 */
  files: GitFile[];
  conflicts: string[];
  /** 进行到一半的操作。 */
  operation: GitOperation;
  /** 读不了这个仓库的原因。 */
  error?: string;
}

export interface GitBranch {
  name: string;
  remote: boolean;
  current: boolean;
}

/** 仓库自己的配置里出现这些键时，本机执行 git 会运行其中的命令。钩子和 fsmonitor 用 -c 覆盖，不在此列。 */
const RUNS_COMMAND =
  /^(filter\..*\.(clean|smudge|process)|merge\..*\.driver|diff\.external|diff\..*\.(command|textconv)|gpg\.(.*\.)?program|credential\.(.*\.)?helper|core\.(sshcommand|gitproxy|askpass|alternaterefscommand|worktree)|remote\..*\.(receivepack|uploadpack|vcs)|uploadpack\.packobjectshook)$/i;
const LFS_FILTER = /^git-lfs (clean|smudge|filter-process)( --skip)?( -- %f)?$/;
/** 只用来挑 SSH 密钥的命令：ssh 加固定几个选项，没有能执行命令的参数和 shell 字符。 */
const PICK_KEY_SSH =
  /^ssh(?: +(?:-F +\/dev\/null|-i +(?!-)[\w.~/-]+|-o +(?:IdentitiesOnly=yes|BatchMode=yes|StrictHostKeyChecking=(?:yes|accept-new))))+$/;

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // 从访达启动时 PATH 里没有 Homebrew，git-lfs 之类会找不到。
    PATH: [process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].filter(Boolean).join(":"),
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_EDITOR: "true",
    GIT_PAGER: "cat",
  };
}

async function git(cwd: string, args: string[], timeout = QUERY_TIMEOUT_MS): Promise<string> {
  try {
    const { stdout } = await run("git", args, { cwd, env: gitEnv(), timeout, maxBuffer: 8 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    const failed = err as { stderr?: string; stdout?: string; message: string; killed?: boolean };
    if (failed.killed) throw new Error("git 执行超时");
    const text = `${failed.stderr ?? ""}\n${failed.stdout ?? ""}`.trim() || failed.message;
    throw new Error(text.split("\n").slice(-6).join("\n"));
  }
}

const optional = (cwd: string, args: string[]) => git(cwd, args).then((out) => out.trim(), () => "");

/** 覆盖仓库配置里能执行命令的项；仓库指定了密钥时沿用，否则用本机全局的 SSH 命令。 */
async function safeFlags(repoSsh = ""): Promise<string[]> {
  const ssh = repoSsh
    ? `${repoSsh} -o BatchMode=yes`
    : (await optional(os.homedir(), ["config", "--global", "--get", "core.sshCommand"])) || "ssh -o BatchMode=yes";
  return [
    "core.hooksPath=/dev/null",
    "core.fsmonitor=false",
    "protocol.ext.allow=never",
    "submodule.recurse=false",
    `core.sshCommand=${ssh}`,
  ].flatMap((item) => ["-c", item]);
}

async function assertSafe(repo: string, roots: string[]): Promise<{ repo: string; gitDir: string; ssh: string }> {
  const real = fs.realpathSync(repo);
  if (!workspaceFor(real, roots)) throw new Error("只能访问已添加的项目目录");
  const dirs = (await git(real, ["rev-parse", "--absolute-git-dir", "--git-common-dir"])).trim().split("\n");
  // .git 文件可以指向任意目录，指到项目外时不操作。
  for (const dir of dirs) {
    if (!workspaceFor(fs.realpathSync(path.resolve(real, dir)), roots)) throw new Error("仓库的 git 目录不在已添加的项目目录内");
  }
  const fields = (await git(real, ["config", "--list", "--show-scope", "--includes", "-z"])).split("\0");
  let ssh = "";
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i] !== "local" && fields[i] !== "worktree") continue;
    const [key = "", ...rest] = fields[i + 1]!.split("\n");
    if (!RUNS_COMMAND.test(key)) continue;
    if (key.startsWith("filter.lfs.") && LFS_FILTER.test(rest.join("\n"))) continue;
    if (key.toLowerCase() === "core.sshcommand" && PICK_KEY_SSH.test(rest.join("\n"))) {
      ssh = rest.join("\n");
      continue;
    }
    throw new Error(`仓库配置 ${key} 会在本机执行命令，请在终端里操作这个仓库`);
  }
  return { repo: real, gitDir: dirs[0]!, ssh };
}

/** porcelain v2 里路径从第几个字段开始：普通、改名、冲突记录。 */
const PATH_FIELD: Record<string, number> = { "1": 8, "2": 9, u: 10 };

function fileOf(record: string): GitFile {
  const [kind = "", xy = ""] = record.split(" ");
  if (kind === "?") return { path: record.slice(2), state: "?" };
  const path = record.split(" ").slice(PATH_FIELD[kind]).join(" ");
  if (kind !== "1") return { path, state: kind === "u" ? "U" : "R" };
  // XY 依次是暂存区和工作区的状态，没变的一侧是 "."。
  const code = xy[0] === "." ? xy[1] : xy[0];
  return { path, state: code === "A" || code === "D" ? code : "M" };
}

export function parseStatus(text: string): Pick<GitRepo, "branch" | "upstream" | "ahead" | "behind" | "changed" | "files" | "conflicts"> {
  const result = { branch: "", upstream: "", ahead: 0, behind: 0, changed: 0, files: [] as GitFile[], conflicts: [] as string[] };
  const records = text.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record.startsWith("# branch.head ")) {
      const head = record.slice("# branch.head ".length);
      result.branch = head === "(detached)" ? "" : head;
    } else if (record.startsWith("# branch.upstream ")) {
      result.upstream = record.slice("# branch.upstream ".length);
    } else if (record.startsWith("# branch.ab ")) {
      const match = /\+(\d+) -(\d+)/.exec(record);
      result.ahead = Number(match?.[1] ?? 0);
      result.behind = Number(match?.[2] ?? 0);
    } else if (/^[12u?] /.test(record)) {
      result.changed += 1;
      const file = fileOf(record);
      if (result.files.length < MAX_FILES) result.files.push(file);
      if (file.state === "U") result.conflicts.push(file.path);
      // 改名记录后面单独跟着原路径。
      if (record.startsWith("2 ")) i += 1;
    }
  }
  return result;
}

function operationOf(gitDir: string): GitOperation {
  const has = (name: string) => fs.existsSync(path.join(gitDir, name));
  if (has("rebase-merge") || has("rebase-apply")) return "rebase";
  if (has("MERGE_HEAD")) return "merge";
  if (has("CHERRY_PICK_HEAD")) return "cherry-pick";
  if (has("REVERT_HEAD")) return "revert";
  return "";
}

async function inspect(dir: string, name: string, roots: string[]): Promise<GitRepo> {
  try {
    const { repo, gitDir, ssh } = await assertSafe(dir, roots);
    const text = await git(repo, [...(await safeFlags(ssh)), "status", "--porcelain=v2", "--branch", "-z", "--ignore-submodules=dirty"]);
    return { path: repo, name, ...parseStatus(text), operation: operationOf(gitDir) };
  } catch (err) {
    return { path: dir, name, branch: "", upstream: "", ahead: 0, behind: 0, changed: 0, files: [], conflicts: [], operation: "", error: (err as Error).message };
  }
}

/** 项目目录本身是仓库（或在仓库里）就用它，否则看下一层子目录。 */
export async function gitRepos(project: string, workspaces: string[]): Promise<GitRepo[]> {
  const roots = existingWorkspaces(workspaces);
  const dir = fs.realpathSync(project);
  if (!workspaceFor(dir, roots)) throw new Error("只能访问已添加的项目目录");
  const top = fs.existsSync(path.join(dir, ".git")) ? dir : await optional(dir, ["rev-parse", "--show-toplevel"]);
  if (top && workspaceFor(top, roots)) return [await inspect(top, path.basename(top), roots)];
  const children = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((item) => item.isDirectory() && fs.existsSync(path.join(dir, item.name, ".git")))
    .map((item) => item.name)
    .sort()
    .slice(0, MAX_REPOS);
  return Promise.all(children.map((name) => inspect(path.join(dir, name), name, roots)));
}

export interface GitInitOptions {
  branch: string;
  /** 下面三项留空表示不设置。 */
  remote: string;
  userName: string;
  userEmail: string;
}

const globalConfig = (key: string) => optional(os.homedir(), ["config", "--global", "--get", key]);

/** 初始化表单的默认值，取自本机的全局 git 配置。 */
export async function gitInitDefaults(): Promise<GitInitOptions> {
  const [branch, userName, userEmail] = await Promise.all(["init.defaultBranch", "user.name", "user.email"].map(globalConfig));
  return { branch: branch || "main", remote: "", userName: userName!, userEmail: userEmail! };
}

/** 把项目目录初始化为仓库，只建仓库和配置，不提交文件。 */
export async function gitInit(project: string, options: GitInitOptions, workspaces: string[]): Promise<void> {
  const dir = fs.realpathSync(project);
  if (!workspaceFor(dir, existingWorkspaces(workspaces))) throw new Error("只能访问已添加的项目目录");
  // lstat 连指向别处的悬空链接也算已存在。
  if (fs.lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false })) throw new Error("这个目录已经有 .git");
  const [branch, remote, userName, userEmail] = [options.branch, options.remote, options.userName, options.userEmail].map((value) => value.trim()) as [string, string, string, string];
  const validBranch = !!branch && !branch.startsWith("-") && (await git(dir, ["check-ref-format", `refs/heads/${branch}`]).then(() => true, () => false));
  if (!validBranch) throw new Error("分支名无效");
  // “名称::地址”会调用远程助手程序，例如 ext:: 能执行任意命令。
  if (remote && (!/^[^-\s\u0000-\u001f][^\s\u0000-\u001f]{0,499}$/.test(remote) || /^[\w+.-]+::/.test(remote))) throw new Error("远程仓库地址无效");
  if (/[\u0000-\u001f]/.test(userName + userEmail)) throw new Error("姓名和邮箱不能包含控制字符");

  await git(dir, ["-c", "core.hooksPath=/dev/null", "init", "-q", "-b", branch]);
  if (remote) await git(dir, ["remote", "add", "origin", remote]);
  for (const [key, value] of [["user.name", userName], ["user.email", userEmail]] as const) {
    if (value && value !== (await globalConfig(key))) await git(dir, ["config", key, value]);
  }
}

/** 本地分支，以及还没有同名本地分支的远程分支；按最近提交排序。 */
export async function gitBranches(dir: string, workspaces: string[]): Promise<GitBranch[]> {
  const { repo } = await assertSafe(dir, existingWorkspaces(workspaces));
  const current = await optional(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const refs = (await git(repo, ["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads", "refs/remotes"])).split("\n");
  const local = refs.filter((ref) => ref.startsWith("refs/heads/")).map((ref) => ref.slice("refs/heads/".length));
  const remote = refs
    .filter((ref) => ref.startsWith("refs/remotes/") && !ref.endsWith("/HEAD"))
    .map((ref) => ref.slice("refs/remotes/".length))
    .filter((name) => !local.includes(name.slice(name.indexOf("/") + 1)));
  return [
    ...local.map((name) => ({ name, remote: false, current: name === current })),
    ...remote.map((name) => ({ name, remote: true, current: false })),
  ];
}

export async function gitSwitch(dir: string, branch: string, workspaces: string[]): Promise<void> {
  const found = (await gitBranches(dir, workspaces)).find((item) => item.name === branch);
  if (!found) throw new Error("找不到这个分支");
  const args = found.remote ? ["switch", "--track", found.name] : ["switch", found.name];
  const { repo, ssh } = await assertSafe(dir, existingWorkspaces(workspaces));
  await git(repo, [...(await safeFlags(ssh)), ...args], PULL_TIMEOUT_MS);
}

/** 拉取当前分支。产生冲突时不算失败，返回最新状态。 */
export async function gitPull(dir: string, workspaces: string[]): Promise<GitRepo> {
  const roots = existingWorkspaces(workspaces);
  const { repo, ssh } = await assertSafe(dir, roots);
  const configured = (await optional(repo, ["config", "--get", "pull.rebase"])) || (await optional(repo, ["config", "--get", "pull.ff"]));
  let failure: Error | undefined;
  try {
    // 没设置过合并方式时 git 会拒绝分叉的拉取，这里按默认的合并处理。
    const args = ["pull", "--no-recurse-submodules", ...(configured ? [] : ["--no-rebase"])];
    await git(repo, [...(await safeFlags(ssh)), ...args], PULL_TIMEOUT_MS);
  } catch (err) {
    failure = err as Error;
  }
  const state = await inspect(repo, path.basename(repo), roots);
  if (failure && !state.conflicts.length) throw failure;
  return state;
}

const CLONE_IDLE_MS = 5 * 60_000;
export const CLONE_CANCELLED = "已取消克隆";

const CLONE_STAGES: [RegExp, string][] = [
  [/Counting objects|Compressing objects|Enumerating objects/, "正在准备"],
  [/Receiving objects/, "正在下载"],
  [/Resolving deltas/, "正在整理"],
  [/Updating files|Checking out files/, "正在检出文件"],
];

/** 把 git clone --progress 的一行输出换成界面上的进度。 */
export function cloneProgress(line: string): string {
  const stage = CLONE_STAGES.find(([pattern]) => pattern.test(line))?.[1];
  if (!stage) return "";
  const percent = /(\d+)%/.exec(line)?.[1];
  const speed = /,\s*([\d.]+ \S+ \| [\d.]+ \S+\/s)/.exec(line)?.[1];
  return `${stage}${percent ? ` ${percent}%` : ""}${speed ? `（${speed.replace(" | ", "，")}）` : ""}`;
}

export function cloneError(output: string): string {
  const lines = output.split(/[\r\n]+/).map((line) => line.trim()).filter((line) => line && !cloneProgress(line) && !/^(Cloning into|remote:\s*$)/.test(line) && !/done\.$/.test(line));
  const detail = lines.slice(-4).join("\n");
  const hint = /Host key verification failed/.test(output)
    ? "这台 Mac 还没有信任该服务器的 SSH 主机密钥。请先在终端里用 ssh 连接一次并确认，或改用 HTTPS 地址。"
    : /Permission denied \(publickey/.test(output)
      ? "SSH 认证失败。请确认这台 Mac 上的 SSH 密钥可用；带口令的密钥需要先加入 ssh-agent。"
      : /could not read (Username|Password)|Authentication failed|terminal prompts disabled|HTTP Basic: Access denied/.test(output)
        ? "认证失败。请先在这台 Mac 的终端里克隆或拉取一次，让 Git 记住凭据，或改用 SSH 地址。"
        : /not found|does not exist|does not appear to be a git repository/i.test(output)
          ? "找不到这个仓库，或者当前账号没有访问权限。"
          : /Could not resolve host|Failed to connect|Connection (timed out|refused)|Operation timed out/i.test(output)
            ? "连不上仓库服务器，请检查地址和网络。"
            : "克隆失败。";
  return detail ? `${hint}\n${detail}` : hint;
}

export interface CloneOptions {
  signal?: AbortSignal;
  onProgress?: (text: string) => void;
  /** 只给测试用：允许从本机目录克隆。 */
  allowLocal?: boolean;
}

/** 用本机的 Git 和凭据把仓库克隆到 dir，dir 必须还不存在。 */
export async function gitClone(url: string, dir: string, { signal, onProgress, allowLocal = false }: CloneOptions = {}): Promise<void> {
  const flags = await safeFlags();
  if (signal?.aborted) throw new Error(CLONE_CANCELLED);
  const env = gitEnv();
  // 用户在全局配置里放开的协议也不越过这个范围。
  env.GIT_ALLOW_PROTOCOL = allowLocal ? "file:https:http:ssh:git" : "https:http:ssh:git";
  env.GIT_ASKPASS = "";
  env.SSH_ASKPASS_REQUIRE = "never";
  env.GCM_INTERACTIVE = "never";
  await new Promise<void>((resolve, reject) => {
    // 单独的进程组，取消时连同 ssh 和下载进程一起结束，也不会去抢终端要密码。
    const child = spawn("git", [...flags, "clone", "--progress", "--no-recurse-submodules", "--", url, dir], {
      cwd: path.dirname(dir),
      env,
      stdio: ["ignore", "ignore", "pipe"],
      detached: true,
    });
    let output = "";
    let rest = "";
    let shown = "";
    let stopped = "";
    let timer: NodeJS.Timeout | undefined;
    const stop = (reason: string) => {
      stopped ||= reason;
      killGroup(child);
    };
    const idle = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stop("克隆长时间没有进展，已停止"), CLONE_IDLE_MS);
    };
    const cancel = () => stop(CLONE_CANCELLED);
    signal?.addEventListener("abort", cancel, { once: true });
    idle();
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      idle();
      output = (output + chunk).slice(-8_000);
      const lines = (rest + chunk).split(/[\r\n]/);
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const text = cloneProgress(line);
        if (text && text !== shown) onProgress?.((shown = text));
      }
    });
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    };
    child.once("error", (err: NodeJS.ErrnoException) => {
      done();
      reject(new Error(err.code === "ENOENT" ? "这台 Mac 上找不到 git，请先安装" : err.message));
    });
    child.once("close", (code) => {
      done();
      if (stopped) reject(new Error(stopped));
      else if (code === 0) resolve();
      else reject(new Error(cloneError(output)));
    });
  });
}
