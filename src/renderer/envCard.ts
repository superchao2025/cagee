// 设置页：本机编译环境清单、环境 agent 选择和重新扫描。
import type { Status } from "../core/daemon";
import { AGENTS, type Agent } from "../core/gateway/agents";
import type { EnvInfo } from "../core/toolchain/service";
import { askConfirm, dropdown, h, heading, toast } from "./dom";
import { loadModels, modelChoices, modelsError, modelsLoading, modelsStamp } from "./models";
import { act, agentName, changed, post, putConfig } from "./store";

const RELOAD_MS = 5_000;
const RUNNING_RELOAD_MS = 1_000;

let info: EnvInfo | undefined;
let loadedAt = 0;
let loading = false;

export const envInfo = () => info;
export const envModelsStamp = (agent: Agent) => modelsStamp(agent);

/** 读取本机编译环境；轮询重绘时自动限频，扫描中刷新得更快。 */
export function loadEnvInfo(force = false): void {
  if (loading || (!force && Date.now() - loadedAt < (info?.running ? RUNNING_RELOAD_MS : RELOAD_MS))) return;
  loading = true;
  void window.cage
    .api<EnvInfo>("GET", "/env")
    .then((value) => (info = value))
    .catch((err: Error) => {
      if (force) toast(err.message);
    })
    .finally(() => {
      loading = false;
      loadedAt = Date.now();
      changed();
    });
}

const muted = (textContent: string) => h("p", { class: "muted", textContent });

const label = (item: { name: string; version: string }) => [item.name, item.version].filter(Boolean).join(" ");

const scan = (agent: Agent) =>
  void askConfirm("重新扫描本机环境", [`会启动 ${agentName[agent]} 在虚拟机里扫描这台 Mac 的编译环境。`], "开始扫描").then((ok) => {
    if (!ok) return;
    void act(async () => {
      await post("/env/scan");
      loadEnvInfo(true);
    });
  });

function toolRow(item: EnvInfo["tools"][number]): HTMLElement {
  const name = item.default ? `${label(item)}（默认）` : label(item);
  return h(
    "div",
    { class: "device-row env" },
    h("span", { textContent: name, title: item.usage }),
    h("span", { textContent: item.path, title: item.path }),
    h(
      "span",
      { class: "device-row-status" },
      h("span", { class: item.available ? "chip on" : "chip warn", textContent: item.available ? "可用" : "已失效" }),
    ),
  );
}

export function envCard(status: Status): HTMLElement {
  const tools = info?.tools ?? [];
  const found = tools.filter((item) => item.status === "ready");
  const missing = tools.filter((item) => item.status === "missing").map((item) => item.name);
  const declined = tools.filter((item) => item.status === "declined").map(label);
  const currentAgent = status.config.envAgent;
  const currentModel = status.config.envModel ?? "";
  loadModels(currentAgent);
  const agent = dropdown(
    currentAgent,
    AGENTS.map((item) => [item, agentName[item]]),
    () =>
      void act(async () => {
        await putConfig({ envAgent: agent.value, envModel: "" });
        loadModels(agent.value as Agent, true);
      }),
  );
  const model = dropdown(
    currentModel,
    modelChoices(currentAgent, currentModel),
    () => void act(() => putConfig({ envModel: model.value })),
    true,
  );
  const modelHint = modelsLoading(currentAgent)
    ? "正在从 CLI 读取模型列表"
    : modelsError(currentAgent)
      ? modelsError(currentAgent)
      : "";
  return h(
    "div",
    { class: "settings-form settings-section" },
    heading(
      "本机编译环境",
      "环境 agent 在虚拟机里运行，用只读命令在 Mac 上查找开发环境，登记后所有会话默认使用。会话缺少环境时执行 mac env need，本机确实没有的，经你确认后安装。",
    ),
    h(
      "div",
      { class: "field env-agent" },
      h("span", { class: "field-label" }, h("span", { textContent: "环境 agent" })),
      h("span", {}, agent, model),
    ),
    modelHint ? muted(modelHint) : false,
    h(
      "div",
      { class: "workspace" },
      h("span", {
        textContent: info?.scannedAt ? `最近一次扫描：${new Date(info.scannedAt).toLocaleString()}` : "还没有完整扫描过本机环境",
      }),
      h("button", { type: "button", textContent: info?.running ? "扫描中" : "重新扫描", disabled: !!info?.running, onclick: () => scan(currentAgent) }),
    ),
    info?.running && info.message ? muted(info.message) : false,
    info?.error ? h("div", { class: "error", textContent: info.error }) : false,
    ...found.map(toolRow),
    missing.length > 0 && muted(`没有找到：${missing.join("、")}`),
    declined.length > 0 && muted(`已拒绝安装：${declined.join("、")}`),
    ...(info?.dirs ?? []).map((item) => muted(`${item.label}：${item.path}`)),
    info?.freeGiB != null && muted(`磁盘可用空间：${info.freeGiB} GiB`),
  );
}
