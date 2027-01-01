// 项目行上的 Git 下拉菜单：分支、切换、更新直接执行；提交、推送和处理冲突交给快捷任务里配置的 Agent。
import type { GitRepo } from "../core/git";
import { ACTION_TITLE } from "../core/quickActions";
import { menu, toast, type MenuItem } from "./dom";
import { gitWorking, runAction } from "./store";

const MAX_CONFLICT_ROWS = 8;
/** 正在切换或更新的仓库。 */
const running = new Set<string>();

interface Point {
  x: number;
  y: number;
}

interface Context {
  anchor: HTMLElement;
  at: Point;
  project: string;
}

const message = (err: unknown): string => (err as Error).message;
const conflicted = (repo: GitRepo): boolean => !!repo.conflicts.length || !!repo.operation;
const branchText = (repo: GitRepo): string =>
  [repo.branch || "游离 HEAD", repo.ahead && `↑${repo.ahead}`, repo.behind && `↓${repo.behind}`].filter(Boolean).join(" ");

const info = (label: string, title = ""): MenuItem => ({ label, title, className: "menu-title", disabled: true, action: () => undefined });

function conflictItems(context: Context, repo: GitRepo): MenuItem[] {
  if (!conflicted(repo)) return [];
  const hidden = repo.conflicts.length - MAX_CONFLICT_ROWS;
  return [
    {
      label: repo.conflicts.length ? `处理冲突（${repo.conflicts.length} 个文件）` : `处理未完成的 ${repo.operation}`,
      className: "warn",
      action: () => void runAction("resolve", context.project),
    },
    ...repo.conflicts.slice(0, MAX_CONFLICT_ROWS).map((file) => info(file, file)),
    ...(hidden > 0 ? [info(`还有 ${hidden} 个文件`)] : []),
  ];
}

/** 切换和更新会动工作区，Agent 正在改仓库时不做。 */
async function exclusive(context: Context, repo: GitRepo, work: () => Promise<void>): Promise<void> {
  if (gitWorking(context.project)) {
    toast("Git 任务还在进行中，完成后再操作");
    return;
  }
  if (running.has(repo.path)) {
    toast("上一个 git 操作还没结束");
    return;
  }
  running.add(repo.path);
  try {
    await work();
  } catch (err) {
    toast(message(err));
  } finally {
    running.delete(repo.path);
  }
}

function update(context: Context, repo: GitRepo): Promise<void> {
  return exclusive(context, repo, async () => {
    toast(`正在更新 ${repo.name}`);
    const next = await window.cage.git.pull(repo.path);
    if (!conflicted(next)) {
      toast(`${repo.name} 已更新`);
      return;
    }
    toast("更新产生了冲突，点击“处理冲突”交给 Agent");
    repoMenu(context, { ...next, name: repo.name });
  });
}

async function branchMenu(context: Context, repo: GitRepo): Promise<void> {
  let branches;
  try {
    branches = await window.cage.git.branches(repo.path);
  } catch (err) {
    toast(message(err));
    return;
  }
  if (!branches.length) {
    toast("还没有任何分支");
    return;
  }
  menu(
    context.anchor,
    branches.map((branch) => ({
      label: branch.remote ? `${branch.name}（远程）` : branch.name,
      checked: branch.current,
      action: () => {
        if (branch.current) return;
        void exclusive(context, repo, async () => {
          await window.cage.git.switch(repo.path, branch.name);
          toast(`${repo.name} 已切换到 ${branch.name}`);
        });
      },
    })),
    false,
    branches.length > 8,
    context.at,
  );
}

function repoItems(context: Context, repo: GitRepo): MenuItem[] {
  if (repo.error) return [info(repo.error, repo.error)];
  const blocked = conflicted(repo) ? "先处理冲突" : "";
  const noPull = blocked || (!repo.branch ? "游离 HEAD 不能更新" : !repo.upstream ? "当前分支没有上游分支" : "");
  return [
    info(`当前分支：${branchText(repo)}${repo.changed ? ` · ${repo.changed} 个改动` : ""}`, repo.upstream ? `上游：${repo.upstream}` : "没有上游分支"),
    ...conflictItems(context, repo),
    { label: "更新（git pull）", title: noPull, disabled: !!noPull, action: () => void update(context, repo) },
    { label: "切换分支…", title: blocked, disabled: !!blocked, action: () => void branchMenu(context, repo) },
  ];
}

/** 提交和推送由 Agent 处理整个项目（含多个仓库）。 */
function commitItems(context: Context, repos: GitRepo[]): MenuItem[] {
  const blocked = repos.some(conflicted) ? "先处理冲突" : "";
  const clean = repos.every((repo) => !repo.error && !repo.changed);
  const pushed = clean && repos.every((repo) => repo.upstream && !repo.ahead);
  return [
    {
      label: ACTION_TITLE.commit,
      title: blocked || (clean ? "没有改动" : ""),
      disabled: !!blocked || clean,
      action: () => void runAction("commit", context.project),
    },
    {
      label: ACTION_TITLE.push,
      title: blocked || (pushed ? "没有要提交或推送的内容" : ""),
      disabled: !!blocked || pushed,
      action: () => void runAction("push", context.project),
    },
  ];
}

const show = (context: Context, items: MenuItem[]) => menu(context.anchor, items, false, false, context.at);

/** 单个仓库的项目直接显示全部操作；多仓库时这是某一个仓库的子菜单。 */
function repoMenu(context: Context, repo: GitRepo, single = true): void {
  show(context, [...repoItems(context, repo), ...(single && !repo.error ? commitItems(context, [repo]) : [])]);
}

export async function openGitMenu(anchor: HTMLElement, project: string): Promise<void> {
  // 读取仓库期间侧栏可能重绘，先记下按钮位置。
  const rect = anchor.getBoundingClientRect();
  const context: Context = { anchor, at: { x: rect.left, y: rect.bottom + 4 }, project };
  let repos: GitRepo[];
  try {
    repos = await window.cage.git.repos(project);
  } catch (err) {
    toast(message(err));
    return;
  }
  const [first] = repos;
  if (!first) {
    toast("这个项目里没有 git 仓库");
    return;
  }
  if (repos.length === 1) {
    repoMenu(context, first);
    return;
  }
  show(context, [
    ...repos.map((repo) => ({
      label: `${repo.name} · ${repo.error ? "无法读取" : branchText(repo)}${conflicted(repo) ? " · 有冲突" : ""}`,
      title: repo.error ?? repo.path,
      className: conflicted(repo) ? "warn" : undefined,
      action: () => repoMenu(context, repo, false),
    })),
    ...commitItems(context, repos),
  ]);
}
