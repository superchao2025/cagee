// 新建项目对话框：在本机选一个目录，在里面新建文件夹、克隆 Git 仓库，或直接使用它。
import { FolderGit2, FolderOpen, FolderPlus } from "lucide";
import { parseGitUrl } from "../core/gitUrl";
import type { NewProjectInput, NewProjectMode, NewProjectPlan } from "../core/newProject";
import { PROJECT_ALIAS_MAX, projectBasename } from "../core/projectGroups";
import { dialog, dropdown, h, toast } from "./dom";
import { lucide } from "./lucideIcon";
import { button, errorText, formField, notice, segmented, shortPath } from "./settingsUi";
import { projectGroupChoices, refresh, show, state } from "./store";
import { persistWorkspace, workspace } from "./workspaceState";

const RECENT_KEY = "newProjectParent";

const watchers = new Map<string, (text: string) => void>();
let watching = false;

function watch(job: string, listener: (text: string) => void): void {
  if (!watching) window.cagemate.projects.onProgress((id, text) => watchers.get(id)?.(text));
  watching = true;
  watchers.set(job, listener);
}

function source(url: string): { name: string; error: string } {
  try {
    return { name: parseGitUrl(url).name, error: "" };
  } catch (err) {
    return { name: "", error: errorText(err) };
  }
}

export interface NewProjectOptions {
  groupId?: string;
  mode?: NewProjectMode;
  /** 创建后留在当前页面；默认打开新项目的工作区。 */
  stay?: boolean;
  onCreated?: (groupId: string) => void;
}

export function openNewProject({ groupId = "", mode = "create", stay = false, onCreated }: NewProjectOptions = {}): void {
  if (!state.status) {
    toast("守护进程未连接");
    return;
  }
  let parent = "";
  let plan: NewProjectPlan | undefined;
  let restarts = !!state.status.vm.running && !state.status.vm.liveShares;
  let busy = false;
  let asked = 0;
  let timer = 0;
  // 两种方式各记各的输入，来回切换不丢。
  const drafts: Record<NewProjectMode, { name: string; dir: string }> = { create: { name: "", dir: "" }, clone: { name: "", dir: "" }, existing: { name: "", dir: "" } };
  let current = mode;
  let job = "";
  let cancelled = false;
  /** 用户自己改过名称后，不再跟着仓库地址变。 */
  let named = false;

  const name = h("input", { maxLength: PROJECT_ALIAS_MAX, spellcheck: false });
  const dir = h("input", { spellcheck: false });
  const url = h("input", { spellcheck: false, placeholder: "https://github.com/owner/repo.git 或 git@github.com:owner/repo.git" });
  const urlField = formField("仓库地址", url, "使用这台 Mac 上的 Git 和已配置的凭据下载");
  const progress = h("div", { class: "set-desc", role: "status", hidden: true });
  const nameField = formField("项目名称", name);
  const preview = h("span", { class: "set-desc" });
  const error = h("div", { class: "error set-form-error", role: "alert" });
  const restart = notice("warn", "创建后虚拟机会自动重启，正在运行的会话会中断");
  restart.hidden = true;

  const choices = projectGroupChoices();
  const group = dropdown(
    choices.some((item) => item.id === groupId) ? groupId : "",
    choices.map((item) => [item.id ?? "", item.label]),
    undefined,
    choices.length > 8,
  );

  const input = (): NewProjectInput => ({
    mode: current,
    dir: dir.value.trim(),
    name: name.value.trim(),
    groupId: group.value,
    ...(current === "clone" ? { url: url.value.trim() } : {}),
  });
  const filled = () => !!dir.value.trim() && (current === "existing" || !!name.value.trim()) && (current !== "clone" || !!url.value.trim());

  const paint = () => {
    const creating = current !== "existing";
    const cloning = current === "clone";
    const typed = name.value.trim();
    const base = dir.value.trim().replace(/\/+$/, "");
    confirm.disabled = busy || !filled();
    confirm.textContent = cloning ? (busy ? "正在克隆…" : "克隆") : busy ? "正在创建…" : "创建";
    cancel.textContent = job ? (cancelled ? "正在取消…" : "取消克隆") : "取消";
    cancel.disabled = cancelled;
    progress.hidden = !job;
    name.placeholder = cloning ? "默认使用仓库名，同时作为文件夹名称" : creating ? "同时作为文件夹名称" : (base && projectBasename(base)) || "留空则使用目录名";
    preview.className = "set-desc";
    if (creating) {
      const target = (typed && plan?.path) || (base && `${base}/${typed || "项目名称"}`);
      preview.textContent = target ? `${cloning ? "将克隆到" : "将新建"} ${shortPath(target)}` : "";
    } else {
      preview.textContent = "这个目录会共享给虚拟机，里面的文件保持不变";
    }
    // 还没选目录时不报错；克隆时地址没填之前也不催。
    const problem = cloning && url.value.trim() ? source(url.value).error || (base ? plan?.error : "") : base && (!cloning || typed) ? plan?.error : "";
    if (problem) {
      preview.className = "set-desc error";
      preview.textContent = problem;
    }
    preview.hidden = !preview.textContent;
    restart.hidden = !restarts;
  };

  const check = async () => {
    clearTimeout(timer);
    const order = ++asked;
    try {
      const next = await window.cagemate.projects.plan(input());
      if (order !== asked) return;
      plan = next;
      restarts = next.restart;
      paint();
    } catch (err) {
      if (order === asked) error.textContent = errorText(err);
    }
  };

  const edited = () => {
    asked++;
    plan = undefined;
    error.textContent = "";
    paint();
    clearTimeout(timer);
    timer = window.setTimeout(() => void check(), 150);
  };
  name.oninput = () => {
    if (current === "clone") named = !!name.value.trim();
    edited();
  };
  dir.oninput = edited;
  url.oninput = () => {
    if (!named) name.value = source(url.value).name;
    edited();
  };

  const pick = async () => {
    const creating = current !== "existing";
    const from = current;
    try {
      const chosen = await window.cagemate.pickDirectory(dir.value.trim() || parent, creating ? "选择新项目的存放位置" : "选择要作为项目的目录");
      if (!chosen) return;
      if (from !== current) {
        drafts[from].dir = chosen;
        return;
      }
      dir.value = chosen;
      edited();
      void check();
      if (current === "clone" && !url.value.trim()) url.focus();
      else if (!name.value.trim()) name.focus();
    } catch (err) {
      error.textContent = errorText(err);
    }
  };
  const dirField = formField("存放位置", h("div", { class: "set-inline" }, dir, button("选择目录", () => void pick(), { icon: FolderOpen })));
  dirField.append(preview);

  const fields = h("div", { class: "set-form" });
  const layout = () => {
    const creating = current !== "existing";
    name.value = drafts[current].name;
    dir.value = drafts[current].dir;
    dir.placeholder = creating ? "选择这台 Mac 上的目录" : "选择这台 Mac 上已有的目录";
    nameField.firstElementChild!.textContent = creating ? "项目名称" : "显示名称（可选）";
    dirField.firstElementChild!.textContent = creating ? "存放位置（本机）" : "项目目录（本机）";
    fields.replaceChildren(...(current === "clone" ? [urlField, dirField, nameField] : creating ? [nameField, dirField] : [dirField, nameField]));
  };

  const modes = segmented<NewProjectMode>(
    mode,
    [
      { value: "create", label: "新建文件夹", icon: lucide(FolderPlus) },
      { value: "clone", label: "克隆仓库", icon: lucide(FolderGit2) },
      { value: "existing", label: "已有目录", icon: lucide(FolderOpen) },
    ],
    (next) => {
      drafts[current] = { name: name.value, dir: dir.value };
      // 新建和克隆共用存放位置。
      if (current !== "existing" && next !== "existing" && dir.value.trim()) drafts[next].dir = dir.value;
      current = next;
      layout();
      edited();
      if (current === "create") name.focus();
      else if (current === "clone") url.focus();
      else if (!dir.value) void pick();
    },
  );
  modes.node.classList.add("fill");

  const submit = async () => {
    if (confirm.disabled) return;
    const request = input();
    const cloning = request.mode === "clone";
    busy = true;
    error.textContent = "";
    form.inert = true;
    if (cloning) {
      job = crypto.randomUUID();
      progress.textContent = "正在连接仓库…";
      watch(job, (text) => (progress.textContent = text));
    }
    paint();
    let created: string;
    try {
      created = await window.cagemate.projects.create(request, job || undefined);
    } catch (err) {
      busy = false;
      form.inert = false;
      const quiet = cancelled;
      cancelled = false;
      watchers.delete(job);
      job = "";
      paint();
      if (quiet) return;
      if (form.isConnected) error.textContent = errorText(err);
      else toast(cloning ? `克隆 ${request.name} 失败：${errorText(err)}` : errorText(err));
      return;
    }
    watchers.delete(job);
    if (request.mode !== "existing") localStorage.setItem(RECENT_KEY, created.slice(0, created.lastIndexOf("/")) || "/");
    const away = cloning && !form.isConnected;
    close();
    onCreated?.(request.groupId ?? "");
    await refresh();
    if (stay || away) {
      toast(`已${cloning ? "克隆" : "创建"}项目 ${request.name || projectBasename(created)}`);
      return;
    }
    workspace.project = created;
    persistWorkspace();
    show("workspace");
  };
  const confirm = h("button", { type: "button", class: "primary", textContent: "创建", onclick: () => void submit() });
  const cancel = h("button", {
    type: "button",
    textContent: "取消",
    onclick: () => {
      if (!job) return close();
      cancelled = true;
      paint();
      void window.cagemate.projects.cancel(job);
    },
  });

  const form = h(
    "div",
    {
      class: "set-form",
      onkeydown: (event: KeyboardEvent) => {
        if (event.key === "Enter" && !event.isComposing && event.target instanceof HTMLInputElement) void submit();
      },
    },
    modes.node,
    fields,
    choices.length > 1 && formField("分组", group),
    restart,
    progress,
    error,
  );
  // 克隆可能很久，误点外面或按 Esc 时留在后台继续。
  const close = dialog("新建项目", form, [cancel, confirm], () => {
    if (job && busy && !cancelled) toast(`${name.value.trim()} 在后台继续克隆，完成后会加入项目列表`);
  });
  layout();
  paint();
  if (current === "create") name.focus();
  else if (current === "clone") url.focus();
  else void pick();

  void window.cagemate.projects.parent(groupId, localStorage.getItem(RECENT_KEY) ?? "").then(
    (suggested) => {
      parent = suggested;
      drafts.create.dir ||= suggested;
      drafts.clone.dir ||= suggested;
      if (current !== "existing" && !dir.value) {
        dir.value = suggested;
        edited();
      }
    },
    () => undefined,
  );
}
