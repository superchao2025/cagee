// 设置页“快捷任务”：共用的工具和模型，以及每个操作的提示词。
import { Bot, BrainCircuit, GitCommitHorizontal, GitMerge, Laptop, MonitorSmartphone, Play, RotateCcw, Server, Smartphone, TabletSmartphone, Upload, type IconNode } from "lucide";
import type { Status } from "../core/daemon";
import { AGENTS, type Agent } from "../core/gateway/agents";
import { ACTION_TITLE, defaultPrompt, isDeployAction, LOW_MODEL, PROMPT_MAX, promptError, type QuickAction } from "../core/quickActions";
import { askConfirm, h, keyed } from "./dom";
import { lucide } from "./lucideIcon";
import { loadModels, modelsOf, modelsStamp } from "./models";
import { agentPicker, apply, button, card, chip, editor, frame, glyph, modelPicker, notice, page, row, section, slot } from "./settingsUi";
import { hasLogin, putConfig, showSettings, state } from "./store";

/** 正在编辑提示词的操作。 */
let selected: QuickAction = "start";
/** 还没保存的修改；页面重绘时保留。 */
const drafts = new Map<QuickAction, string>();

const GROUPS: [string, [QuickAction, string, IconNode][]][] = [
  ["Git", [["commit", "提交代码", GitCommitHorizontal], ["push", "提交并推送", Upload], ["resolve", "处理冲突", GitMerge]]],
  ["运行", [["start", "启动服务", Play], ["deploy-env", "部署到服务端", Server], ["deploy-mac", "部署到 Mac", Laptop]]],
  ["移动设备", [["deploy-android", "Android 真机", Smartphone], ["deploy-android-emulator", "Android 模拟器", MonitorSmartphone], ["deploy-ios", "iOS 真机", TabletSmartphone], ["deploy-ios-simulator", "iOS 模拟器", MonitorSmartphone]]],
];

function pickModel(agent: Agent, preferred: string): string {
  const ids = new Set(modelsOf(agent).map((item) => item.id));
  if (preferred && ids.has(preferred)) return preferred;
  if (ids.has(LOW_MODEL[agent])) return LOW_MODEL[agent];
  return modelsOf(agent)[0]?.id ?? preferred;
}

/** 有已登录账号、且没有安装失败的工具才能选。 */
const usableAgents = (status: Status): Agent[] => AGENTS.filter((agent) => hasLogin(agent) && status.vm.install?.[agent]?.state !== "failed");

function toolCard(status: Status): HTMLElement {
  const usable = usableAgents(status);
  const current = status.config.quickTasks;
  const info =
    "项目行上的 Git 面板（提交、推送、处理冲突）和“启动与部署”菜单按这里的工具和模型在 Cagemate 对话里执行，用 Agent 安装 MCP 服务时也用它。只能选已登录账号的工具；原来选的工具不可用时，设置会自动改成可用的工具。模型列表由对应工具的 CLI 读取。换工具时会改用该工具的低档模型；列表里没有时改用 CLI 返回的第一项。每次发起任务都按这里的设置执行。";
  if (!usable.length) {
    return section(
      "执行方式",
      { info },
      card(row({ icon: glyph(Bot), title: "还没有可用的账号", desc: "登录一个工具账号后才能执行快捷任务", controls: [button("去添加账号", () => showSettings("accounts"), { small: true, primary: true })] })),
    );
  }
  const agent = agentPicker(current.agent, usable, (next) => {
    loadModels(next, true);
    return apply(() => putConfig({ quickTasks: { agent: next, model: pickModel(next, LOW_MODEL[next]) } }));
  });
  const model = modelPicker(current.agent, current.model, (value) => apply(() => putConfig({ quickTasks: { agent: current.agent, model: value } })));
  return section(
    "执行方式",
    { info },
    card(
      row({ icon: glyph(Bot), title: "工具", desc: "执行 Git 操作、启动、部署和 MCP 安装", controls: [agent.node], wide: true }),
      row({ icon: glyph(BrainCircuit), title: "模型", desc: model.desc || "每次发起任务时生效", controls: [model.node], wide: true }),
    ),
  );
}

function promptCard(): HTMLElement {
  const nav = h("nav", { class: "set-prompt-nav" });
  const pane = h("div", { class: "set-prompt-pane" });
  const config = () => state.status!.config;

  const paintNav = () =>
    nav.replaceChildren(
      ...GROUPS.map(([group, items]) =>
        h(
          "div",
          { class: "set-prompt-group" },
          h("div", { class: "set-prompt-label", textContent: group }),
          ...items.map(([action, label, icon]) => {
            const draft = drafts.has(action);
            const custom = !!config().quickPrompts[action];
            return h(
              "button",
              {
                type: "button",
                class: action === selected ? "active" : "",
                title: ACTION_TITLE[action],
                onclick: () => {
                  selected = action;
                  paint();
                },
              },
              lucide(icon),
              h("span", { textContent: label }),
              (draft || custom) && h("i", { class: draft ? "dot warn" : "dot on", title: draft ? "未保存" : "已修改" }),
            );
          }),
        ),
      ),
    );

  const paint = () => {
    const action = selected;
    const fallback = defaultPrompt(action, config().hostBridge.hostBuild);
    const saved = config().quickPrompts[action];
    const reset = button(
      "恢复默认",
      () =>
        void (async () => {
          if (saved && !(await askConfirm("恢复默认提示词", [`“${ACTION_TITLE[action]}”改过的提示词会被删除。`], "恢复默认"))) return;
          drafts.delete(action);
          if (saved) await apply(() => putConfig({ quickPrompts: { [action]: "" } }));
          else paint();
        })(),
      { small: true, icon: RotateCcw },
    );
    const box = editor({
      saved: saved ?? fallback,
      draft: drafts.get(action),
      max: PROMPT_MAX,
      rows: 16,
      mono: true,
      normalize: (value) => value.trim(),
      validate: (value) => (value.trim() ? promptError(value.trim()) : "提示词不能为空"),
      ondraft: (value) => {
        const before = drafts.has(action);
        if (value === undefined) drafts.delete(action);
        else drafts.set(action, value);
        reset.hidden = !saved && value === undefined;
        if (before !== drafts.has(action)) paintNav();
      },
      // 和默认值一样就不存，以后跟着默认值更新。
      save: async (value) => void (await putConfig({ quickPrompts: { [action]: value === fallback.trim() ? "" : value } })),
      extra: [reset],
    });
    const blocked = (isDeployAction(action) || action === "push") && !config().hostBridge.hostBuild;
    pane.replaceChildren(
      h("div", { class: "set-prompt-head" }, h("strong", { textContent: ACTION_TITLE[action] }), chip(saved ? "已修改" : "默认", saved ? "on" : "")),
      ...(blocked
        ? [h("div", { class: "set-inset top" }, notice("info", "", ["执行前需要开启“在 Mac 上编译和安装”"], button("去开启", () => showSettings("build", "host"), { small: true })))]
        : []),
      box,
    );
    paintNav();
  };
  paint();
  return section(
    "提示词",
    {
      note: "保存后从下一次执行起生效",
      info: "每个快捷操作发给 Agent 的内容。没改过的用内置默认值（随“在 Mac 上编译和安装”开关变化）；部署到服务端时，环境名、kubeconfig、namespace 和 profile 会自动接在后面。",
      actions: [button("部署环境", () => showSettings("build", "envs"), { small: true, icon: Server })],
    },
    h("div", { class: "set-card set-prompts" }, nav, pane),
  );
}

export function renderQuickTab(body: HTMLElement, status: Status): void {
  const { config } = status;
  loadModels(config.quickTasks.agent);
  const at = frame(body, "quick", () => page("快捷任务", "一键提交、启动和部署项目时由谁执行、怎么执行", [], slot("tool"), slot("prompt")));
  keyed(at("tool"), [config.quickTasks, modelsStamp(config.quickTasks.agent), usableAgents(status)], () => [toolCard(status)]);
  keyed(at("prompt"), [config.quickPrompts, config.hostBridge.hostBuild], () => [promptCard()]);
}
