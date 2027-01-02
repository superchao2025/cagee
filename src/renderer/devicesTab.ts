// 设置页“设备与 Docker”：虚拟机使用本机 Android 设备、iOS 模拟器和 Docker。
import { Box, Container, MonitorSmartphone, RotateCw, ShieldAlert, Smartphone, TabletSmartphone, type IconNode } from "lucide";
import type { HostBridgeConfig } from "../core/config";
import type { Status } from "../core/daemon";
import type { BridgeInfo } from "../core/hostBridge";
import { dialog, h, keyed, toast } from "./dom";
import { renderPendingExtras } from "./extrasCard";
import { apply, button, card, chip, emptyLine, frame, glyph, notice, page, row, section, segmented, slot, toggle, type Child } from "./settingsUi";
import { changed, putConfig, showSettings } from "./store";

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
  "这些通道不经过检查网关。容器、模拟器、真机和镜像拉取都用本机网络直接出网，不受出口检查限制。",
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

type Flag = "adb" | "ios" | "docker" | "dockerManage";

function flag(bridge: HostBridgeConfig, key: Flag, title: string, desc: string, detail: string, icon?: IconNode): HTMLElement {
  return row({
    icon: icon && glyph(icon, bridge[key] ? "on" : ""),
    title,
    desc,
    info: detail,
    sub: !icon,
    controls: [toggle(title, bridge[key], (next) => save({ [key]: next }))],
  });
}

/** 开启本机编译后，adb 和 xcrun 直接在 Mac 上执行，单独的开关不再起作用。 */
function covered(title: string, desc: string, icon: IconNode): HTMLElement {
  return row({
    icon: glyph(icon, "on"),
    title,
    badges: [chip("已开启", "on")],
    desc,
    controls: [button("编译设置", () => showSettings("build", "host"), { small: true })],
  });
}

const deviceState: Record<string, [string, string]> = { device: ["在线", "on"], offline: ["离线", "off"], unauthorized: ["未授权", "warn"] };

function androidRows(): Child[] {
  const devices = info?.adb.devices ?? [];
  return [
    info?.adb.error && h("div", { class: "set-inset top" }, notice("error", "", [info.adb.error])),
    ...devices.map((item) => {
      const [label, dot] = deviceState[item.state] ?? [item.state, "warn"];
      return row({
        icon: glyph(item.emulator ? MonitorSmartphone : Smartphone),
        title: item.model || item.serial,
        badges: [chip(item.emulator ? "模拟器" : "真机")],
        desc: item.model ? item.serial : "",
        controls: [h("span", { class: "set-state" }, h("span", { class: `dot ${dot}` }), label)],
        class: "set-list-row",
      });
    }),
    !devices.length && !info?.adb.error && emptyLine(info ? "没有检测到设备。在本机启动模拟器，或用 USB 连接真机并打开 USB 调试" : "正在读取设备…"),
  ];
}

const containersOf = () => (info?.docker.containers ?? []).filter((item) => item.owned || item.ports.length > 0);

function containerRows(preferVm: boolean): Child[] {
  const containers = containersOf();
  return [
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
        class: "set-list-row",
      });
    }),
    !containers.length && !info?.docker.error && emptyLine(info ? "没有检测到已发布端口的容器" : "正在读取容器…"),
  ];
}

function androidCard(bridge: HostBridgeConfig): HTMLElement {
  const on = bridge.adb || bridge.hostBuild;
  const count = on ? (info?.adb.devices.length ?? 0) : 0;
  return section(
    "Android",
    { note: count ? `${count} 台设备` : "" },
    card(
      bridge.hostBuild
        ? covered("Android 设备", "已随“在 Mac 上编译和安装”开启，adb 直接在 Mac 上执行", Smartphone)
        : flag(
            bridge,
            "adb",
            "Android 设备",
            "使用本机的模拟器、USB 真机和无线调试设备",
            "开启后，本机模拟器、USB 真机和无线调试设备都会自动接入，虚拟机里可以直接用 adb。设备上可以执行任意 shell、安装应用、读写应用数据。",
            Smartphone,
          ),
      ...(on ? androidRows() : []),
    ),
  );
}

function iosCard(bridge: HostBridgeConfig): HTMLElement {
  const missing = info && !info.ios.available;
  return section(
    "iOS",
    {},
    card(
      bridge.hostBuild
        ? covered("iOS 模拟器与真机", missing ? "本机没有找到 Xcode" : "已随“在 Mac 上编译和安装”开启，xcrun 直接在 Mac 上执行", TabletSmartphone)
        : flag(
            bridge,
            "ios",
            "iOS 模拟器",
            missing ? "本机没有找到 Xcode" : "安装、启动应用，截图和查看日志",
            "虚拟机里用 xcrun simctl 安装、启动本机编译好的 .app，截图和看日志。安装新内容前本机会弹框确认。安装到真机或编译 iOS，请在“编译与部署”里开启“在 Mac 上编译和安装”。",
            TabletSmartphone,
          ),
    ),
  );
}

function dockerCard(bridge: HostBridgeConfig): HTMLElement {
  const preferVm = bridge.dockerPrefer === "vm";
  const count = bridge.docker ? containersOf().length : 0;
  const prefer = segmented<HostBridgeConfig["dockerPrefer"]>(
    bridge.dockerPrefer,
    [
      { value: "host", label: "本机" },
      { value: "vm", label: "虚拟机内" },
    ],
    (dockerPrefer) => save({ dockerPrefer }),
  );
  return section(
    "Docker",
    {
      note: count ? `${count} 个本机容器` : "",
      info: preferVm ? "优先虚拟机内 Docker 时，本机容器的端口不自动接入，避免和虚拟机里的容器抢端口。" : "运行中容器发布的端口会自动接入，虚拟机里用 127.0.0.1:同一端口访问。",
    },
    card(
      flag(bridge, "docker", "启用 Docker", "在虚拟机里构建和运行容器", "虚拟机能构建、运行容器。用本机 Docker 时只能挂载项目目录。", Container),
      ...(bridge.docker
        ? [
            row({
              title: "优先使用",
              desc: preferVm ? "流量经过检查网关，本机 Docker 用 docker-mac 访问" : "使用 Mac 上的 Docker",
              info: "会话里 docker 命令默认连哪一个。选虚拟机内会在虚拟机里安装 Docker 引擎，拉镜像和容器联网经过检查网关；本机 Docker 仍可用 docker-mac 操作。对新会话生效。",
              controls: [prefer.node],
              sub: true,
              wide: true,
            }),
            flag(
              bridge,
              "dockerManage",
              "操作本机原有容器",
              bridge.dockerManage ? "可以启停、进入和删除" : "只能查看状态和日志",
              "开启后可以启停、重启、exec、复制文件和删除本机原有容器，compose 可以复用已有的卷和网络。特权容器、挂载了 Docker 套接字、家目录或密钥目录的容器仍只能查看。",
            ),
            h("div", { class: "set-list-head", textContent: "本机容器" }),
            ...containerRows(preferVm),
          ]
        : []),
    ),
  );
}

export function renderDevicesTab(body: HTMLElement, status: Status): void {
  const bridge = status.config.hostBridge;
  loadBridgeInfo();
  const at = frame(body, "devices", () =>
    page(
      "设备与 Docker",
      "让虚拟机里的会话使用这台 Mac 的设备和容器",
      [button("风险说明", showRisks, { icon: ShieldAlert }), button("刷新", () => loadBridgeInfo(true), { icon: RotateCw })],
      notice("warn", "", ["这些通道不经过检查网关，设备和容器会用本机网络直接出网。"]),
      slot("installs"),
      slot("android"),
      slot("ios"),
      slot("docker"),
    ),
  );
  renderPendingExtras(at("installs"), status, ["adb", "docker", "dockerd"]);
  const android = bridge.adb || bridge.hostBuild;
  keyed(at("android"), [bridge.adb, bridge.hostBuild, android && info?.adb], () => [androidCard(bridge)]);
  keyed(at("ios"), [bridge.ios, bridge.hostBuild, info?.ios.available], () => [iosCard(bridge)]);
  keyed(at("docker"), [bridge.docker, bridge.dockerPrefer, bridge.dockerManage, bridge.docker && info?.docker], () => [dockerCard(bridge)]);
}
