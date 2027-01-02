// 右侧内容页：首页、网络检查、设置（账号、网络、会话）。
import type { Status } from "../core/daemon";
import { AGENTS, agentCheckHosts, type Agent } from "../core/gateway/agents";
import type { HostVerdict, State } from "../core/checks/exitPolicy";
import { formatLogLine } from "../core/logTime";
import { CircleUserRound, FolderTree, Globe, MessagesSquare, MonitorSmartphone, Palette, Plug, ScrollText, Server, Unplug, Zap, type IconNode } from "lucide";
import { groupLabelOfProject, projectDisplayName, syncProjectTree } from "../core/projectGroups";
import { renderAccounts } from "./accountsTab";
import { appearanceTab } from "./appearanceTab";
import { openChat } from "./chatView";
import { renderDevicesTab } from "./devicesTab";
import { $, dismissDialog, h, icon, keyed, menu } from "./dom";
import { lucide } from "./lucideIcon";
import { mcpAttention, renderMcpTab } from "./mcpTab";
import { renderNetworkTab } from "./networkTab";
import { renderProjectsTab } from "./projectsTab";
import { renderQuickTab } from "./quickTab";
import { renderSessionTab } from "./sessionTab";
import { card, empty, saveVisible } from "./settingsUi";
import { act, addProject, agentName, agentTag, chatOnly, openSession, phaseName, post, sessionKinds, show, start, state, terminalKinds, toolName, type SettingsTab } from "./store";
import { renderVmTab } from "./vmTab";

const button = (textContent: string, onclick: () => void, options: { class?: string; disabled?: boolean; title?: string } = {}) =>
  h("button", { type: "button", textContent, onclick, ...options });

export function renderHome(): void {
  const { status } = state;
  keyed($("home"), [status?.phase, status?.message, status?.config.workspaces, status?.config.projectTree, chatOnly()], () => {
    if (!status) return [h("p", { textContent: "守护进程未连接" })];
    const { phase } = status;
    const ready = phase === "ready";
    const headline = ready ? "Cagemate 环境已就绪" : phaseName[phase];
    const onlyChat = chatOnly();
    const newTerminal = button(
      onlyChat ? "新建对话" : "新建终端",
      () => {
        const kinds = terminalKinds();
        const tree = syncProjectTree(status.config.projectTree, status.config.workspaces);
        const place = (dir: string) => {
          const group = groupLabelOfProject(tree, dir);
          const project = projectDisplayName(tree, dir);
          return group ? `${group} / ${project}` : project;
        };
        if (onlyChat && sessionKinds().length) {
          const [only, ...rest] = status.config.workspaces;
          if (only && !rest.length) openChat(only);
          else menu(newTerminal, status.config.workspaces.map((dir) => ({ label: place(dir), action: () => openChat(dir) })));
          return;
        }
        const items = kinds.length
          ? status.config.workspaces.flatMap((dir) =>
              kinds.map(({ agent, cli }) => ({
                label: `${toolName(agent, cli)} · ${place(dir)}`,
                action: () => openSession(agent, dir, undefined, undefined, cli),
              })),
            )
          : sessionKinds().length
            ? [{ label: "没有已安装的工具", action: () => show("network"), disabled: true }]
            : [{ label: "请先添加账号", action: () => show("settings"), disabled: true }];
        menu(newTerminal, items);
      },
      { class: "primary" },
    );
    const action = ready
      ? status.config.workspaces.length
        ? newTerminal
        : button("添加项目目录", () => void addProject(), { class: "primary" })
      : phase === "stopped"
        ? button("启动环境", () => start("/up"), { class: "primary" })
        : phase === "paused"
          ? button("恢复网络", () => start("/up"), { class: "primary" })
          : button("查看网络检查", () => show("network"));
    return [
      h("div", { class: "logo" }, icon("cage")),
      h("h1", { textContent: headline }),
      h(
        "div",
        { class: "hero-card" },
        h("div", { textContent: `Cagemate 隔离环境 • ${ready ? "外网已放行" : "外网未放行"}` }),
        action,
      ),
      !ready && h("p", { class: "muted", textContent: status.message }),
    ];
  });
}

const checkMark: Record<State, string> = { passed: "✓", failed: "✕", unknown: "？" };
const hostStateName: Record<State, string> = { passed: "通过", failed: "未通过", unknown: "无法验证" };

function inferHostState(detail: string, fallback: State): State {
  if (/无法验证|尚未检查|无法确认/.test(detail)) return "unknown";
  if (/中国大陆|不一致/.test(detail)) return "failed";
  if (/^\d+\.\d+\.\d+\.\d+/.test(detail)) return "passed";
  return fallback;
}

function hostResults(agent: Agent, verdict: NonNullable<Status["targets"]>[Agent] | undefined): HostVerdict[] {
  if (verdict?.skipped) {
    return agentCheckHosts[agent].map((host) => ({ host, state: "unknown", detail: "没有账号，未检查" }));
  }
  if (verdict?.hosts?.length) return verdict.hosts;
  if (!verdict) {
    return agentCheckHosts[agent].map((host) => ({ host, state: "unknown", detail: "尚未检查" }));
  }
  const hosts = [...agentCheckHosts[agent]];
  return hosts.map((host) => {
    const marker = `${host}：`;
    const start = verdict.detail.indexOf(marker);
    if (start < 0) return { host, state: verdict.state, detail: verdict.detail || hostStateName[verdict.state] };
    const from = start + marker.length;
    let end = verdict.detail.length;
    for (const other of hosts) {
      if (other === host) continue;
      const next = verdict.detail.indexOf(`${other}：`, from);
      if (next >= 0 && next < end) end = next;
    }
    const detail = verdict.detail.slice(from, end).replace(/；$/, "").trim() || hostStateName[verdict.state];
    return { host, state: inferHostState(detail, verdict.state), detail };
  });
}

function agentTone(status: Status, agent: Agent): { state: State; label: string } {
  if (!status.accounts.some((account) => account.agent === agent) || status.targets?.[agent]?.skipped) {
    return { state: "unknown", label: "无账号" };
  }
  const install = status.vm.install?.[agent];
  if (install && install.state !== "installed") {
    if (install.state === "installing") {
      return { state: "unknown", label: install.progress == null ? "安装中" : `安装中 ${Math.round(install.progress)}%` };
    }
    if (install.state === "failed") return { state: "failed", label: "安装失败" };
    if (install.state === "skipped") return { state: "unknown", label: "暂不安装" };
    return { state: "unknown", label: "未安装" };
  }
  const verdict = status.targets?.[agent];
  if (status.phase === "checking" || status.phase === "starting") {
    return { state: verdict?.state ?? "unknown", label: "检查中" };
  }
  if (!verdict) return { state: "unknown", label: "尚未检查" };
  if (status.blocked?.[agent]) return { state: verdict.state === "failed" ? "failed" : "unknown", label: "当前受限" };
  if (verdict.state === "passed") return { state: "passed", label: status.gate.mode === "open" ? "可用" : "检查通过" };
  if (verdict.state === "failed") return { state: "failed", label: "未通过" };
  return { state: "unknown", label: "无法验证" };
}

function agentInstallRow(status: Status, agent: Agent): HTMLElement | false {
  const install = status.vm.install?.[agent];
  if (!install) return false;
  const percent = install.progress == null ? "" : `${Math.round(install.progress)}%`;
  return h(
    "div",
    { class: `agent-install ${install.state}` },
    h(
      "div",
      { class: "agent-install-head" },
      h("strong", { textContent: install.state === "installed" ? "已安装" : install.state === "installing" ? "正在安装" : install.state === "failed" ? "安装失败" : install.state === "skipped" ? "暂不安装" : "未安装" }),
      percent && h("span", { textContent: percent }),
    ),
    install.state === "installing" &&
      h("progress", install.progress == null ? { max: 100 } : { max: 100, value: Math.max(0, Math.min(100, install.progress)) }),
    h("span", { class: "muted", textContent: install.message }),
  );
}

function agentWires(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "agent-wires");
  svg.setAttribute("aria-hidden", "true");
  return svg;
}

function drawAgentWires(): void {
  const board = $("network").querySelector(".agent-board");
  const svg = board?.querySelector(".agent-wires");
  const hub = board?.querySelector(".agent-hub");
  const cards = board ? [...board.querySelectorAll(".agent-lane")] : [];
  if (!(board instanceof HTMLElement) || !(svg instanceof SVGSVGElement) || !(hub instanceof HTMLElement) || cards.length !== 3) return;
  if (getComputedStyle(board.querySelector(".agent-lanes") ?? board).gridTemplateColumns.split(" ").length < 3) {
    svg.replaceChildren();
    return;
  }
  const box = svg.getBoundingClientRect();
  const hubBox = hub.getBoundingClientRect();
  const points = cards.map((card) => {
    const rect = card.getBoundingClientRect();
    return { x: rect.left + rect.width / 2 - box.left, top: rect.top - box.top };
  });
  const hubX = hubBox.left + hubBox.width / 2 - box.left;
  const hubBottom = hubBox.bottom - box.top;
  const branchY = Math.min(...points.map((point) => point.top)) - 16;
  const join = 1;
  const path = [
    `M ${hubX} ${hubBottom} L ${hubX} ${branchY}`,
    `M ${points[0].x} ${points[0].top + join} L ${points[0].x} ${branchY} L ${points[2].x} ${branchY} L ${points[2].x} ${points[2].top + join}`,
    `M ${points[1].x} ${branchY} L ${points[1].x} ${points[1].top + join}`,
  ].join(" ");
  svg.setAttribute("viewBox", `0 0 ${box.width} ${box.height}`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.innerHTML = `<path d="${path}" fill="none" style="stroke: var(--faint)" stroke-width="2" stroke-linecap="butt" stroke-linejoin="miter"/>`;
}

function renderAgentBoard(status: Status): HTMLElement {
  const open = status.gate.mode === "open";
  const hubState = open ? "passed" : status.phase === "blocked" ? "failed" : "unknown";
  const hubLabel = open ? "整网已放行" : phaseName[status.phase];
  return h(
    "div",
    { class: "card agent-board" },
    agentWires(),
    h("div", { class: "agent-board-title", textContent: "工具网络检查" }),
    h(
      "div",
      { class: `agent-hub ${hubState}` },
      icon("shield"),
      h("strong", { textContent: "检查网关" }),
      h("span", { textContent: hubLabel }),
    ),
    h("div", { class: "agent-stem" }),
    h(
      "div",
      { class: "agent-lanes" },
      ...AGENTS.map((agent) => {
        const verdict = status.targets?.[agent];
        const tone = agentTone(status, agent);
        const hosts = hostResults(agent, verdict);
        return h(
          "div",
          { class: `agent-lane ${tone.state}` },
          h(
            "div",
            { class: `agent-node ${tone.state}` },
            h("div", { class: `agent-avatar ${agent}`, textContent: agentTag[agent] }),
            h("strong", { textContent: agentName[agent] }),
            h("em", { class: `agent-pill ${tone.state}`, textContent: tone.label }),
          ),
          agentInstallRow(status, agent),
          h(
            "ul",
            { class: "agent-hosts" },
            ...hosts.map((item) =>
              h(
                "li",
                { class: item.state, title: item.detail },
                h("i", { textContent: checkMark[item.state] }),
                h(
                  "div",
                  {},
                  h("strong", { textContent: item.host }),
                  h("span", { textContent: item.detail }),
                ),
              ),
            ),
          ),
        );
      }),
    ),
  );
}

/** SSH 通道失效时只显示这一条原因和重启按钮，不再列出逐项超时。 */
export function channelNotice(status: Status): HTMLElement | false {
  if (status.channel?.state !== "lost") return false;
  return h(
    "div",
    { class: "error" },
    `${status.message}　`,
    status.channel.action === "restart" ? "" : button("立即重启", () => start("/vm/restart"), { class: "primary" }),
  );
}

function paintNetworkHead(): void {
  const status = state.status;
  if (!status) {
    $("page-tools").replaceChildren();
    return;
  }
  const { phase } = status;
  $("page-tools").replaceChildren(
    phase === "stopped" || phase === "paused"
      ? button(phase === "paused" ? "恢复网络" : "启动环境", () => start("/up"), { class: "primary" })
      : button("暂停网络", () => void act(() => post("/pause"))),
    button("重新检查", () => start("/check"), { disabled: !status.vm.running }),
    button("关闭虚拟机", () => void act(() => post("/down")), { disabled: !status.vm.running }),
  );
}

export function renderNetwork(): void {
  paintNetworkHead();
  const { status } = state;
  if (!status) {
    keyed($("network"), "offline", () => [h("p", { class: "muted", textContent: "守护进程未连接" })]);
    return;
  }
  const { phase, exit, report, targets } = status;
  const bridges = [
    status.config.hostBridge.adb && "Android 设备",
    status.config.hostBridge.ios && "iOS 模拟器",
    status.config.hostBridge.docker && "Docker",
    status.config.hostBridge.hostBuild && "在 Mac 上编译和安装",
  ].filter(Boolean);
  keyed($("network"), [phase, status.message, exit, report, targets, status.blocked, status.gate.mode, status.lastCheckAt, status.nextCheckAt, status.vm.running, status.vm.install, status.channel, status.accounts, bridges], () => {
    const location = exit ? [...new Set([exit.location.countryCode, exit.location.region, exit.location.city].filter(Boolean))].join(" · ") : "";
    const time = (value: number | null | undefined) => (value ? new Date(value).toLocaleTimeString() : "—");
    const item = (stateName: string, title: string, detail: string) =>
      h("li", { class: stateName }, h("strong", { textContent: title }), h("span", { textContent: detail }));
    return [
      channelNotice(status),
      bridges.length > 0 &&
        h("p", { class: "muted", textContent: `已开启${bridges.join("、")}通道。它们不经过检查网关，设备和容器用本机网络直接出网。` }),
      h(
        "dl",
        { class: "card facts" },
        h("dt", { textContent: "出口 IP" }),
        h("dd", { textContent: exit ? `${exit.ip}　${location}` : "—" }),
        h("dt", { textContent: "上次 / 下次检查" }),
        h("dd", { textContent: `${time(status.lastCheckAt)} / ${time(status.nextCheckAt)}` }),
      ),
      renderAgentBoard(status),
      h(
        "ul",
        { class: "card checks" },
        ...(report?.checks.map((c) => item(c.state, c.title, c.state === "passed" ? c.evidence : `${c.evidence}（${c.remedy}）`)) ?? []),
        !report && item("unknown", "尚未检查", "启动环境后自动执行"),
      ),
    ];
  });
  keyed($("logs"), status.logs, () => [status.logs.map(formatLogLine).join("\n")]);
  drawAgentWires();
  requestAnimationFrame(drawAgentWires);
}

if (!(window as Window & { cagemateWiresBound?: boolean }).cagemateWiresBound) {
  (window as Window & { cagemateWiresBound?: boolean }).cagemateWiresBound = true;
  addEventListener("resize", () => {
    if (state.view === "network") drawAgentWires();
  });
}

const tabs: [string, [SettingsTab, string, IconNode][]][] = [
  ["", [["accounts", "账号", CircleUserRound], ["network", "网络与出口", Globe]]],
  ["工作", [["session", "会话", MessagesSquare], ["quick", "快捷任务", Zap], ["mcp", "MCP 服务", Plug], ["projects", "项目", FolderTree]]],
  ["环境", [["devices", "设备与 Docker", MonitorSmartphone], ["vm", "虚拟机", Server]]],
  ["通用", [["appearance", "外观", Palette]]],
];

const renderers: Record<Exclude<SettingsTab, "appearance">, (body: HTMLElement, status: Status) => void> = {
  accounts: renderAccounts,
  network: renderNetworkTab,
  session: renderSessionTab,
  quick: renderQuickTab,
  mcp: renderMcpTab,
  projects: renderProjectsTab,
  devices: renderDevicesTab,
  vm: renderVmTab,
};

addEventListener("keydown", (event) => {
  if (state.view !== "settings" || !event.metaKey || event.key !== "s" || document.querySelector(".dialog")) return;
  event.preventDefault();
  saveVisible($("settings-body"));
});

let shownTab: SettingsTab | undefined;

export function renderSettings(): void {
  const { status, settingsTab: tab } = state;
  const attention = mcpAttention(status);
  keyed($("settings-tabs"), [tab, attention], () => [
    ...tabs.flatMap(([group, items]) => [
      group && h("div", { class: "settings-nav-group", textContent: group }),
      ...items.map(([id, label, glyph]) =>
        h(
          "button",
          {
            type: "button",
            class: id === tab ? "active" : "",
            onclick: () => {
              dismissDialog();
              show("settings", { settingsTab: id });
            },
          },
          lucide(glyph),
          h("span", { class: "settings-nav-label", textContent: label }),
          id === "mcp" && attention > 0 && h("span", { class: "settings-nav-badge", textContent: String(attention), title: `${attention} 个服务待处理` }),
        ),
      ),
    ]),
    h("span", { class: "spacer" }),
    h("button", { type: "button", class: "settings-nav-foot", onclick: () => void window.cagemate.showLogs() }, lucide(ScrollText), h("span", { textContent: "打开日志目录" })),
  ]);
  const body = $("settings-body");
  if (shownTab !== tab) {
    shownTab = tab;
    body.scrollTop = 0;
  }
  // 外观不依赖守护进程。
  if (tab === "appearance") {
    keyed(body, tab, () => [appearanceTab()]);
    return;
  }
  if (!status) {
    keyed(body, "offline", () => [h("div", { class: "set-page" }, card(empty(Unplug, "守护进程未连接", "连接恢复后这里会自动显示")))]);
    return;
  }
  renderers[tab](body, status);
}
