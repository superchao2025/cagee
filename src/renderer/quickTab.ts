// 设置页“快捷任务”：各类任务用哪个工具和模型、每个操作的提示词，以及部署环境。
import type { Status } from "../core/daemon";
import { AGENTS, type Agent } from "../core/gateway/agents";
import {
  ACTION_TITLE,
  defaultPrompt,
  LOW_MODEL,
  promptError,
  QUICK_TASKS,
  type QuickAction,
  type QuickTask,
  type QuickTaskSetting,
} from "../core/quickActions";
import { askConfirm, dropdown, h, heading, toast } from "./dom";
import { k8sEnvCard } from "./k8sEnvs";
import { loadModels, modelChoices, modelsError, modelsLoading, modelsOf, modelsStamp } from "./models";
import { act, agentName, changed, hasLogin, putConfig } from "./store";

/** 正在编辑提示词的操作。 */
let selected: QuickAction = "start";
/** 还没保存的修改；页面重绘时保留。 */
const drafts = new Map<QuickAction, string>();

/** 这些值变了才重绘设置页。安装进度不算，避免打断输入。 */
export const quickTabStamp = (status: Status): unknown[] => [
  status.config.quickTasks,
  status.config.quickPrompts,
  status.config.k8sEnvs,
  status.config.hostBridge.hostBuild,
  QUICK_TASKS.map(([task]) => modelsStamp(status.config.quickTasks[task].agent)),
  status.accounts.map((item) => [item.agent, item.loggedIn]),
  AGENTS.map((agent) => status.vm.install?.[agent]?.state),
  selected,
];

function pickModel(agent: Agent, preferred: string): string {
  const ids = new Set(modelsOf(agent).map((item) => item.id));
  if (preferred && ids.has(preferred)) return preferred;
  if (ids.has(LOW_MODEL[agent])) return LOW_MODEL[agent];
  return modelsOf(agent)[0]?.id ?? preferred;
}

/** 有已登录账号、且没有安装失败的工具才能选。 */
const usableAgents = (status: Status): Agent[] => AGENTS.filter((agent) => hasLogin(agent) && status.vm.install?.[agent]?.state !== "failed");

function taskRow(status: Status, task: QuickTask, label: string): HTMLElement {
  const current = status.config.quickTasks[task];
  loadModels(current.agent);
  // 守护进程按任务合并，只带要改的那一项。
  const save = (next: QuickTaskSetting) => void act(() => putConfig({ quickTasks: { [task]: next } }));
  const agent = dropdown(
    current.agent,
    usableAgents(status).map((item) => [item, agentName[item]]),
    () => {
      const next = agent.value as Agent;
      loadModels(next, true);
      save({ agent: next, model: pickModel(next, LOW_MODEL[next]) });
    },
  );
  const model = dropdown(
    current.model,
    modelChoices(current.agent, current.model),
    () => save({ agent: current.agent, model: model.value }),
    true,
  );
  const hint = modelsLoading(current.agent) ? "正在读取模型" : modelsError(current.agent);
  return h(
    "div",
    { class: "field quick-task" },
    h("span", { class: "field-label" }, h("span", { textContent: label }), hint ? h("span", { class: "muted", textContent: hint }) : false),
    h("span", {}, agent, model),
  );
}

function toolCard(status: Status): HTMLElement {
  const usable = usableAgents(status);
  return h(
    "div",
    { class: "card settings-form" },
    heading(
      "快捷任务",
      "项目行上的 Git 菜单（提交、推送、处理冲突）和“启动与部署”菜单按这里的工具和模型执行。只能选已登录账号的工具；原来选的工具不可用时，设置会自动改成可用的工具。模型列表由对应工具的 CLI 读取。换工具时会改用该工具的低档模型；列表里没有时改用 CLI 返回的第一项。已经开着的会话沿用原来的模型。",
    ),
    ...(usable.length
      ? QUICK_TASKS.map(([task, label]) => taskRow(status, task, label))
      : [h("p", { class: "muted", textContent: "还没有已登录的工具账号，请先添加并登录。" })]),
  );
}

function promptCard(status: Status): HTMLElement {
  const action = selected;
  const fallback = defaultPrompt(action, status.config.hostBridge.hostBuild);
  const saved = status.config.quickPrompts[action];
  const text = h("textarea", { class: "context-input prompt-input", rows: 16, value: drafts.get(action) ?? saved ?? fallback });
  text.addEventListener("input", () => drafts.set(action, text.value));

  const picker = dropdown(
    action,
    (Object.keys(ACTION_TITLE) as QuickAction[]).map((item) => [
      item,
      status.config.quickPrompts[item] ? `${ACTION_TITLE[item]}（已修改）` : ACTION_TITLE[item],
    ]),
    () => {
      selected = picker.value as QuickAction;
      changed();
    },
  );

  const store = (value: string) =>
    act(async () => {
      await putConfig({ quickPrompts: { [action]: value } });
      drafts.delete(action);
    });
  const save = () => {
    const value = text.value.trim();
    const error = promptError(value);
    if (error) {
      toast(error);
      return;
    }
    // 和默认值一样就不存，以后跟着默认值更新。
    void store(value === fallback.trim() ? "" : value);
  };
  const reset = async () => {
    if (saved && !(await askConfirm("恢复默认提示词", [`“${ACTION_TITLE[action]}”改过的提示词会被删除。`], "恢复默认"))) return;
    drafts.delete(action);
    text.value = fallback;
    if (saved) await store("");
  };

  return h(
    "div",
    { class: "card settings-form" },
    heading(
      "提示词",
      "每个快捷操作发给 Agent 的内容。没改过的用内置默认值（随“在 Mac 上编译和安装”开关变化）；部署到服务端时，环境名、kubeconfig、namespace 和 profile 会自动接在后面。保存后从下一次执行起生效。",
    ),
    h("div", { class: "field" }, h("span", { textContent: "操作" }), picker),
    text,
    h(
      "div",
      { class: "toolbar-row" },
      h("button", { type: "button", class: "primary", textContent: "保存", onclick: save }),
      h("button", { type: "button", textContent: "恢复默认", onclick: () => void reset() }),
    ),
  );
}

export function quickTab(status: Status): HTMLElement {
  return h("div", {}, toolCard(status), k8sEnvCard(status), promptCard(status));
}
