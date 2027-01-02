// 左侧栏底部的网络状态入口；出口、时区、端口、网速和环境启停在点开的浮层里。
import { ChevronRight, Copy } from "lucide";
import { $, h, icon, keyed, toast } from "./dom";
import { lucide } from "./lucideIcon";
import { act, phaseName, post, show, start, state } from "./store";

const regions = new Intl.DisplayNames(["en"], { type: "region" });

export function speed(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB/s`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB/s`;
  return `${Math.round(bytes)} B/s`;
}

function clock(timeZone: string): string {
  try {
    const day = new Intl.DateTimeFormat("zh-CN", { timeZone, weekday: "short" }).format();
    const time = new Intl.DateTimeFormat("zh-CN", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false }).format();
    return `${day} ${time}`;
  } catch {
    return "";
  }
}

function network(): { tone: string; label: string } {
  const { status } = state;
  if (status?.gate.suspended.all) return { tone: "warn", label: "网络波动，已暂停" };
  if (status?.gate.mode === "open") return { tone: "ok", label: "外网已放行" };
  const phase = status?.phase;
  return { tone: phase === "blocked" ? "err" : "warn", label: phase ? phaseName[phase] : "守护进程未连接" };
}

const latencyText = (): string => (state.status?.latency == null ? "— ms" : `${state.status.latency} ms`);

interface Popover {
  node: HTMLElement;
  info: HTMLElement;
  ports: HTMLElement;
  actions: HTMLElement;
  /** 端口映射的二级菜单，放在浮层外，免得被滚动区域裁掉。 */
  submenu?: { node: HTMLElement; list: HTMLElement };
}

let closeTimer = 0;

let popover: Popover | undefined;
let entry: HTMLButtonElement | undefined;

function row(name: string, value: string, tone = ""): HTMLElement[] {
  return [h("dt", { textContent: name }), h("dd", { class: tone, textContent: value })];
}

function infoRows(): HTMLElement[] {
  const { status, rate } = state;
  const exit = status?.exit;
  const place = exit
    ? [exit.ip, exit.location.countryCode && regions.of(exit.location.countryCode), exit.location.city].filter(Boolean).join(" · ")
    : "";
  const { tone, label } = network();
  // 放行时的提示以“网络已放行”开头，和状态重复，只保留后面的受限说明。
  const detail = tone === "ok" ? status?.message?.replace(/^网络已放行；?/, "") : status?.message;
  return [
    ...row("状态", detail && detail !== label ? `${label}（${detail}）` : label, tone),
    ...row("出口", place || "—"),
    ...row("时区", status ? `${status.config.timezone} · ${status.config.autoTimezone ? "自动" : "手动"}` : "—"),
    ...row("时间", (status && clock(status.config.timezone)) || "—"),
    ...row("延迟", latencyText()),
    ...row("网速", `↑ ${speed(rate.up)}　↓ ${speed(rate.down)}`),
  ];
}

function copyPort(url: string): void {
  void window.cagemate.files.copyText(url).then(
    () => toast(`已复制 ${url}`),
    (err: Error) => toast(err.message),
  );
}

const mappedPorts = () => (state.status?.vm.running && state.status.config.forwardPorts ? (state.status.ports ?? []) : undefined);

function portEntry(): HTMLElement[] {
  const ports = mappedPorts();
  if (!ports) return [];
  return [
    h(
      "button",
      {
        type: "button",
        class: popover?.submenu ? "status-port-entry active" : "status-port-entry",
        disabled: !ports.length,
        onmouseenter: openSubmenu,
        onclick: openSubmenu,
      },
      icon("ports"),
      h("span", { class: "label", textContent: "端口映射" }),
      h("span", { class: "meta", textContent: ports.length ? String(ports.length) : "无" }),
      ports.length > 0 && lucide(ChevronRight),
    ),
  ];
}

function portRows(): HTMLElement[] {
  return (mappedPorts() ?? []).map((item) => {
    const url = item.state === "mapped" && item.host != null ? `http://127.0.0.1:${item.host}` : "";
    return h(
      "button",
      {
        type: "button",
        title: url ? `复制 ${url}` : "未能映射到本机",
        onclick: () => {
          if (url) copyPort(url);
          else toast(`虚拟机端口 ${item.guest} 未能映射到本机`);
        },
      },
      h("span", { textContent: String(item.guest) }),
      h("span", { class: "muted", textContent: "→" }),
      h("span", { class: url ? "label" : "label error", textContent: url ? String(item.host) : "冲突" }),
      !!url && lucide(Copy),
    );
  });
}

function drawSubmenu(): void {
  if (!popover?.submenu) return;
  const ports = mappedPorts();
  if (!ports?.length) {
    closeSubmenu();
    return;
  }
  keyed(popover.submenu.list, ports, portRows);
}

function openSubmenu(): void {
  clearTimeout(closeTimer);
  if (!popover || popover.submenu || !mappedPorts()?.length) return;
  const list = h("div", { class: "status-ports" });
  const node = h(
    "div",
    { class: "status-submenu", onmouseenter: () => clearTimeout(closeTimer) },
    h("div", { class: "meta", textContent: "虚拟机 → 本机，点击复制地址" }),
    list,
  );
  node.style.left = `${popover.node.getBoundingClientRect().right + 4}px`;
  node.style.bottom = popover.node.style.bottom;
  document.body.append(node);
  popover.submenu = { node, list };
  popover.ports.firstElementChild?.classList.add("active");
  drawSubmenu();
}

function closeSubmenu(): void {
  clearTimeout(closeTimer);
  if (!popover?.submenu) return;
  popover.submenu.node.remove();
  popover.submenu = undefined;
  popover.ports.firstElementChild?.classList.remove("active");
}

// 斜着移向二级菜单时会经过浮层的其他区域，稍等一下再收起。
function leaveSubmenu(event: MouseEvent): void {
  if (!popover?.submenu) return;
  clearTimeout(closeTimer);
  if (!popover.ports.contains(event.target as Node)) closeTimer = window.setTimeout(closeSubmenu, 250);
}

function actionButtons(): HTMLElement[] {
  const phase = state.status?.phase;
  const running = !!phase && phase !== "stopped";
  const buttons = [
    h("button", {
      type: "button",
      textContent: "网络检查",
      onclick: () => {
        closePopover();
        show("network");
      },
    }),
  ];
  if (phase) {
    buttons.push(
      h(
        "button",
        {
          type: "button",
          onclick: () => {
            closePopover();
            if (!running) start("/up");
            else if (confirm("停止环境会关闭虚拟机并结束所有会话，确定？")) void act(() => post("/down"));
          },
        },
        icon("power"),
        h("span", { textContent: running ? "停止环境" : "启动环境" }),
      ),
    );
  }
  return buttons;
}

// 网速每次刷新都在变，分区绘制，避免把正在点的按钮换掉。
function drawPopover(): void {
  if (!popover) return;
  const { status, rate } = state;
  keyed(popover.info, [network(), status?.message, status?.exit, status?.config.timezone, status?.config.autoTimezone, status && clock(status.config.timezone), latencyText(), speed(rate.up), speed(rate.down)], infoRows);
  keyed(popover.ports, [mappedPorts()?.length], portEntry);
  drawSubmenu();
  keyed(popover.actions, [status?.phase], actionButtons);
}

function closePopover(): void {
  if (!popover) return;
  closeSubmenu();
  popover.node.remove();
  popover = undefined;
  entry?.classList.remove("active");
  removeEventListener("mousedown", outside, true);
  removeEventListener("keydown", escape, true);
}

function outside(event: Event): void {
  const target = event.target as Node;
  if (popover?.node.contains(target) || popover?.submenu?.node.contains(target) || entry?.contains(target)) return;
  closePopover();
}

function escape(event: KeyboardEvent): void {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  if (popover?.submenu) closeSubmenu();
  else closePopover();
}

function togglePopover(): void {
  if (popover) {
    closePopover();
    return;
  }
  const info = h("dl", { class: "status-info" });
  const ports = h("div", { class: "status-port-list" });
  const actions = h("div", { class: "status-actions" });
  const node = h("div", { class: "status-popover", onmouseover: leaveSubmenu }, h("strong", { textContent: "网络与环境" }), info, ports, actions);
  document.body.append(node);
  const rect = entry!.getBoundingClientRect();
  node.style.left = `${rect.left}px`;
  node.style.width = `${rect.width}px`;
  node.style.bottom = `${innerHeight - rect.top + 6}px`;
  popover = { node, info, ports, actions };
  entry!.classList.add("active");
  addEventListener("mousedown", outside, true);
  addEventListener("keydown", escape, true);
  drawPopover();
}

export function renderStatusBar(): void {
  if (!entry) {
    entry = h("button", { type: "button", class: "status-entry", title: "网络与环境", onclick: togglePopover });
    $("sidebar-status").append(entry);
  }
  const { tone, label } = network();
  const latency = latencyText();
  keyed(entry, [tone, label, latency], () => [
    h("span", { class: `status-shield ${tone}` }, icon("shield")),
    h("span", { class: "label", textContent: label }),
    h("span", { class: "meta", textContent: latency }),
  ]);
  drawPopover();
}
