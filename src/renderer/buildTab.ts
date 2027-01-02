// 设置页“编译与部署”：在 Mac 上编译、本机编译环境和 k8s 部署环境。
import { FolderArchive, Hammer } from "lucide";
import type { Status } from "../core/daemon";
import { h, keyed } from "./dom";
import { envCard, envStamp, loadEnvInfo } from "./envCard";
import { renderPendingExtras } from "./extrasCard";
import { k8sEnvCard } from "./k8sEnvs";
import { loadModels } from "./models";
import { apply, button, card, frame, glyph, notice, page, row, section, slot, toggle } from "./settingsUi";
import { putConfig, showSettings } from "./store";

const TITLE = "在 Mac 上编译和安装";

function hostCard(status: Status): HTMLElement {
  const on = status.config.hostBridge.hostBuild;
  const caches = status.suggestedDependencies?.length ?? 0;
  return section(
    "本机编译",
    {},
    card(
      row({
        icon: glyph(Hammer, on ? "on" : ""),
        title: TITLE,
        badges: [h("span", { class: "chip warn", textContent: "高权限", title: "构建脚本以你的身份在 Mac 上运行" })],
        info: "会话里的 Gradle、Maven、Xcode、Flutter、CocoaPods、adb 等命令转到 Mac 执行，包括打包、部署和安装到真机。推送代码和部署项目也需要开启它。开关同时决定缓存目录是否自动挂进虚拟机，挂载有变化时会自动重启虚拟机。",
        desc: on ? "Gradle、Maven、Xcode、Flutter 等命令转到 Mac 执行" : "编译、推送代码和部署项目前需要开启",
        controls: [toggle(TITLE, on, (next) => apply(() => putConfig({ hostBridge: { hostBuild: next } })))],
      }),
      h(
        "div",
        { class: "set-inset" },
        notice("warn", "", ["开启后会突破虚拟机隔离：会话里的工具能修改构建脚本，让它以你的身份在 Mac 上运行，读写你的文件和密钥，并用本机网络直接出网。只对可信的项目开启。"]),
      ),
      on &&
        row({
          icon: glyph(FolderArchive),
          title: "缓存目录",
          desc: caches ? `${caches} 个依赖缓存和 SDK 目录已自动挂进虚拟机` : "本机的依赖缓存和 SDK 目录会自动挂进虚拟机",
          controls: [button("管理", () => showSettings("projects", "cache"), { small: true })],
        }),
    ),
  );
}

export function renderBuildTab(body: HTMLElement, status: Status): void {
  const { config } = status;
  const on = config.hostBridge.hostBuild;
  if (on) {
    loadEnvInfo();
    loadModels(config.envAgent);
  }
  const at = frame(body, "build", () =>
    page("编译与部署", "在这台 Mac 上编译项目，并管理可以部署到的环境", [], slot("host"), slot("env"), slot("installs"), slot("envs")),
  );
  keyed(at("host"), [on, on && status.suggestedDependencies?.length], () => [hostCard(status)]);
  keyed(at("env"), on ? [config.envAgent, config.envModel, envStamp(config.envAgent)] : false, () => (on ? [envCard(status)] : []));
  // 还没有部署环境时用不到 k8s 客户端，不必提示。
  renderPendingExtras(at("installs"), status, config.k8sEnvs?.length ? ["kubectl"] : []);
  keyed(at("envs"), config.k8sEnvs, () => [k8sEnvCard(status)]);
}
