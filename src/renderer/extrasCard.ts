// 设置页：虚拟机里附加组件的安装状态。完整列表在“虚拟机”，相关页面只提示还没装好的。
import { Package } from "lucide";
import type { ComponentInstall, Status } from "../core/daemon";
import type { Extra } from "../core/vm/bridgeGuest";
import { h, keyed } from "./dom";
import { card, chip, glyph, progress, row, section } from "./settingsUi";

const extraInfo: Record<Extra, [string, string]> = {
  adb: ["adb 客户端", "连接本机的 Android 设备"],
  docker: ["Docker 客户端", "在虚拟机里执行 docker 命令"],
  dockerd: ["虚拟机内 Docker", "在虚拟机里运行容器"],
  mcp: ["MCP 运行环境", "运行本地命令型 MCP 服务"],
  kubectl: ["k8s 客户端", "测试和部署到 k8s 环境"],
};

const installState: Record<ComponentInstall["state"], [string, string]> = {
  installed: ["已安装", "on"],
  installing: ["安装中", ""],
  pending: ["等待安装", ""],
  failed: ["安装失败", "bad"],
  skipped: ["暂不安装", ""],
};

type Item = [Extra, ComponentInstall];

const itemsOf = (status: Status): Item[] => Object.entries(status.vm.extras ?? {}) as Item[];

function installRow([name, install]: Item): HTMLElement {
  const [label, tone] = installState[install.state];
  const [title, usage] = extraInfo[name] ?? [name, ""];
  const installing = install.state === "installing";
  return row({
    icon: glyph(Package),
    title,
    desc: installing
      ? h("div", { class: "set-install" }, h("div", { class: "set-desc", textContent: install.message }), progress(install.progress))
      : install.state === "installed"
        ? usage
        : install.message || usage,
    controls: [chip(installing && install.progress != null ? `${Math.round(install.progress)}%` : label, tone)],
  });
}

/** 全部组件。 */
export function renderExtras(node: HTMLElement, status: Status): void {
  keyed(node, status.vm.extras ?? {}, () => {
    const items = itemsOf(status);
    if (!items.length) return [];
    const done = items.filter(([, install]) => install.state === "installed").length;
    return [section("附加组件", { note: `${done} / ${items.length} 已安装`, info: "按已开启的功能自动安装，网络检查通过后开始。" }, card(...items.map(installRow)))];
  });
}

/** 只列出和当前页面有关、还没装好的组件。 */
export function renderPendingExtras(node: HTMLElement, status: Status, names: Extra[]): void {
  const items = itemsOf(status).filter(([name, install]) => names.includes(name) && install.state !== "installed");
  keyed(node, items, () => (items.length ? [section("虚拟机内组件", { info: "网络检查通过后自动安装。" }, card(...items.map(installRow)))] : []));
}
