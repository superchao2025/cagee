// 右侧内容页：首页、网络检查、设置（账号、网络、会话）。
import type { Status } from "../core/daemon";
import { AGENTS, agentCheckHosts, type Agent } from "../core/gateway/agents";
import type { HostVerdict, State } from "../core/checks/exitPolicy";
import { formatLogLine } from "../core/logTime";
import { groupIdOfProject, groupLabelOfProject, listProjectGroups, projectDisplayName, syncProjectTree, type ProjectTreeNode } from "../core/projectGroups";
import { countries } from "./countries";
import { bridgeInfo, devicesTab, loadBridgeInfo } from "./devicesTab";
import { $, dialog, dismissDialog, dropdown, h, heading, icon, iconButton, infoButton, keyed, menu, toast } from "./dom";
import { envInfo, envModelsStamp, loadEnvInfo } from "./envCard";
import { loadModels } from "./models";
import {
  act,
  addCommonDependencies,
  addDependency,
  addProject,
  addShareRoot,
  assignProjectGroup,
  createProjectGroup,
  dissolveProjectGroup,
  projectGroupChoices,
  renameProjectAlias,
  renameProjectGroupById,
  agentInstalled,
  agentHasAccount,
  agentName,
  agentTag,
  sessionKinds,
  toolClass,
  toolName,
  toolTag,
  changed,
  isOpen,
  openLogin,
  openSession,
  phaseName,
  post,
  putConfig,
  refresh,
  removeDependency,
  removeProject,
  removeShareRoot,
  show,
  start,
  state,
  type SettingsTab,
} from "./store";
import { mcpAttention, mcpTab, openMcpForm } from "./mcpTab";
import { quickTab, quickTabStamp, saveQuickPrompt } from "./quickTab";

const button = (textContent: string, onclick: () => void, options: { class?: string; disabled?: boolean; title?: string } = {}) =>
  h("button", { type: "button", textContent, onclick, ...options });

export function renderHome(): void {
  const { status } = state;
  keyed($("home"), [status?.phase, status?.message, status?.config.workspaces, status?.config.projectTree], () => {
    if (!status) return [h("p", { textContent: "守护进程未连接" })];
    const { phase } = status;
    const ready = phase === "ready";
    const headline = ready ? "cagee 环境已就绪" : phaseName[phase];
    const newTerminal = button(
      "新建终端",
      () => {
        const kinds = sessionKinds().filter(({ agent }) => agentInstalled(agent));
        const items = kinds.length
          ? status.config.workspaces.flatMap((dir) =>
              kinds.map(({ agent, cli }) => {
                const tree = syncProjectTree(status.config.projectTree, status.config.workspaces);
                const group = groupLabelOfProject(tree, dir);
                const project = projectDisplayName(tree, dir);
                return {
                  label: `${toolName(agent, cli)} · ${group ? `${group} / ${project}` : project}`,
                  action: () => openSession(agent, dir, undefined, undefined, cli),
                };
              }),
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
        h("div", { textContent: `cagee 隔离环境 • ${ready ? "外网已放行" : "外网未放行"}` }),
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
  svg.innerHTML = `<path d="${path}" fill="none" stroke="#8d8d8d" stroke-width="2" stroke-linecap="butt" stroke-linejoin="miter"/>`;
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

if (!(window as Window & { cageeWiresBound?: boolean }).cageeWiresBound) {
  (window as Window & { cageeWiresBound?: boolean }).cageeWiresBound = true;
  addEventListener("resize", () => {
    if (state.view === "network") drawAgentWires();
  });
}

const tabs: [SettingsTab, string][] = [
  ["claude", "Claude 账号"],
  ["cursor", "Cursor 账号"],
  ["codex", "Codex 账号"],
  ["network", "网络与出口"],
  ["session", "会话"],
  ["quick", "快捷任务"],
  ["mcp", "MCP 服务"],
  ["projects", "项目"],
  ["dependencies", "依赖"],
  ["devices", "设备与 Docker"],
  ["vm", "虚拟机"],
];

const usageRefreshing = new Set<string>();
const windowLabel: Record<string, string> = {
  "5h": "5h",
  "7d": "7d",
  cycle: "周期",
  auto: "自有",
  api: "其他",
};

function usageAgo(usageAt: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - usageAt) / 60_000));
  return minutes < 1 ? "刚刚更新" : `${minutes} 分钟前更新`;
}

function stampOf(raw?: string | number | null): number | undefined {
  if (raw == null || raw === "") return undefined;
  const stamp = typeof raw === "number" ? (raw < 1e12 ? raw * 1000 : raw) : Date.parse(String(raw));
  return Number.isNaN(stamp) ? undefined : stamp;
}

function resetLabel(raw?: string | number | null): string {
  const stamp = stampOf(raw);
  if (stamp == null) return "";
  const minutes = Math.max(0, Math.round((stamp - Date.now()) / 60_000));
  if (minutes <= 0) return "即将重置";
  if (minutes < 60) return `${minutes} 分钟后`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 48) return rest ? `${hours} 小时 ${rest} 分钟后` : `${hours} 小时后`;
  return `${Math.floor(hours / 24)} 天后`;
}

function refreshAccountUsage(id: string): void {
  if (usageRefreshing.has(id)) return;
  usageRefreshing.add(id);
  changed();
  void post("/accounts/usage", { id })
    .catch((err: Error) => toast(err.message))
    .finally(() => {
      usageRefreshing.delete(id);
      void refresh();
    });
}

function accountCard(account: Status["accounts"][number]): HTMLElement {
  const usable = isOpen() && !state.status?.blocked?.[account.agent] && agentInstalled(account.agent);
  const refreshing = usageRefreshing.has(account.id);
  const running = state.terminals.filter((item) => item.running && item.busy && item.kind === "session" && item.accountId === account.id).length;
  const chip = !account.loggedIn
    ? ["未登录", "off"]
    : account.cooling
      ? [`冷却至 ${new Date(account.cooldownUntil!).toLocaleTimeString()}`, "warn"]
      : ["已登录", "on"];
  const email = account.email && account.email.toLowerCase() !== account.name.toLowerCase() ? account.email : "";
  const windows = account.windows ?? [];
  return h(
    "div",
    { class: "card account" },
    h(
      "div",
      { class: "account-head" },
      h("div", { class: "account-avatar", textContent: account.name.slice(0, 1).toUpperCase() }),
      h(
        "div",
        { class: "account-id" },
        h(
          "div",
          { class: "account-title" },
          h("strong", { textContent: account.name }),
          account.current && h("span", { class: "chip current", textContent: "当前" }),
          h("span", { class: `chip ${chip[1]}`, textContent: chip[0] }),
          running > 0 && h("span", { class: "chip on", textContent: `${running} 运行中` }),
        ),
        email && h("div", { class: "muted account-email", textContent: email }),
      ),
      h("button", {
        type: "button",
        class: account.current ? "switch on" : "switch",
        title: account.current ? "当前账号" : "设为当前",
        disabled: account.current,
        onclick: () =>
          void act(async () => {
            await post("/accounts/use", { id: account.id });
            if (account.loggedIn) await window.cage.terminals.rebindAgent(account.agent, account.id);
          }),
      }),
    ),
    windows.length > 0 &&
      h(
        "div",
        { class: "usage-panel" },
        ...windows.map((w) => {
          const used = Math.min(100, Math.max(0, w.used));
          const reset = resetLabel(w.resetsAt);
          return h(
            "div",
            { class: `usage${used >= 99.5 ? " full" : used >= 80 ? " high" : ""}` },
            h("span", { class: "usage-name", textContent: windowLabel[w.name] ?? w.name }),
            h("progress", { max: 100, value: used }),
            h("span", { class: "usage-value", textContent: `${Math.round(used)}%` }),
            h("span", { class: "usage-reset", textContent: reset }),
          );
        }),
      ),
    account.loggedIn && !windows.length && !account.usageError && h("div", { class: "muted", textContent: "正在获取额度…" }),
    account.usageError && h("div", { class: "error", textContent: `额度查询失败：${account.usageError}` }),
    h(
      "div",
      { class: "account-foot" },
      button(account.loggedIn ? "重新登录" : "登录", () => openLogin(account.agent, account.name), {
        disabled: !usable,
        title: usable ? "" : "现在不能登录，原因见上方提示",
      }),
      account.agent === "cursor" &&
        button("登录 Grok", () => openLogin("cursor", account.name, "grok"), {
          disabled: !usable,
          title: usable ? "为这个账号登录 Grok" : "现在不能登录，原因见上方提示",
        }),
      button(refreshing ? "刷新中…" : "刷新额度", () => refreshAccountUsage(account.id), {
        disabled: !usable || !account.loggedIn || refreshing,
      }),
      h("span", { class: "spacer" }),
      account.usageAt != null &&
        h("span", {
          class: "usage-meta",
          textContent: refreshing ? "正在刷新额度" : usageAgo(account.usageAt),
        }),
      iconButton("trash", "删除账号", () => {
        if (confirm(`删除账号 ${account.name}？`)) void act(() => post("/accounts/remove", { id: account.id }));
      }),
    ),
  );
}

function openAddAccount(agent: Agent): void {
  const usable = isOpen();
  const name = h("input", { name: "name", placeholder: "账号名称，例如 work", required: true, maxLength: 40 });
  const submit = async () => {
    const value = name.value.trim();
    if (!value) {
      name.focus();
      return;
    }
    try {
      await post("/accounts", { agent, name: value });
    } catch (err) {
      toast((err as Error).message);
      return;
    }
    close();
    await refresh();
    const ready = isOpen() && !state.status?.blocked?.[agent] && agentInstalled(agent);
    if (ready) openLogin(agent, value);
    else toast(state.status?.targets?.[agent]?.detail || "账号已添加；网络放行后再登录");
  };
  const form = h(
    "form",
    {
      class: "add-account",
      onsubmit: (event: Event) => {
        event.preventDefault();
        void submit();
      },
    },
    name,
  );
  const close = dialog(`添加 ${agentName[agent]} 账号`, form, [
    button("取消", () => close()),
    button(usable ? "添加并登录" : "仅添加账号", () => void submit(), { class: "primary" }),
  ]);
  name.focus();
}

function accountsTab(): HTMLElement {
  return h("div", {}, h("div", { class: "notice" }), h("div", { class: "accounts-summary" }), h("div", { class: "account-list" }));
}

/** 不能登录时说清原因和处理办法，否则“添加账号”看起来像没反应。 */
function loginNotice(agent: Agent, status: Status): HTMLElement {
  if (!agentHasAccount(agent)) {
    return h("p", { class: "muted", textContent: "添加账号后会检查该工具的目标域名，通过后再安装并登录。" });
  }
  const blocked = !!status.blocked?.[agent];
  const installed = agentInstalled(agent);
  if (isOpen() && !blocked && installed) {
    return h("p", { class: "muted", textContent: "可添加多个账号；当前账号额度用完后按“会话”里的设置切换。登录页在虚拟机浏览器中打开。额度每 30 分钟自动更新。" });
  }
  const install = status.vm.install?.[agent];
  const detail = !installed ? install?.message || `${agentName[agent]} 尚未安装完成` : status.targets?.[agent]?.detail || status.message;
  const proxyHint =
    agent === "cursor" ? "cursor.sh" : agent === "codex" ? "chatgpt.com 和 openai.com" : "claude.ai 和 anthropic.com";
  const hint = !installed
    ? "该工具安装完成后即可登录，网络检查不受安装影响。"
    : detail.includes("中国大陆")
      ? `你的代理/VPN 软件让部分域名直连了。请让 ${proxyHint} 走代理（或切到全局模式），再点“重新检查”。`
      : blocked
        ? "该工具的目标域名检查通过后即可登录，其他工具不受影响。"
        : "网络检查通过后即可登录。";
  const { phase } = status;
  return h(
    "div",
    { class: "callout" },
    h("strong", { textContent: `现在不能登录 ${agentName[agent]}，添加账号后不会打开浏览器` }),
    h("div", { textContent: detail }),
    h("div", { textContent: hint }),
    h(
      "div",
      { class: "toolbar-row" },
      phase === "stopped" || phase === "paused"
        ? button(phase === "paused" ? "恢复网络" : "启动环境", () => start("/up"))
        : button(phase === "checking" ? "检查中…" : "重新检查", () => start("/check"), { disabled: !status.vm.running || phase !== "ready" && phase !== "blocked" }),
    ),
  );
}

function field(label: string, control: HTMLElement, info?: string): HTMLElement {
  return h(
    "label",
    { class: "field" },
    h("span", { class: "field-label" }, h("span", { textContent: label }), info ? infoButton(label, info) : undefined),
    control,
  );
}

function networkTab(status: Status): HTMLElement {
  const { config } = status;
  const upstream = dropdown(
    config.upstream.mode,
    [
      ["system", "本机网络"],
      ["proxy", "本机代理（其他 VPN 软件）"],
      ["system-proxy", "系统代理设置"],
    ],
    () => sync(),
  );
  const url = h("input", { placeholder: "socks5://127.0.0.1:7890", value: config.upstream.mode === "proxy" ? config.upstream.url : "" });
  const bind = h("input", { placeholder: "可选", value: config.upstream.mode === "system" ? (config.upstream.bindAddress ?? "") : "" });
  const exitMode = dropdown(config.exitRule.mode, [
    ["dynamic", "动态 IP"],
    ["static", "固定 IP"],
  ]);
  const scope = dropdown(
    config.exitRule.scope,
    [
      ["any", "不限地区"],
      ["country", "锁定国家"],
      ["region", "锁定地区"],
      ["city", "锁定城市"],
    ],
    () => sync(),
  );
  const country = dropdown(
    config.exitRule.countryCode ?? "",
    [["", "请选择国家"], ...countries.map((item) => [item.code, item.name] as [string, string])],
    undefined,
    true,
  );
  const region = h("input", { placeholder: "选择或输入州省", value: config.exitRule.region ?? "", maxLength: 80 });
  const city = h("input", { placeholder: "选择或输入城市", value: config.exitRule.city ?? "", maxLength: 80 });
  const urlField = field("代理地址", url);
  const bindField = field("绑定网卡 IP", bind);
  const countryField = field("国家", country);
  const regionField = field("州省", region);
  const cityField = field("城市", city);
  const sync = () => {
    urlField.hidden = upstream.value !== "proxy";
    bindField.hidden = upstream.value !== "system";
    countryField.hidden = scope.value === "any";
    regionField.hidden = scope.value !== "region" && scope.value !== "city";
    cityField.hidden = scope.value !== "city";
  };
  sync();
  const rule = config.exitRule;
  return h(
    "form",
    {
      class: "settings-form settings-section",
      onsubmit: (event: Event) => {
        event.preventDefault();
        const mode = upstream.value;
        const next =
          mode === "proxy"
            ? { mode, url: url.value.trim() }
            : mode === "system"
              ? { mode, bindAddress: bind.value.trim() || undefined }
              : { mode };
        void act(async () => {
          const countryCode = scope.value === "any" ? "" : country.value;
          if (scope.value !== "any" && !countryCode) throw new Error("请选择国家");
          await putConfig({
            upstream: next,
            exitRule: {
              mode: exitMode.value,
              scope: scope.value,
              ip: exitMode.value === "static" ? rule.ip ?? "" : "",
              countryCode,
              region: scope.value === "region" || scope.value === "city" ? region.value.trim() : "",
              city: scope.value === "city" ? city.value.trim() : "",
            },
          });
          toast("已保存，网络将重新检查");
        });
      },
    },
    field("上游网络", upstream),
    urlField,
    bindField,
    field("出口规则", exitMode),
    field("出口范围", scope),
    countryField,
    regionField,
    cityField,
    h(
      "div",
      { class: "toolbar-row" },
      button("按当前出口重新绑定", () =>
        void act(() => {
          const exit = status.exit;
          if (!exit) return putConfig({ exitRule: { ip: "", countryCode: "", region: "", city: "" } });
          return putConfig({
            exitRule: {
              ip: exitMode.value === "static" ? exit.ip : "",
              countryCode: exit.location.countryCode,
              region: exit.location.region ?? "",
              city: exit.location.city ?? "",
            },
          });
        }),
      ),
    ),
  );
}

function vmResourcesCard(status: Status): HTMLElement {
  const { config } = status;
  // 旧守护进程还没有 vmLimits 时，先按当前配置展示，避免设置页渲染失败。
  const limits = status.vmLimits ?? {
    minCpus: 1,
    maxCpus: Math.max(1, config.vm.cpus),
    minMemoryMiB: 2048,
    maxMemoryMiB: Math.max(2048, config.vm.memoryMiB),
    minDiskGiB: config.vm.diskGiB ?? 50,
    maxDiskGiB: Math.max(config.vm.diskGiB ?? 50, 50),
    minSwapGiB: 0,
    maxSwapGiB: Math.max(0, (config.vm.diskGiB ?? 50) - 8),
  };
  const cpus = h("input", {
    type: "number",
    min: String(limits.minCpus),
    max: String(limits.maxCpus),
    step: "1",
    value: String(config.vm.cpus),
  });
  const minMemoryGiB = limits.minMemoryMiB / 1024;
  const maxMemoryGiB = limits.maxMemoryMiB / 1024;
  const memory = h("input", {
    type: "number",
    min: String(minMemoryGiB),
    max: String(maxMemoryGiB),
    step: "1",
    value: String(config.vm.memoryMiB / 1024),
  });
  const disk = h("input", {
    type: "number",
    min: String(limits.minDiskGiB),
    max: String(limits.maxDiskGiB),
    step: "1",
    value: String(config.vm.diskGiB ?? 50),
  });
  const swap = h("input", {
    type: "number",
    min: String(limits.minSwapGiB),
    max: String(limits.maxSwapGiB),
    step: "1",
    value: String(config.vm.swapGiB ?? 16),
  });
  const syncSwapMax = () => {
    const diskGiB = Number(disk.value) || limits.minDiskGiB;
    swap.max = String(Math.max(0, Math.min(64, diskGiB - 8)));
  };
  disk.addEventListener("input", syncSwapMax);
  syncSwapMax();
  return h(
    "form",
    {
      class: "settings-form settings-section",
      onsubmit: (event: Event) => {
        event.preventDefault();
        const nextCpus = Number(cpus.value);
        const nextMemory = Number(memory.value) * 1024;
        const nextDisk = Number(disk.value);
        const nextSwap = Number(swap.value);
        void act(async () => {
          await putConfig({ vm: { ...config.vm, cpus: nextCpus, memoryMiB: nextMemory, diskGiB: nextDisk, swapGiB: nextSwap } });
          toast("已保存");
        });
      },
    },
    heading(
      "虚拟机资源",
      `CPU 可设 ${limits.minCpus}–${limits.maxCpus}，内存可设 ${minMemoryGiB}–${maxMemoryGiB} G，硬盘可设 ${limits.minDiskGiB}–${limits.maxDiskGiB} G，交换区可设 ${limits.minSwapGiB}–${limits.maxSwapGiB} G。内存是虚拟机可用上限，最多为本机内存的一半，本机按实际用量分配。硬盘只能扩大。交换区为 0 时关闭。保存后会自动重启虚拟机。`,
    ),
    field("CPU 核数", cpus),
    field("内存上限（G）", memory),
    field("硬盘大小（G）", disk),
    field("交换区大小（G）", swap),
  );
}

function sessionTab(status: Status): HTMLElement {
  const { config } = status;
  const mode = dropdown(
    config.switchMode,
    [
      ["ask", "弹框确认"],
      ["off", "不切换"],
    ],
    () => save(),
  );
  const save = () => void act(() => putConfig({ switchMode: mode.value }));
  const context = h("textarea", {
    class: "context-input",
    rows: 10,
    value: config.sessionContext ?? "",
    placeholder: "例如：始终用中文回复；不要自行启动前端或服务端，只保证编译通过。",
  });
  const order = [...(config.handoffOrder ?? AGENTS)];
  const move = (index: number, delta: number) => {
    const next = index + delta;
    if (next < 0 || next >= order.length) return;
    [order[index], order[next]] = [order[next], order[index]];
    void act(() => putConfig({ handoffOrder: order }));
  };
  return h(
    "div",
    {},
    h(
      "div",
      { class: "settings-form settings-section" },
      heading(
        "会话通用说明",
        "cagee 会自动告诉每个会话接入了哪些目录、各项目怎么编译安装。这里填写要额外告诉所有会话的内容。保存后对新开或重新接入的会话生效。",
      ),
      context,
    ),
    h(
      "div",
      { class: "settings-form settings-section" },
      field(
        "账号额度耗尽时",
        mode,
        "额度用完后会结束当前 CLI，并弹出确认框。默认按规则选好工具和账号；取消或没处理则停留在原会话，等原账号额度恢复后继续。确认改到其他会话时，原会话停止并留在列表，之后不会自动继续。",
      ),
    ),
    h(
      "div",
      { class: "settings-section" },
      heading("接力顺序", "同一工具的账号都用完后，按这个顺序往后找接手的工具；未登录、无额度、未安装或当前受限的工具会跳过。"),
      ...order.map((agent, index) => {
        const up = iconButton("up", "上移", () => move(index, -1));
        const down = iconButton("down", "下移", () => move(index, 1));
        up.disabled = index === 0;
        down.disabled = index === order.length - 1;
        return h(
          "div",
          { class: "handoff-row" },
          h("span", { textContent: `${index + 1}. ${agentName[agent]}` }),
          h("div", { class: "handoff-actions" }, up, down),
        );
      }),
    ),
  );
}

function moveProjectButton(dir: string): HTMLButtonElement {
  const node = button("移到分组", () => {
    const current = groupIdOfProject(syncProjectTree(state.status!.config.projectTree, state.status!.config.workspaces), dir);
    menu(
      node,
      projectGroupChoices().map((item) => ({
        label: item.label,
        checked: (item.id ?? "") === (current ?? ""),
        action: () => assignProjectGroup(dir, item.id),
      })),
      false,
      projectGroupChoices().length > 8,
    );
  });
  return node;
}

function projectTreeRows(nodes: ProjectTreeNode[], depth = 0): HTMLElement[] {
  return nodes.flatMap((node) => {
    if (node.type === "project") {
      return [
        h(
          "div",
          { class: depth ? `workspace nested-${depth}` : "workspace" },
          h("span", { textContent: node.alias ? `${node.alias}  ${node.path}` : node.path }),
          h(
            "div",
            { class: "workspace-actions" },
            button("修改别名", () => void renameProjectAlias(node.path)),
            moveProjectButton(node.path),
            button("移除", () => removeProject(node.path)),
          ),
        ),
      ];
    }
    return [
      h(
        "div",
        { class: depth ? `workspace nested-${depth}` : "workspace" },
        h("span", { textContent: node.name }),
        h(
          "div",
          { class: "workspace-actions" },
          depth < 2 && button("新建子分组", () => void createProjectGroup(node.id)),
          button("添加项目", () => void addProject(node.id)),
          button("重命名", () => void renameProjectGroupById(node.id, node.name)),
          button("解散", () => dissolveProjectGroup(node.id, node.name)),
        ),
      ),
      ...projectTreeRows(node.children, depth + 1),
    ];
  });
}

function projectsTab(status: Status): HTMLElement {
  const shareRoots = status.config.shareRoots ?? [];
  const tree = syncProjectTree(status.config.projectTree, status.config.workspaces);
  return h(
    "div",
    {},
    h(
      "div",
      { class: "settings-section" },
      heading(
        "共享根目录",
        "启动时挂进虚拟机。添加或移除后会自动重启一次。之后在根目录下新增项目无需重启。虚拟机可以读写根目录下的全部内容，包括未添加为项目的目录。",
      ),
      ...shareRoots.map((dir) => h("div", { class: "workspace" }, h("span", { textContent: dir }), button("移除", () => removeShareRoot(dir)))),
      shareRoots.length === 0 && h("p", { class: "muted", textContent: "还没有共享根目录。" }),
    ),
    h(
      "div",
      { class: "settings-section" },
      heading(
        "项目目录（与虚拟机共享）",
        "共享根目录下的项目添加后即可使用。根目录外的项目新增或移除后会自动重启虚拟机，正在运行的会话会中断。分组只整理左侧列表，最多嵌套两层，不会改变共享范围。项目可设置别名，只改显示名称，不改目录。",
      ),
      ...projectTreeRows(tree),
      status.config.workspaces.length === 0 && listProjectGroups(tree).length === 0 && h("p", { class: "muted", textContent: "还没有项目目录。" }),
    ),
  );
}

function dependenciesTab(status: Status): HTMLElement {
  const dependencies = status.config.dependencies ?? [];
  return h(
    "div",
    {},
    h(
      "div",
      { class: "settings-section" },
      heading(
        "基础依赖（映射进虚拟机）",
        "把本机 Maven、Gradle、JDK、npm 等缓存和 Android SDK 挂进虚拟机，供 Claude / Cursor / Codex 做类型检查和编译。不要添加含账号密钥的配置目录。添加或移除后会自动重启虚拟机。",
      ),
      ...dependencies.map((dir) => h("div", { class: "workspace" }, h("span", { textContent: dir }), button("移除", () => removeDependency(dir)))),
      dependencies.length === 0 && h("p", { class: "muted", textContent: "还没有依赖目录。" }),
    ),
  );
}

function vmTab(status: Status): HTMLElement {
  const ports = dropdown(status.config.forwardPorts ? "on" : "off", [
    ["on", "开启"],
    ["off", "关闭"],
  ], () => void act(() => putConfig({ forwardPorts: ports.value === "on" })));
  return h(
    "div",
    {},
    h(
      "div",
      { class: "settings-form settings-section" },
      field(
        "虚拟机端口映射到本机",
        ports,
        "虚拟机端口固定偏移 10000 后映射到本机回环地址；冲突则继续偏移。用本机浏览器打开这些地址时，页面引用的外部资源走本机网络，不经过检查网关。",
      ),
    ),
    vmResourcesCard(status),
  );
}

function settingsActions(tab: SettingsTab): HTMLElement[] {
  const actions: HTMLElement[] = [];
  if (tab === "claude" || tab === "cursor" || tab === "codex") actions.push(button("添加账号", () => openAddAccount(tab), { class: "primary" }));
  if (tab === "projects") {
    actions.push(button("添加共享根目录", () => void addShareRoot()));
    actions.push(button("新建分组", () => void createProjectGroup()));
    actions.push(button("添加项目目录", () => void addProject(), { class: "primary" }));
  }
  if (tab === "dependencies") {
    actions.push(button("添加依赖目录", () => void addDependency()));
    actions.push(button("添加本机常见缓存", () => void addCommonDependencies(), { class: "primary" }));
  }
  if (tab === "mcp") actions.push(button("添加 MCP 服务", () => openMcpForm(), { class: "primary" }));
  if (tab === "devices") {
    actions.push(
      button(
        "刷新设备列表",
        () => {
          loadBridgeInfo(true);
          loadEnvInfo(true);
        },
        { class: "primary" },
      ),
    );
  }
  if (tab === "network" || tab === "session" || tab === "quick" || tab === "vm") {
    actions.push(iconButton("save", "保存", () => saveCurrentSettings(tab)));
  }
  actions.push(iconButton("folder", "打开日志目录", () => void window.cage.showLogs()));
  return actions;
}

function saveCurrentSettings(tab: SettingsTab): void {
  if (tab === "network" || tab === "vm") {
    $("settings-body").querySelector("form")?.requestSubmit();
    return;
  }
  if (tab === "session") {
    const context = $("settings-body").querySelector<HTMLTextAreaElement>(".context-input");
    if (context) void act(() => putConfig({ sessionContext: context.value }));
    return;
  }
  if (tab === "quick" && state.status) saveQuickPrompt(state.status);
}

export function renderSettings(): void {
  const { status, settingsTab: tab } = state;
  const attention = mcpAttention(status);
  keyed($("settings-tabs"), [tab, attention], () =>
    tabs.map(([id, label]) =>
      button(
        id === "mcp" && attention ? `${label}（${attention}）` : label,
        () => {
          dismissDialog();
          show("settings", { settingsTab: id });
        },
        { class: id === tab ? "active" : "" },
      ),
    ),
  );
  keyed($("settings-tools"), tab, () => settingsActions(tab));
  if (!status) return;
  const body = $("settings-body");
  if (tab === "claude" || tab === "cursor" || tab === "codex") {
    // 账号列表单独刷新，避免轮询打断页面。
    keyed(body, tab, () => [accountsTab()]);
    const accounts = status.accounts.filter((a) => a.agent === tab);
    if ((tab === "claude" || tab === "codex") && isOpen() && !status.blocked?.[tab]) {
      for (const account of accounts) {
        if (account.loggedIn && !account.windows?.length && !account.usageAt && !account.usageError) refreshAccountUsage(account.id);
      }
    }
    const loggedIn = accounts.filter((account) => account.loggedIn).length;
    keyed(body.querySelector<HTMLElement>(".accounts-summary")!, [accounts.length, loggedIn], () => [
      h("strong", { textContent: "账号列表" }),
      h("span", {
        class: "muted",
        textContent: loggedIn === accounts.length ? `${loggedIn} 个已登录` : `${accounts.length} 个账号，${loggedIn} 个已登录`,
      }),
    ]);
    keyed(
      body.querySelector<HTMLElement>(".account-list")!,
      [accounts, isOpen(), [...usageRefreshing], Math.floor(Date.now() / 60_000), state.terminals, status.vm.install],
      () => (accounts.length ? accounts.map(accountCard) : [h("p", { class: "muted", textContent: `还没有 ${agentName[tab]} 账号` })]),
    );
    const usable = isOpen() && !status.blocked?.[tab] && agentInstalled(tab);
    keyed(body.querySelector<HTMLElement>(".notice")!, [usable, status.phase, status.message, status.targets?.[tab]?.detail, status.blocked, status.vm.running, status.vm.install], () => [
      loginNotice(tab, status),
    ]);
  } else if (tab === "network") {
    keyed(body, [tab, status.config.upstream, status.config.exitRule], () => [networkTab(status)]);
  } else if (tab === "session") {
    keyed(body, [tab, status.config.switchMode, status.config.handoffOrder, status.config.sessionContext], () => [sessionTab(status)]);
  } else if (tab === "quick") {
    loadModels(status.config.quickTasks.agent);
    keyed(body, [tab, ...quickTabStamp(status)], () => [quickTab(status)]);
  } else if (tab === "mcp") {
    keyed(body, [tab, status.mcp], () => [mcpTab(status)]);
  } else if (tab === "projects") {
    keyed(body, [tab, status.config.workspaces, status.config.shareRoots, status.config.projectTree], () => [projectsTab(status)]);
  } else if (tab === "dependencies") {
    keyed(body, [tab, status.config.dependencies], () => [dependenciesTab(status)]);
  } else if (tab === "devices") {
    loadBridgeInfo();
    if (status.config.hostBridge.hostBuild) {
      loadEnvInfo();
      loadModels(status.config.envAgent);
    }
    keyed(body, [tab, status.config.hostBridge, status.config.envAgent, status.config.envModel, status.vm.extras, bridgeInfo(), envInfo(), envModelsStamp(status.config.envAgent)], () => [
      devicesTab(status),
    ]);
  } else {
    keyed(body, [tab, status.config.forwardPorts, status.config.vm], () => [vmTab(status)]);
  }
}
