// 项目行上的 Git 面板：分支、改动和冲突一屏看清。切换和更新直接执行，提交、推送和处理冲突交给快捷任务里配置的 Agent。
import type { GitBranch, GitFile, GitRepo } from "../core/git";
import { ACTION_TITLE, type QuickAction } from "../core/quickActions";
import { dialog, h, icon, iconButton, toast, type IconName } from "./dom";
import { gitWorking, runAction, runnerText, show, state } from "./store";

/** 仓库目录 → 正在做的事。面板关掉后操作仍在进行，所以放在外面。 */
const running = new Map<string, string>();

const OPERATION: Record<string, string> = { merge: "合并进行中", rebase: "变基进行中", "cherry-pick": "拣选进行中", revert: "回退进行中" };
const MARK: Record<GitFile["state"], [string, string]> = {
  M: ["修改", ""],
  A: ["新增", "added"],
  "?": ["未跟踪", "added"],
  D: ["删除", "removed"],
  R: ["改名", ""],
  U: ["冲突", "removed"],
};

const message = (err: unknown): string => (err as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, "");
const conflicted = (repo: GitRepo): boolean => !!repo.conflicts.length || !!repo.operation;

const textButton = (name: IconName, label: string, onclick: () => void, title = "", disabled = false): HTMLButtonElement =>
  h("button", { type: "button", class: "git-button", title, disabled, onclick }, icon(name), h("span", { textContent: label }));

const section = (label: string, rows: HTMLElement[], tool?: HTMLElement): HTMLElement =>
  h(
    "section",
    {},
    h("div", { class: "panel-label" }, h("span", { textContent: label }), tool),
    h("div", { class: "panel-rows git-list" }, ...rows),
  );

const empty = (name: IconName, text: string): HTMLElement => h("div", { class: "git-empty" }, icon(name), h("span", { textContent: text }));

function fileRow(file: GitFile): HTMLElement {
  const [label, tone] = MARK[file.state];
  return h(
    "div",
    { class: "git-file", title: `${label} ${file.path}` },
    h("span", { class: `git-mark ${tone}`, textContent: file.state }),
    h("span", { class: "git-path", textContent: file.path }),
  );
}

/** 填初始化信息的对话框；完成或取消后回到 Git 面板。 */
function openInitDialog(project: string): void {
  const input = (placeholder: string) => h("input", { placeholder, disabled: true });
  const fields = {
    branch: input("main"),
    remote: input("git@github.com:org/repo.git，可留空"),
    userName: input("留空用全局配置"),
    userEmail: input("留空用全局配置"),
  };
  const error = h("div", { class: "git-error" });
  const back = () => {
    close();
    openGitDialog(project);
  };
  const submit = async () => {
    if (confirm.disabled) return;
    confirm.disabled = true;
    error.textContent = "";
    try {
      await window.cage.git.init(project, {
        branch: fields.branch.value,
        remote: fields.remote.value,
        userName: fields.userName.value,
        userEmail: fields.userEmail.value,
      });
    } catch (err) {
      error.textContent = message(err);
      confirm.disabled = false;
      return;
    }
    toast("已初始化 Git 仓库");
    // 等待期间对话框可能已经被关掉，这时不再弹出面板。
    if (error.isConnected) back();
  };
  const confirm = h("button", { type: "button", class: "primary", textContent: "初始化", disabled: true, onclick: () => void submit() });
  const field = (label: string, node: HTMLElement) =>
    h("label", { class: "field" }, h("span", { class: "field-label", textContent: label }), h("span", {}, node));

  const close: () => void = dialog(
    "初始化 Git 仓库",
    h(
      "div",
      { class: "panel-body" },
      h("div", { class: "panel-project", textContent: project, title: project }),
      h(
        "div",
        {
          class: "env-form",
          onkeydown: (event: KeyboardEvent) => {
            if (event.key === "Enter" && !event.isComposing) void submit();
          },
        },
        field("初始分支", fields.branch),
        field("远程仓库", fields.remote),
        field("提交者姓名", fields.userName),
        field("提交者邮箱", fields.userEmail),
        error,
      ),
      h("div", { class: "panel-note", textContent: "只创建仓库，不提交文件。之后在 Git 面板里点“提交代码”。" }),
    ),
    [h("button", { type: "button", textContent: "取消", onclick: back }), confirm],
  );
  document.querySelector(".dialog")?.classList.add("panel-dialog");

  void window.cage.git.initDefaults().then(
    (defaults) => {
      for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
        fields[key].value = defaults[key];
        fields[key].disabled = false;
      }
      confirm.disabled = false;
      fields.branch.focus();
    },
    (err: Error) => (error.textContent = message(err)),
  );
}

export function openGitDialog(project: string): void {
  let repos: GitRepo[] | undefined;
  let failure = "";
  let selected = "";
  /** 打开分支列表时有值；null 表示还在读取。 */
  let branches: GitBranch[] | null | undefined;
  const name = project.split("/").filter(Boolean).pop() ?? project;
  const content = h("div", { class: "git-body" });

  const reload = async () => {
    try {
      repos = await window.cage.git.repos(project);
      failure = "";
    } catch (err) {
      failure = message(err);
    }
    render();
  };

  /** 切换和更新会动工作区，Agent 正在改仓库时不做。 */
  const exclusive = async (repo: GitRepo, doing: string, work: () => Promise<void>) => {
    if (gitWorking(project)) return toast("Git 任务还在进行中，完成后再操作");
    if (running.has(repo.path)) return toast("上一个 git 操作还没结束");
    running.set(repo.path, doing);
    failure = "";
    render();
    try {
      await work();
    } catch (err) {
      failure = message(err);
      if (!content.isConnected) toast(failure);
    } finally {
      running.delete(repo.path);
      render();
    }
  };

  const pull = (repo: GitRepo) =>
    exclusive(repo, "更新中…", async () => {
      const next = await window.cage.git.pull(repo.path);
      repos = repos?.map((item) => (item.path === repo.path ? { ...next, name: repo.name } : item));
      toast(conflicted(next) ? "更新产生了冲突，点“处理冲突”交给 Agent" : `${repo.name} 已更新`);
    });

  const switchTo = (repo: GitRepo, branch: GitBranch) =>
    exclusive(repo, "切换中…", async () => {
      await window.cage.git.switch(repo.path, branch.name);
      branches = undefined;
      await reload();
      toast(`${repo.name} 已切换到 ${branch.name}`);
    });

  const toggleBranches = async (repo: GitRepo) => {
    if (branches !== undefined) {
      branches = undefined;
      return render();
    }
    branches = null;
    failure = "";
    render();
    try {
      const found = await window.cage.git.branches(repo.path);
      // 读取期间用户可能已经收起或换了仓库。
      if (branches === null && selected === repo.path) branches = found;
    } catch (err) {
      failure = message(err);
      branches = undefined;
    }
    render();
  };

  const run = (action: QuickAction) => {
    close();
    void runAction(action, project);
  };

  const headCard = (repo: GitRepo): HTMLElement => {
    const doing = running.get(repo.path);
    const noPull = conflicted(repo) ? "先处理冲突" : !repo.branch ? "游离 HEAD 不能更新" : !repo.upstream ? "当前分支没有上游分支" : "";
    const moved = [repo.ahead && `领先 ${repo.ahead}`, repo.behind && `落后 ${repo.behind}`].filter(Boolean).join("，");
    return h(
      "div",
      { class: "git-head" },
      h(
        "div",
        { class: "git-current" },
        h(
          "button",
          {
            type: "button",
            class: "git-branch",
            title: conflicted(repo) ? "先处理冲突" : "切换分支",
            disabled: conflicted(repo) || !!doing,
            onclick: () => void toggleBranches(repo),
          },
          icon("branch"),
          h("strong", { textContent: repo.branch || "游离 HEAD" }),
          icon(branches === undefined ? "chevron" : "up"),
        ),
        h("div", { class: "git-sync", textContent: repo.upstream ? `${repo.upstream} · ${moved || "已同步"}` : "没有上游分支" }),
      ),
      textButton("pull", doing ?? "更新", () => void pull(repo), noPull || "git pull", !!noPull || !!doing),
      iconButton("refresh", "刷新", () => void reload()),
    );
  };

  const conflictCard = (repo: GitRepo): HTMLElement =>
    h(
      "div",
      { class: "git-conflict" },
      h(
        "div",
        { class: "git-conflict-head" },
        icon("warning"),
        h("strong", {
          textContent: [OPERATION[repo.operation] ?? "有冲突", repo.conflicts.length && `${repo.conflicts.length} 个冲突文件`].filter(Boolean).join(" · "),
        }),
        h("button", { type: "button", class: "primary", textContent: ACTION_TITLE.resolve, onclick: () => run("resolve") }),
      ),
      ...repo.conflicts.map((file) => h("div", { class: "git-path", textContent: file, title: file })),
    );

  const branchList = (repo: GitRepo): HTMLElement => {
    if (!branches) return section("分支", [empty("clock", "正在读取…")]);
    const rows = branches.map((branch) => ({
      branch,
      node: h(
        "button",
        {
          type: "button",
          class: branch.current ? "git-branch-row current" : "git-branch-row",
          disabled: branch.current || running.has(repo.path),
          onclick: () => void switchTo(repo, branch),
        },
        icon(branch.current ? "check" : "branch"),
        h("span", { class: "git-path", textContent: branch.name }),
        h("small", { textContent: branch.current ? "当前" : branch.remote ? "远程" : "" }),
      ),
    }));
    const search = h("input", { class: "git-search", placeholder: "输入筛选分支" });
    search.oninput = () => {
      const query = search.value.trim().toLowerCase();
      for (const { branch, node } of rows) node.hidden = !!query && !branch.name.toLowerCase().includes(query);
    };
    queueMicrotask(() => search.focus());
    return h(
      "div",
      { class: "git-body" },
      search,
      section("切换分支", rows.length ? rows.map((row) => row.node) : [empty("info", "还没有任何分支")]),
    );
  };

  const changeList = (repo: GitRepo): HTMLElement => {
    if (!repo.changed) return section("改动", [empty("check", "工作区干净")]);
    const hidden = repo.changed - repo.files.length;
    return section(`改动 ${repo.changed}`, [...repo.files.map(fileRow), ...(hidden > 0 ? [empty("more", `还有 ${hidden} 个文件`)] : [])]);
  };

  const tabs = (list: GitRepo[]): HTMLElement =>
    h(
      "div",
      { class: "git-tabs" },
      ...list.map((repo) =>
        h(
          "button",
          {
            type: "button",
            class: repo.path === selected ? "selected" : "",
            title: repo.path,
            onclick: () => {
              selected = repo.path;
              branches = undefined;
              failure = "";
              render();
            },
          },
          (conflicted(repo) || repo.error || repo.changed > 0) && h("span", { class: conflicted(repo) || repo.error ? "dot err" : "dot warn" }),
          h("span", { textContent: repo.name }),
          h("small", { textContent: repo.error ? "无法读取" : repo.branch || "游离 HEAD" }),
        ),
      ),
    );

  const commit = h("button", { type: "button", textContent: ACTION_TITLE.commit, onclick: () => run("commit") });
  const push = h("button", { type: "button", class: "primary", textContent: ACTION_TITLE.push, onclick: () => run("push") });

  /** 提交和推送由 Agent 处理整个项目（含多个仓库）。 */
  const syncActions = () => {
    const list = repos ?? [];
    const blocked = list.some(conflicted) ? "先处理冲突" : list.some((repo) => running.has(repo.path)) ? "等当前操作结束" : "";
    const clean = list.every((repo) => !repo.error && !repo.changed);
    const pushed = clean && list.every((repo) => repo.upstream && !repo.ahead);
    commit.hidden = push.hidden = !list.length;
    commit.disabled = !list.length || !!blocked || clean;
    commit.title = blocked || (clean ? "没有改动" : "");
    push.disabled = !list.length || !!blocked || pushed;
    push.title = blocked || (pushed ? "没有要提交或推送的内容" : "");
  };

  const body = (): (HTMLElement | false | undefined)[] => {
    if (!repos) return [failure ? h("div", { class: "git-error", textContent: failure }) : empty("clock", "正在读取…")];
    const repo = repos.find((item) => item.path === selected) ?? repos[0];
    if (!repo) {
      return [
        h(
          "div",
          { class: "git-init" },
          icon("branch"),
          h("strong", { textContent: "这个项目还不是 git 仓库" }),
          h("button", {
            type: "button",
            class: "primary",
            textContent: "初始化 Git",
            onclick: () => {
              close();
              openInitDialog(project);
            },
          }),
        ),
      ];
    }
    selected = repo.path;
    const session = gitWorking(project);
    return [
      session &&
        h(
          "div",
          { class: "git-working" },
          h("span", { textContent: "Agent 正在处理 Git 任务" }),
          h("button", {
            type: "button",
            textContent: "查看会话",
            onclick: () => {
              close();
              show("terminal", { terminalId: session.id, split: false });
            },
          }),
        ),
      repos.length > 1 && tabs(repos),
      ...(repo.error
        ? [h("div", { class: "git-error", textContent: repo.error })]
        : [headCard(repo), conflicted(repo) && conflictCard(repo), branches === undefined ? changeList(repo) : branchList(repo)]),
      !!failure && h("div", { class: "git-error", textContent: failure }),
      !!state.status &&
        h("div", { class: "panel-note", textContent: `${repos.length > 1 ? "提交和推送会处理项目里的所有仓库。" : ""}提交、推送和处理冲突${runnerText("commit")}` }),
    ];
  };

  function render(): void {
    content.replaceChildren(...body().filter((node): node is HTMLElement => !!node));
    syncActions();
  }

  const close: () => void = dialog(
    "Git",
    h(
      "div",
      { class: "panel-body" },
      h("div", { class: "panel-project", textContent: `${name} · ${project}`, title: project }),
      content,
    ),
    [h("button", { type: "button", textContent: "关闭", onclick: () => close() }), commit, push],
  );
  document.querySelector(".dialog")?.classList.add("panel-dialog");
  render();
  void reload();
}
