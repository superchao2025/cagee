// 设置页：本机编译环境清单、环境 agent 选择和重新扫描。
import { ScanSearch } from "lucide";
import type { Status } from "../core/daemon";
import { AGENTS, type Agent } from "../core/gateway/agents";
import type { EnvInfo } from "../core/toolchain/service";
import { askConfirm, h, toast } from "./dom";
import { loadModels, modelChoices, modelsStamp } from "./models";
import { agentPicker, apply, button, card, chip, emptyLine, fold, glyph, modelPicker, notice, row, section, shortPath, spinner } from "./settingsUi";
import { act, agentName, changed, post, putConfig } from "./store";

const RELOAD_MS = 5_000;
const RUNNING_RELOAD_MS = 1_000;

let info: EnvInfo | undefined;
let loadedAt = 0;
let loading = false;

export const envInfo = () => info;
export const envStamp = (agent: Agent): unknown[] => [info, modelsStamp(agent)];

/** 读取本机编译环境；轮询重绘时自动限频，扫描中刷新得更快。 */
export function loadEnvInfo(force = false): void {
  if (loading || (!force && Date.now() - loadedAt < (info?.running ? RUNNING_RELOAD_MS : RELOAD_MS))) return;
  loading = true;
  void window.cagemate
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

const label = (item: { name: string; version: string }) => [item.name, item.version].filter(Boolean).join(" ");

const scan = (agent: Agent) =>
  void askConfirm("重新扫描本机环境", [`会启动 ${agentName[agent]} 在虚拟机里扫描这台 Mac 的编译环境。`], "开始扫描").then((ok) => {
    if (!ok) return;
    void act(async () => {
      await post("/env/scan");
      loadEnvInfo(true);
    });
  });

function toolTile(item: EnvInfo["tools"][number]): HTMLElement {
  return h(
    "div",
    { class: item.available ? "set-tile" : "set-tile off", title: [item.path, item.usage].filter(Boolean).join("\n") },
    h(
      "div",
      { class: "set-title" },
      h("span", { class: `dot ${item.available ? "on" : "warn"}` }),
      h("span", { class: "set-title-text", textContent: item.name }),
      item.version && h("span", { class: "set-note", textContent: item.version }),
      item.default && chip("默认"),
      !item.available && chip("已失效", "warn"),
    ),
    h("div", { class: "set-desc clip", textContent: shortPath(item.path) }),
  );
}

const grid = (items: EnvInfo["tools"]): HTMLElement => h("div", { class: "set-tiles" }, ...items.map(toolTile));

export function envCard(status: Status): HTMLElement {
  const tools = info?.tools ?? [];
  const found = tools.filter((item) => item.status === "ready");
  const missing = tools.filter((item) => item.status === "missing").map((item) => item.name);
  const declined = tools.filter((item) => item.status === "declined").map(label);
  const currentAgent = status.config.envAgent;
  const currentModel = status.config.envModel ?? "";
  loadModels(currentAgent);
  const modelName = modelChoices(currentAgent, currentModel).find(([id]) => id === currentModel)?.[1] ?? currentModel;
  const runner = (): HTMLElement[] => {
    const agent = agentPicker(currentAgent, AGENTS, async (next) => {
      const ok = await apply(() => putConfig({ envAgent: next, envModel: "" }));
      if (ok) loadModels(next, true);
      return ok;
    });
    const model = modelPicker(currentAgent, currentModel, (value) => apply(() => putConfig({ envModel: value })));
    return [
      row({ title: "工具", desc: "在虚拟机里运行，负责查找和配置环境", controls: [agent.node], wide: true }),
      row({ title: "模型", desc: model.desc, controls: [model.node], wide: true }),
    ];
  };
  const scanned = info?.scannedAt ? `上次扫描 ${new Date(info.scannedAt).toLocaleString()}` : "还没有扫描过";
  const summary = [scanned, info?.freeGiB != null ? `磁盘可用 ${info.freeGiB} GiB` : ""].filter(Boolean).join(" · ");
  const SHOWN = 6;
  return section(
    "本机编译环境",
    { info: "环境 agent 在虚拟机里运行，用只读命令在 Mac 上查找开发环境，登记后所有会话默认使用。会话缺少环境时执行 mac env need，本机确实没有的，经你确认后安装。" },
    card(
      row({
        icon: glyph(ScanSearch),
        title: info?.running ? "正在扫描本机环境" : found.length ? `已找到 ${found.length} 项` : "扫描本机环境",
        desc: info?.running ? h("div", { class: "set-state" }, spinner(), info.message || "请稍候…") : summary,
        controls: [button(info?.running ? "扫描中" : info?.scannedAt ? "重新扫描" : "开始扫描", () => scan(currentAgent), { small: true, disabled: !!info?.running, primary: !info?.scannedAt && !info?.running })],
      }),
      info?.error && h("div", { class: "set-inset" }, notice("error", "扫描出错", [info.error])),
      found.length > 0 && grid(found.slice(0, SHOWN)),
      found.length > SHOWN && fold("env-more", `其余 ${found.length - SHOWN} 项`, () => [grid(found.slice(SHOWN))]),
      (missing.length > 0 || declined.length > 0) &&
        fold("env-missing", `未找到或未安装 ${missing.length + declined.length} 项`, () => [
          h(
            "div",
            { class: "set-tags set-pad" },
            ...missing.map((name) => chip(name)),
            ...declined.map((name) => h("span", { class: "chip warn", textContent: name, title: "已拒绝安装" })),
          ),
          declined.length > 0 && emptyLine("黄色的是你拒绝安装过的"),
        ]),
      fold("env-agent", `扫描用的工具：${agentName[currentAgent]} · ${modelName}`, runner, !info?.scannedAt && !!info?.error),
    ),
  );
}
