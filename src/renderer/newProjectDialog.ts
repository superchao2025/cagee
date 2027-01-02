// 新建项目对话框：在本机选一个目录，在里面新建文件夹或直接使用它。
import { FolderOpen, FolderPlus } from "lucide";
import type { NewProjectInput, NewProjectMode, NewProjectPlan } from "../core/newProject";
import { PROJECT_ALIAS_MAX, projectBasename } from "../core/projectGroups";
import { dialog, dropdown, h, toast } from "./dom";
import { lucide } from "./lucideIcon";
import { button, errorText, formField, notice, segmented, shortPath } from "./settingsUi";
import { projectGroupChoices, refresh, show, state } from "./store";
import { persistWorkspace, workspace } from "./workspaceState";

const RECENT_KEY = "newProjectParent";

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
  const drafts: Record<NewProjectMode, { name: string; dir: string }> = { create: { name: "", dir: "" }, existing: { name: "", dir: "" } };
  let current = mode;

  const name = h("input", { maxLength: PROJECT_ALIAS_MAX, spellcheck: false });
  const dir = h("input", { spellcheck: false });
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

  const input = (): NewProjectInput => ({ mode: current, dir: dir.value.trim(), name: name.value.trim(), groupId: group.value });
  const filled = () => !!dir.value.trim() && (current === "existing" || !!name.value.trim());

  const paint = () => {
    const creating = current === "create";
    const typed = name.value.trim();
    const base = dir.value.trim().replace(/\/+$/, "");
    confirm.disabled = busy || !filled();
    confirm.textContent = busy ? "正在创建…" : "创建";
    name.placeholder = creating ? "同时作为文件夹名称" : (base && projectBasename(base)) || "留空则使用目录名";
    preview.className = "set-desc";
    if (creating) {
      const target = plan?.path || (base && `${base}/${typed || "项目名称"}`);
      preview.textContent = target ? `将新建 ${shortPath(target)}` : "";
    } else {
      preview.textContent = "这个目录会共享给虚拟机，里面的文件保持不变";
    }
    // 还没选目录时不报错。
    if (plan?.error && base) {
      preview.className = "set-desc error";
      preview.textContent = plan.error;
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
  name.oninput = edited;
  dir.oninput = edited;

  const pick = async () => {
    const creating = current === "create";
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
      if (!name.value.trim()) name.focus();
    } catch (err) {
      error.textContent = errorText(err);
    }
  };
  const dirField = formField("存放位置", h("div", { class: "set-inline" }, dir, button("选择目录", () => void pick(), { icon: FolderOpen })));
  dirField.append(preview);

  const fields = h("div", { class: "set-form" });
  const layout = () => {
    const creating = current === "create";
    name.value = drafts[current].name;
    dir.value = drafts[current].dir;
    dir.placeholder = creating ? "选择这台 Mac 上的目录" : "选择这台 Mac 上已有的目录";
    nameField.firstElementChild!.textContent = creating ? "项目名称" : "显示名称（可选）";
    dirField.firstElementChild!.textContent = creating ? "存放位置（本机）" : "项目目录（本机）";
    fields.replaceChildren(...(creating ? [nameField, dirField] : [dirField, nameField]));
  };

  const modes = segmented<NewProjectMode>(
    mode,
    [
      { value: "create", label: "新建文件夹", icon: lucide(FolderPlus) },
      { value: "existing", label: "已有目录", icon: lucide(FolderOpen) },
    ],
    (next) => {
      drafts[current] = { name: name.value, dir: dir.value };
      current = next;
      layout();
      edited();
      if (current === "create") name.focus();
      else if (!dir.value) void pick();
    },
  );
  modes.node.classList.add("fill");

  const submit = async () => {
    if (confirm.disabled) return;
    const request = input();
    busy = true;
    error.textContent = "";
    form.inert = true;
    paint();
    let created: string;
    try {
      created = await window.cagemate.projects.create(request);
    } catch (err) {
      busy = false;
      form.inert = false;
      paint();
      if (form.isConnected) error.textContent = errorText(err);
      else toast(errorText(err));
      return;
    }
    if (request.mode === "create") localStorage.setItem(RECENT_KEY, created.slice(0, created.lastIndexOf("/")) || "/");
    close();
    onCreated?.(request.groupId ?? "");
    await refresh();
    if (stay) {
      toast(`已创建项目 ${request.name || projectBasename(created)}`);
      return;
    }
    workspace.project = created;
    persistWorkspace();
    show("workspace");
  };
  const confirm = h("button", { type: "button", class: "primary", textContent: "创建", onclick: () => void submit() });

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
    error,
  );
  const close = dialog("新建项目", form, [h("button", { type: "button", textContent: "取消", onclick: () => close() }), confirm]);
  layout();
  paint();
  if (current === "create") name.focus();
  else void pick();

  void window.cagemate.projects.parent(groupId, localStorage.getItem(RECENT_KEY) ?? "").then(
    (suggested) => {
      parent = suggested;
      if (current !== "create") {
        drafts.create.dir ||= suggested;
      } else if (!dir.value) {
        dir.value = suggested;
        edited();
      }
    },
    () => undefined,
  );
}
