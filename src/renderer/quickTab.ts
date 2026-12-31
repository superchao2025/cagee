// 设置页：项目行快捷按钮用哪个工具和模型。
import type { Status } from "../core/daemon";
import { AGENTS, type Agent } from "../core/gateway/agents";
import { LOW_MODEL, QUICK_TASKS, type QuickTask, type QuickTaskSetting } from "../core/quickActions";
import { dropdown, h, heading } from "./dom";
import { loadModels, modelChoices, modelsError, modelsLoading, modelsOf, modelsStamp } from "./models";
import { act, agentName, putConfig } from "./store";

export const quickModelsStamp = (status: Status): string =>
  QUICK_TASKS.map(([task]) => modelsStamp(status.config.quickTasks[task].agent)).join("|");

function pickModel(agent: Agent, preferred: string): string {
  const ids = new Set(modelsOf(agent).map((item) => item.id));
  if (preferred && ids.has(preferred)) return preferred;
  if (ids.has(LOW_MODEL[agent])) return LOW_MODEL[agent];
  return modelsOf(agent)[0]?.id ?? preferred;
}

function taskRow(status: Status, task: QuickTask, label: string): HTMLElement {
  const current = status.config.quickTasks[task];
  loadModels(current.agent);
  // 守护进程按任务合并，只带要改的那一项。
  const save = (next: QuickTaskSetting) => void act(() => putConfig({ quickTasks: { [task]: next } }));
  const agent = dropdown(
    current.agent,
    AGENTS.map((item) => [item, agentName[item]]),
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

export function quickTab(status: Status): HTMLElement {
  return h(
    "div",
    { class: "card settings-form" },
    heading(
      "快捷任务",
      "项目行上的提交代码、启动所有服务和部署按钮用这里的工具和模型。选的工具在这台机器上没安装或没登录时，会自动改用另一个已登录的工具（低档模型）。模型列表由对应工具的 CLI 读取。换工具时会改用该工具的低档模型；列表里没有时改用 CLI 返回的第一项。已经开着的会话沿用原来的模型。",
    ),
    ...QUICK_TASKS.map(([task, label]) => taskRow(status, task, label)),
  );
}
