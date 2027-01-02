// 设置页：虚拟机使用本机 Android 设备、iOS 模拟器、Docker 和构建工具。
import { Box, Container, Folder, Hammer, MonitorSmartphone, Package, Plus, RotateCw, ShieldAlert, Smartphone, TabletSmartphone, X, type IconNode } from "lucide";
import type { HostBridgeConfig } from "../core/config";
import type { ComponentInstall, Status } from "../core/daemon";
import type { BridgeInfo } from "../core/hostBridge";
import { dialog, h, keyed, toast } from "./dom";
import { envCard, envInfo, envStamp, loadEnvInfo } from "./envCard";
import { lucideButton } from "./lucideIcon";
import { loadModels } from "./models";
import { apply, button, card, chip, emptyLine, fold, frame, glyph, notice, page, progress, row, section, segmented, shortPath, slot, toggle, type Child } from "./settingsUi";
import { addDependency, changed, putConfig, removeDependency, state } from "./store";

const RELOAD_MS = 5_000;

let info: BridgeInfo | undefined;
let loadedAt = 0;
let loading = false;

/** 读取本机设备与容器列表；轮询重绘时自动限频。 */
function loadBridgeInfo(force = false): void {
  if (loading || (!force && Date.now() - loadedAt < RELOAD_MS)) return;
  loading = true;
  void window.cagemate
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

const save = (patch: Partial<HostBridgeConfig>) =>
  apply(async () => {
    await putConfig({ hostBridge: patch });
    loadBridgeInfo(true);
  });

const RISKS = [
  "“在 Mac 上编译和安装”会突破虚拟机隔离：会话里的工具能修改构建脚本，再让它在 Mac 上以你的身份运行，可以读取账户下的文件和密钥。只对可信的项目开启。",
  "这些通道不经过检查网关。容器、模拟器、真机和镜像拉取，以及 Mac 上的构建，都用本机网络直接出网，不受出口检查限制。",
  "容器可以经 host.docker.internal、Android 模拟器可以经 10.0.2.2 访问本机回环端口（包括本机 adb 服务和本机 Docker 里的数据库）。",
  "虚拟机构建或拉取的镜像如果与本机已有标签同名，会覆盖该标签。带目录挂载的容器不会自动重启。",
  "“操作本机原有容器”让会话能进入、停止和删除你本机的容器，读到其中的数据和环境变量，以及它们挂载的本机目录。",
  "暂停网络或停止虚拟机时，所有通道立即断开。",
];

function showRisks(): void {
  const close = dialog("开启前请了解", h("ul", { class: "set-risks" }, ...RISKS.map((textContent) => h("li", { textContent }))), [
    h("button", { type: "button", class: "primary", textContent: "知道了", onclick: () => close() }),
  ]);
}

type Flag = "hostBuild" | "adb" | "ios" | "docker" | "dockerManage";

function flag(bridge: HostBridgeConfig, key: Flag, title: string, desc: string, detail: string, icon?: IconNode, badges: Child[] = []): HTMLElement {
  return row({
    icon: icon && glyph(icon, bridge[key] ? "on" : ""),
    title,
    desc,
    info: detail,
    badges,
    sub: !icon,
    controls: [toggle(title, bridge[key], (next) => save({ [key]: next }))],
  });
}

function bridges(status: Status): HTMLElement {
  const bridge = status.config.hostBridge;
  const prefer = segmented<HostBridgeConfig["dockerPrefer"]>(
    bridge.dockerPrefer,
    [
      { value: "host", label: "本机" },
      { value: "vm", label: "虚拟机内" },
    ],
    (dockerPrefer) => save({ dockerPrefer }),
  );
  return section(
    "本机通道",
    {},
    card(
      flag(
        bridge,
        "hostBuild",
        "在 Mac 上编译和安装",
        "Gradle、Maven、Xcode、Flutter 等命令转到 Mac 执行",
        "会话里的 Gradle、Maven、Xcode、Flutter、CocoaPods、adb 等命令转到 Mac 执行，包括打包、部署和安装到真机。构建脚本以你的用户身份在 Mac 上运行，可以读写你的文件并直接联网。开关同时决定缓存目录是否自动挂进虚拟机，挂载有变化时会自动重启虚拟机。",
        Hammer,
        [h("span", { class: "chip warn", textContent: "高权限", title: "构建脚本以你的身份在 Mac 上运行" })],
      ),
      flag(bridge, "adb", "Android 设备", "使用本机的模拟器、USB 真机和无线调试设备", "虚拟机里的 adb 使用本机模拟器、USB 真机和无线调试设备。设备上可以执行任意 shell、安装应用、读写应用数据。", Smartphone),
      flag(
        bridge,
        "ios",
        "iOS 模拟器",
        info && !info.ios.available ? "本机没有找到 Xcode" : "安装、启动应用，截图和查看日志",
        "虚拟机里用 xcrun simctl 安装、启动本机编译好的 .app，截图和看日志。安装新内容前本机会弹框确认。安装到真机或编译 iOS，请开启“在 Mac 上编译和安装”。",
        TabletSmartphone,
      ),
      flag(bridge, "docker", "Docker", "在虚拟机里构建和运行容器", "虚拟机能构建、运行容器。用本机 Docker 时只能挂载项目目录。", Container),
      bridge.docker &&
        row({
          title: "优先使用",
          desc: bridge.dockerPrefer === "vm" ? "流量经过检查网关，本机 Docker 用 docker-mac 访问" : "使用 Mac 上的 Docker",
          info: "会话里 docker 命令默认连哪一个。选虚拟机内会在虚拟机里安装 Docker 引擎，拉镜像和容器联网经过检查网关；本机 Docker 仍可用 docker-mac 操作。对新会话生效。",
          controls: [prefer.node],
          sub: true,
          wide: true,
        }),
      bridge.docker &&
        flag(
          bridge,
          "dockerManage",
          "操作本机原有容器",
          bridge.dockerManage ? "可以启停、进入和删除" : "只能查看状态和日志",
          "开启后可以启停、重启、exec、复制文件和删除本机原有容器，compose 可以复用已有的卷和网络。特权容器、挂载了 Docker 套接字、家目录或密钥目录的容器仍只能查看。",
        ),
    ),
  );
}

const extraNames: Record<string, string> = { adb: "adb 客户端", docker: "Docker 客户端", dockerd: "虚拟机内 Docker", mcp: "MCP 运行环境", kubectl: "k8s 客户端" };
const installState: Record<ComponentInstall["state"], [string, string]> = {
  installed: ["已安装", "on"],
  installing: ["安装中", ""],
  pending: ["等待安装", ""],
  failed: ["安装失败", "bad"],
  skipped: ["暂不安装", ""],
};

function installRow([name, install]: [string, ComponentInstall]): HTMLElement {
  const [label, tone] = installState[install.state];
  const installing = install.state === "installing";
  return row({
    icon: glyph(Package),
    title: extraNames[name] ?? name,
    desc: installing
      ? h("div", { class: "set-install" }, h("div", { class: "set-desc", textContent: install.message }), progress(install.progress))
      : install.state === "installed"
        ? ""
        : install.message,
    controls: [chip(installing && install.progress != null ? `${Math.round(install.progress)}%` : label, tone)],
  });
}

function installs(status: Status): HTMLElement[] {
  const items = Object.entries(status.vm.extras) as [string, ComponentInstall][];
  if (!items.length) return [];
  const done = items.filter(([, install]) => install.state === "installed");
  const rest = items.filter(([, install]) => install.state !== "installed");
  return [
    section(
      "虚拟机内组件",
      { info: "网络检查通过后安装。" },
      card(...rest.map(installRow), done.length > 0 && fold("extras", `${done.length} 个组件已安装`, () => done.map(installRow))),
    ),
  ];
}

const deviceState: Record<string, [string, string]> = { device: ["在线", "on"], offline: ["离线", "off"], unauthorized: ["未授权", "warn"] };

function androidCard(): HTMLElement {
  const devices = info?.adb.devices ?? [];
  return section(
    "Android 设备",
    { note: devices.length ? `${devices.length} 台` : "", info: "开启后，本机模拟器、USB 真机和无线调试设备都会自动接入，虚拟机里可以直接使用。" },
    card(
      info?.adb.error && h("div", { class: "set-inset top" }, notice("error", "", [info.adb.error])),
      ...devices.map((item) => {
        const [label, dot] = deviceState[item.state] ?? [item.state, "warn"];
        return row({
          icon: glyph(item.emulator ? MonitorSmartphone : Smartphone),
          title: item.model || item.serial,
          badges: [chip(item.emulator ? "模拟器" : "真机")],
          desc: item.model ? item.serial : "",
          controls: [h("span", { class: "set-state" }, h("span", { class: `dot ${dot}` }), label)],
        });
      }),
      !devices.length && !info?.adb.error && emptyLine(info ? "没有检测到设备。在本机启动模拟器，或用 USB 连接真机并打开 USB 调试" : "正在读取设备…"),
    ),
  );
}

function dockerCard(preferVm: boolean): HTMLElement {
  const containers = (info?.docker.containers ?? []).filter((item) => item.owned || item.ports.length > 0);
  return section(
    "本机容器",
    {
      note: containers.length ? `${containers.length} 个` : "",
      info: preferVm ? "优先虚拟机内 Docker 时，本机容器的端口不自动接入，避免和虚拟机里的容器抢端口。" : "运行中容器发布的端口会自动接入，虚拟机里用 127.0.0.1:同一端口访问。",
    },
    card(
      info?.docker.error && h("div", { class: "set-inset top" }, notice("error", "", [info.docker.error])),
      ...containers.map((item) => {
        const running = item.state === "running";
        return row({
          icon: glyph(Box, running ? "ok" : ""),
          title: item.name,
          badges: [item.owned && chip("虚拟机创建")],
          desc: [item.image, item.ports.length ? `端口 ${item.ports.join(", ")}` : ""].filter(Boolean).join(" · "),
          clip: true,
          controls: [
            !preferVm && running && item.ports.length > 0
              ? chip("已接入", "on")
              : h("span", { class: "set-state" }, h("span", { class: `dot ${running ? "on" : "off"}` }), running ? "运行中" : item.state === "exited" ? "已停止" : item.state),
          ],
        });
      }),
      !containers.length && !info?.docker.error && emptyLine(info ? "没有检测到已发布端口的容器" : "正在读取容器…"),
    ),
  );
}

function cacheCard(status: Status): HTMLElement {
  const auto = status.config.hostBridge.hostBuild ? (status.suggestedDependencies ?? []) : [];
  const manual = (status.config.dependencies ?? []).filter((dir) => !auto.includes(dir));
  const dirRow = (dir: string, control: Child) =>
    row({ icon: glyph(Folder), title: dir.split("/").filter(Boolean).pop() ?? dir, desc: h("div", { class: "set-desc clip", textContent: shortPath(dir), title: dir }), controls: [control] });
  return section(
    "缓存目录",
    {
      note: "改动后虚拟机会自动重启",
      info: "按原路径挂进虚拟机，供 Agent 查阅依赖源码。开启“在 Mac 上编译和安装”时，本机已有的依赖缓存和 SDK 目录自动挂载；其他目录可以手动添加。不要添加含账号密钥的配置目录。添加或移除后会自动重启虚拟机。",
      actions: [button("添加目录", () => void addDependency(), { small: true, icon: Plus })],
    },
    card(
      ...manual.map((dir) => dirRow(dir, lucideButton(X, "移除", () => removeDependency(dir)))),
      auto.length > 0 && fold("auto-deps", `${auto.length} 个自动挂载的目录`, () => auto.map((dir) => dirRow(dir, chip("自动")))),
      auto.length + manual.length === 0 && emptyLine("还没有挂载目录"),
    ),
  );
}

export function renderDevicesTab(body: HTMLElement, status: Status): void {
  const { config } = status;
  const bridge = config.hostBridge;
  loadBridgeInfo();
  if (bridge.hostBuild) {
    loadEnvInfo();
    loadModels(config.envAgent);
  }
  const at = frame(body, "devices", () =>
    page(
      "设备与 Docker",
      "让虚拟机里的会话使用这台 Mac 的设备、容器和构建工具",
      [
        button("风险说明", showRisks, { icon: ShieldAlert }),
        button(
          "刷新",
          () => {
            loadBridgeInfo(true);
            if (state.status?.config.hostBridge.hostBuild || envInfo()) loadEnvInfo(true);
          },
          { icon: RotateCw },
        ),
      ],
      notice("warn", "", ["这些通道不经过检查网关，设备和容器会用本机网络直接出网。"]),
      slot("bridges"),
      slot("installs"),
      slot("android"),
      slot("docker"),
      slot("env"),
      slot("cache"),
    ),
  );
  keyed(at("bridges"), [bridge, info?.ios.available], () => [bridges(status)]);
  keyed(at("installs"), status.vm.extras, () => installs(status));
  const android = bridge.adb || bridge.hostBuild;
  keyed(at("android"), [android, android && info?.adb], () => (android ? [androidCard()] : []));
  keyed(at("docker"), [bridge.docker, bridge.dockerPrefer, bridge.docker && info?.docker], () => (bridge.docker ? [dockerCard(bridge.dockerPrefer === "vm")] : []));
  keyed(at("env"), bridge.hostBuild ? [config.envAgent, config.envModel, envStamp(config.envAgent)] : false, () => (bridge.hostBuild ? [envCard(status)] : []));
  keyed(at("cache"), [bridge.hostBuild, config.dependencies, status.suggestedDependencies], () => [cacheCard(status)]);
}
