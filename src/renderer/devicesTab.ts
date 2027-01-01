// 设置页：虚拟机使用本机 Android 设备、iOS 模拟器、Docker 和构建工具。
import type { Status } from "../core/daemon";
import type { BridgeInfo } from "../core/hostBridge";
import { dropdown, h, heading, iconButton, infoButton, toast } from "./dom";
import { envCard } from "./envCard";
import { act, addDependency, changed, putConfig, removeDependency } from "./store";

const RELOAD_MS = 5_000;

let info: BridgeInfo | undefined;
let loadedAt = 0;
let loading = false;

export const bridgeInfo = () => info;

/** 读取本机设备与容器列表；轮询重绘时自动限频。 */
export function loadBridgeInfo(force = false): void {
  if (loading || (!force && Date.now() - loadedAt < RELOAD_MS)) return;
  loading = true;
  void window.cage
    .api<BridgeInfo>("GET", "/bridge/info")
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

const save = (patch: Partial<Status["config"]["hostBridge"]>) =>
  void act(async () => {
    await putConfig({ hostBridge: patch });
    loadBridgeInfo(true);
  });

const muted = (textContent: string) => h("p", { class: "muted", textContent });

function choice<T extends string>(label: string, value: T, options: [T, string][], onchange: (next: T) => void, description: string): HTMLElement[] {
  const control = dropdown(value, options, () => onchange(control.value as T));
  return [
    h(
      "label",
      { class: "field" },
      h("span", { class: "field-label" }, h("span", { textContent: label }), infoButton(label, description)),
      control,
    ),
  ];
}

const toggle = (label: string, value: boolean, onchange: (next: boolean) => void, description: string): HTMLElement[] =>
  choice(
    label,
    value ? "on" : "off",
    [
      ["on", "开启"],
      ["off", "关闭"],
    ],
    (next) => onchange(next === "on"),
    description,
  );

const row = (title: string, ...controls: (HTMLElement | false)[]) =>
  h("div", { class: "workspace" }, h("span", { textContent: title }), ...controls);

const deviceRow = (kind: "android" | "container", columns: string[], ...controls: (HTMLElement | false)[]) =>
  h(
    "div",
    { class: `device-row ${kind}` },
    ...columns.map((textContent) => h("span", { textContent, title: textContent })),
    kind === "container" ? h("span", { class: "device-row-status" }, ...controls) : false,
  );

const extraNames: Record<string, string> = { adb: "adb 客户端", docker: "Docker 客户端", dockerd: "虚拟机内 Docker", mcp: "MCP 运行环境", kubectl: "k8s 客户端" };

function installRows(status: Status): HTMLElement | false {
  const items = Object.entries(status.vm.extras);
  if (items.length === 0) return false;
  return h(
    "div",
    { class: "settings-section" },
    heading("虚拟机内组件", "网络检查通过后安装。"),
    ...items.map(([name, install]) => {
      const percent = install.state === "installing" && install.progress != null ? ` ${Math.round(install.progress)}%` : "";
      return row(`${extraNames[name] ?? name}：${install.message}${percent}`);
    }),
  );
}

function androidCard(): HTMLElement {
  const devices = info?.adb.devices ?? [];
  return h(
    "div",
    { class: "settings-form settings-section" },
    heading("Android 设备", "开启后，本机模拟器、USB 真机和无线调试设备都会自动接入，虚拟机里可以直接使用。"),
    info?.adb.error ? h("div", { class: "error", textContent: info.adb.error }) : false,
    ...devices.map((item) => deviceRow("android", [item.serial, item.model, item.state])),
    devices.length === 0 && muted("没有检测到 Android 设备。模拟器需要在本机启动；真机用 USB 连接并打开 USB 调试。"),
  );
}

function dockerCard(preferVm: boolean): HTMLElement {
  const containers = info?.docker.containers ?? [];
  return h(
    "div",
    { class: "settings-form settings-section" },
    heading(
      "本机容器",
      preferVm
        ? "优先虚拟机内 Docker 时，本机容器的端口不自动接入，避免和虚拟机里的容器抢端口。"
        : "运行中容器发布的端口会自动接入，虚拟机里用 127.0.0.1:同一端口访问。",
    ),
    info?.docker.error ? h("div", { class: "error", textContent: info.docker.error }) : false,
    ...containers
      .filter((item) => item.owned || item.ports.length > 0)
      .map((item) =>
        deviceRow(
          "container",
          [item.name, item.state, item.ports.join(", ")],
          !preferVm && item.state === "running" && item.ports.length > 0 ? h("span", { class: "chip on", textContent: "已接入" }) : false,
          item.owned ? h("span", { class: "chip on", textContent: "虚拟机创建" }) : false,
        ),
      ),
    containers.filter((item) => item.owned || item.ports.length > 0).length === 0 && muted("没有检测到已发布端口的容器。"),
  );
}

function cacheCard(status: Status): HTMLElement {
  const auto = status.config.hostBridge.hostBuild ? (status.suggestedDependencies ?? []) : [];
  const manual = (status.config.dependencies ?? []).filter((dir) => !auto.includes(dir));
  const title = heading(
    "缓存目录",
    "按原路径挂进虚拟机，供 Agent 查阅依赖源码。开启“在 Mac 上编译和安装”时，本机已有的依赖缓存和 SDK 目录自动挂载；其他目录可以手动添加。不要添加含账号密钥的配置目录。添加或移除后会自动重启虚拟机。",
  );
  title.append(iconButton("plus", "添加挂载目录", () => void addDependency()));
  return h(
    "div",
    { class: "settings-section" },
    title,
    ...auto.map((dir) => row(dir, h("span", { class: "chip on", textContent: "自动" }))),
    ...manual.map((dir) => row(dir, h("button", { type: "button", textContent: "移除", onclick: () => removeDependency(dir) }))),
    auto.length + manual.length === 0 && muted("还没有挂载目录。"),
  );
}

export function devicesTab(status: Status): HTMLElement {
  const bridge = status.config.hostBridge;
  return h(
    "div",
    {},
    h(
      "div",
      { class: "settings-section" },
      heading(
        "开启前请了解",
        [
          "“在 Mac 上编译和安装”会突破虚拟机隔离：会话里的工具能修改构建脚本，再让它在 Mac 上以你的身份运行，可以读取账户下的文件和密钥。只对可信的项目开启。",
          "这些通道不经过检查网关。容器、模拟器、真机和镜像拉取，以及 Mac 上的构建，都用本机网络直接出网，不受出口检查限制。",
          "容器可以经 host.docker.internal、Android 模拟器可以经 10.0.2.2 访问本机回环端口（包括本机 adb 服务和本机 Docker 里的数据库）。",
          "虚拟机构建或拉取的镜像如果与本机已有标签同名，会覆盖该标签。带目录挂载的容器不会自动重启。",
          "“操作本机原有容器”让会话能进入、停止和删除你本机的容器，读到其中的数据和环境变量，以及它们挂载的本机目录。",
          "暂停网络或停止虚拟机时，所有通道立即断开。",
        ].join("\n"),
      ),
    ),
    h(
      "div",
      { class: "settings-form settings-section" },
      ...toggle(
        "在 Mac 上编译和安装",
        bridge.hostBuild,
        (hostBuild) => save({ hostBuild }),
        "会话里的 Gradle、Maven、Xcode、Flutter、CocoaPods、adb 等命令转到 Mac 执行，包括打包、部署和安装到真机。构建脚本以你的用户身份在 Mac 上运行，可以读写你的文件并直接联网。开关同时决定缓存目录是否自动挂进虚拟机，挂载有变化时会自动重启虚拟机。",
      ),
      ...toggle(
        "Android 设备",
        bridge.adb,
        (adb) => save({ adb }),
        "虚拟机里的 adb 使用本机模拟器、USB 真机和无线调试设备。设备上可以执行任意 shell、安装应用、读写应用数据。",
      ),
      ...toggle(
        "iOS 模拟器",
        bridge.ios,
        (ios) => save({ ios }),
        info && !info.ios.available
          ? "本机没有找到 Xcode。"
          : "虚拟机里用 xcrun simctl 安装、启动本机编译好的 .app，截图和看日志。安装新内容前本机会弹框确认。安装到真机或编译 iOS，请开启“在 Mac 上编译和安装”。",
      ),
      ...toggle("Docker", bridge.docker, (docker) => save({ docker }), "虚拟机能构建、运行容器。用本机 Docker 时只能挂载项目目录。"),
      ...(bridge.docker
        ? [
            ...choice(
              "优先使用",
              bridge.dockerPrefer,
              [
                ["host", "本机 Docker"],
                ["vm", "虚拟机内 Docker"],
              ],
              (dockerPrefer) => save({ dockerPrefer }),
              "会话里 docker 命令默认连哪一个。选虚拟机内会在虚拟机里安装 Docker 引擎，拉镜像和容器联网经过检查网关；本机 Docker 仍可用 docker-mac 操作。对新会话生效。",
            ),
            ...toggle(
              "操作本机原有容器",
              bridge.dockerManage,
              (dockerManage) => save({ dockerManage }),
              "开启后可以启停、重启、exec、复制文件和删除本机原有容器，compose 可以复用已有的卷和网络。特权容器、挂载了 Docker 套接字、家目录或密钥目录的容器仍只能查看。",
            ),
          ]
        : []),
    ),
    bridge.hostBuild && envCard(status),
    cacheCard(status),
    installRows(status),
    (bridge.adb || bridge.hostBuild) && androidCard(),
    bridge.docker && dockerCard(bridge.dockerPrefer === "vm"),
  );
}
