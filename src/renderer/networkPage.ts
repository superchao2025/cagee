// 网络检查页：整体状态与出口、各工具的目标域名、关键检查项和运行日志。
import {
  ArrowDownToLine,
  Cable,
  Check,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleCheck,
  CircleDashed,
  CircleQuestionMark,
  CircleX,
  ClipboardCheck,
  Copy,
  FolderOpen,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  ShieldX,
  SlidersHorizontal,
  Unplug,
  UserPlus,
  Users,
  type IconNode,
} from "lucide";
import type { State } from "../core/checks/exitPolicy";
import type { Check as CheckItem } from "../core/checks/report";
import type { Status } from "../core/daemon";
import { AGENTS } from "../core/gateway/agents";
import { $, askConfirm, h, infoButton, keyed, menu, toast, type MenuItem } from "./dom";
import { lucide, lucideButton } from "./lucideIcon";
import {
  agoText,
  checkInfo,
  countChecks,
  countryName,
  evidenceOf,
  filterLogs,
  groupChecks,
  hostExit,
  isBusy,
  nextText,
  overview,
  parseLog,
  placeOf,
  reportText,
  ruleText,
  splitMatch,
  stateName,
  toneOf,
  toolView,
  upstreamText,
  type CheckFix,
  type LogLine,
  type Tone,
  type ToolView,
} from "./networkModel";
import { button, card, chip, danger, empty, emptyLine, errorText, moreButton, progress, searchBox, segmented, spinner, toolGlyph, type Child, type Picker } from "./settingsUi";
import { speed } from "./statusBar";
import { agentName, changed, phaseName, post, refresh, show, showAccounts, showSettings, state } from "./store";

const stateIcon: Record<State, IconNode> = { passed: CircleCheck, failed: CircleX, unknown: CircleQuestionMark };
const chipTone: Record<Tone, string> = { ok: "on", warn: "warn", bad: "bad", busy: "", idle: "" };

const mark = (icon: IconNode, tone: Tone): HTMLElement => h("span", { class: `net-mark ${tone}` }, lucide(icon));
const fill = (node: HTMLElement, ...children: Child[]) => node.replaceChildren(...children.filter((child): child is Node | string => !!child));

/** 记下可聚焦控件的名字，重绘后把焦点还回去。 */
function keep<T extends HTMLElement>(node: T, key: string): T {
  node.dataset.focus = key;
  return node;
}

function redraw(node: HTMLElement, key: unknown, build: () => Child[]): void {
  keyed(node, key, () => {
    const active = document.activeElement as HTMLElement | null;
    const focus = active && node.contains(active) ? active.dataset.focus : undefined;
    if (focus) {
      queueMicrotask(() => [...node.querySelectorAll<HTMLElement>("[data-focus]")].find((item) => item.dataset.focus === focus)?.focus({ preventScroll: true }));
    }
    return build();
  });
}

/** 选中了文字时不弹菜单，留给 ⌘C 复制所选内容。 */
function contextMenu<T extends HTMLElement>(node: T, items: () => MenuItem[]): T {
  node.addEventListener("contextmenu", (event) => {
    if (getSelection()?.toString()) return;
    event.preventDefault();
    menu(node, items(), false, false, { x: event.clientX, y: event.clientY });
  });
  return node;
}

// ---------- 操作 ----------

type Route = "/up" | "/check" | "/pause" | "/down" | "/vm/restart";
const pending = new Set<Route>();

const stopping = () => pending.has("/down") || pending.has("/vm/restart");
const working = (status: Status) => isBusy(status.phase) || pending.has("/up") || pending.has("/check") || stopping();
const canCheck = (status: Status) => !working(status) && status.channel?.state !== "lost" && (status.phase === "ready" || status.phase === "blocked");

async function run(route: Route, done?: (status: Status) => string): Promise<void> {
  if (pending.has(route)) return;
  pending.add(route);
  changed();
  setTimeout(() => void refresh(), 300);
  try {
    const result = await post<Status>(route);
    const text = done?.(result);
    if (text) toast(text);
  } catch (err) {
    toast(errorText(err));
  } finally {
    pending.delete(route);
    await refresh();
  }
}

const outcome = (status: Status): string =>
  status.phase === "ready" ? "检查通过，外网已放行" : status.phase === "blocked" ? "检查未通过，网络保持阻断" : "";

async function recheck(): Promise<void> {
  const status = state.status;
  if (!status || !canCheck(status)) return;
  const busy = state.terminals.filter((item) => item.running && item.busy).length;
  if (status.gate.mode === "open" && busy) {
    const ok = await askConfirm("重新检查网络", [`有 ${busy} 个会话正在执行。`, "完整检查会先断开现有连接，通过后再放行。"], "重新检查");
    if (!ok) return;
  }
  await run(status.vm.running ? "/check" : "/up", outcome);
}

async function restart(): Promise<void> {
  if (await askConfirm("重启虚拟机", ["正在运行的会话会中断，重启后自动重新检查网络。"], "重启")) await run("/vm/restart");
}

async function shutdown(): Promise<void> {
  if (await askConfirm("关闭虚拟机", ["会断开网络并结束所有会话，之后需要重新启动环境。"], "关闭虚拟机")) await run("/down");
}

async function retryInstall(): Promise<void> {
  // 配置有待生效的改动时，/up 会顺带重启虚拟机。
  if (state.status?.vm.needsRestart && !(await askConfirm("安装工具", ["虚拟机配置有改动，需要先重启虚拟机，正在运行的会话会中断。"], "重启并安装"))) return;
  await run("/up");
}

const openRules = () => showSettings("network", "rule");

function copy(text: string, message: string, from?: HTMLElement): void {
  void window.cagemate.files.copyText(text).then(
    () => {
      toast(message);
      if (!from) return;
      from.replaceChildren(lucide(Check));
      from.classList.add("copied");
      setTimeout(() => {
        from.replaceChildren(lucide(Copy));
        from.classList.remove("copied");
      }, 1_500);
    },
    (err: Error) => toast(errorText(err)),
  );
}

function copyButton(text: string, label: string): HTMLButtonElement {
  const node = lucideButton(Copy, label, () => copy(text, `已复制 ${text}`, node));
  node.classList.add("net-copy");
  return keep(node, `copy:${text}`);
}

function recheckButton(status: Status, options: { small?: boolean; primary?: boolean } = {}): HTMLButtonElement {
  const checking = status.phase === "checking" || pending.has("/check");
  const node = button(checking ? "检查中…" : status.vm.running ? "重新检查" : "立即重试", () => void recheck(), {
    ...options,
    icon: RefreshCw,
    disabled: !canCheck(status),
    title: status.gate.mode === "open" ? "重新执行全部检查，期间会短暂断开连接" : "立即重新执行全部检查",
  });
  if (checking) node.classList.add("net-spinning");
  return node;
}

function headActions(status: Status): Child[] {
  const { phase } = status;
  const idle = phase === "stopped" || phase === "paused";
  const alive = phase !== "stopped" || status.vm.running;
  const items = (): MenuItem[] => {
    const now = state.status ?? status;
    return [
      { label: "网络设置", action: () => showSettings("network") },
      { label: "复制检查报告", disabled: !now.report, action: () => copy(reportText(state.status ?? now), "已复制检查报告") },
      { label: "重启虚拟机", disabled: !now.vm.running || stopping(), action: () => void restart() },
      { ...danger("关闭虚拟机", () => void shutdown()), disabled: !alive || pending.has("/down") },
    ];
  };
  const more = keep(moreButton(items), "more");
  more.classList.add("net-more");
  if (pending.has("/down") || (phase === "stopped" && status.message === "正在关闭虚拟机")) return [button("正在关闭…", () => undefined, { disabled: true }), more];
  if (idle) {
    const label = pending.has("/up") ? "处理中…" : phase === "paused" ? "恢复网络" : "启动环境";
    return [keep(button(label, () => void run("/up"), { primary: true, icon: Play, disabled: pending.has("/up") }), "up"), more];
  }
  return [
    keep(button("暂停网络", () => void run("/pause"), { icon: Pause, disabled: pending.has("/pause"), title: "断开外网，虚拟机保持运行" }), "pause"),
    keep(recheckButton(status, { primary: phase === "blocked" && status.channel?.state !== "lost" }), "check"),
    more,
  ];
}

// ---------- 骨架 ----------

interface Ui {
  root: HTMLElement;
  hero: HTMLElement;
  exit: HTMLElement;
  rule: HTMLElement;
  checked: HTMLElement;
  next: HTMLElement;
  latency: HTMLElement;
  traffic: HTMLElement;
  bridges: HTMLElement;
  toolsNote: HTMLElement;
  tools: HTMLElement;
  checks: HTMLElement;
  checksNote: HTMLElement;
  checksTools: HTMLElement;
  filter: Picker<"all" | "issues">;
  expandAll: HTMLButtonElement;
  list: HTMLElement;
  logs: HTMLElement;
  logToggle: HTMLButtonElement;
  logNote: HTMLElement;
  logTools: HTMLElement;
  logSearch: HTMLInputElement;
  logFilter: Picker<"all" | "issues">;
  logSize: HTMLButtonElement;
  logBody: HTMLElement;
  logList: HTMLElement;
  logJump: HTMLButtonElement;
}

let ui: Ui | undefined;

const metric = (label: string, ...body: Child[]) => h("div", { class: "net-metric" }, h("div", { class: "net-metric-label", textContent: label }), ...body);
const value = () => h("div", { class: "net-metric-value" });
const sub = () => h("div", { class: "net-metric-sub" });
const note = () => h("span", { class: "set-note" });

function sectionHead(title: string, info: string, ...rest: Child[]): HTMLElement {
  return h("div", { class: "set-section-head net-head" }, h("h3", { textContent: title }), infoButton(title, info), ...rest);
}

function ensure(): Ui {
  if (ui) return ui;
  const hero = h("div", { class: "net-hero" });
  const exit = h("div", { class: "net-metric" });
  const rule = h("button", { type: "button", class: "net-metric net-metric-link", title: "修改出口规则", onclick: openRules });
  const checked = value();
  const next = sub();
  const latency = value();
  const traffic = sub();
  const bridges = h("div", { class: "net-bridges" });

  const toolsNote = note();
  const tools = h("div", { class: "net-tools" });

  const checksNote = note();
  const filter = segmented<"all" | "issues">("all", [{ value: "all", label: "全部" }, { value: "issues", label: "异常" }], (picked) => {
    onlyIssues = picked === "issues";
    changed();
  });
  const expandAll = button("全部展开", toggleAll, { small: true, icon: ChevronsUpDown });
  expandAll.classList.add("set-link");
  const checksTools = h("div", { class: "set-controls" }, filter.node, expandAll);
  const list = h("div");
  const checks = h(
    "section",
    { class: "set-section net-checks" },
    sectionHead("关键检查", "这些检查全部通过后才放行外网，任何一项未通过或无法验证都会阻断整个网络。放行后持续自动复核。", checksNote, h("span", { class: "spacer" }), checksTools),
    list,
  );

  const logNote = note();
  const logToggle = h(
    "button",
    { type: "button", class: "net-log-toggle", onclick: () => setLogsOpen(!logsOpen) },
    lucide(ChevronRight),
    h("strong", { textContent: "运行日志" }),
    logNote,
  );
  const search = searchBox("搜索日志（⌘F）", "", (query) => {
    logQuery = query;
    paintLogs(true);
  });
  const logFilter = segmented<"all" | "issues">("all", [{ value: "all", label: "全部" }, { value: "issues", label: "异常" }], (picked) => {
    logIssues = picked === "issues";
    paintLogs(true);
  });
  const logSize = lucideButton(Maximize2, "放大日志", () => {
    logsTall = !logsTall;
    paintLogFrame();
    if (follow) logList.scrollTop = logList.scrollHeight;
  });
  const logTools = h(
    "div",
    { class: "set-controls" },
    search,
    logFilter.node,
    lucideButton(Copy, "复制当前日志", () => {
      const shown = filterLogs(logLines, logQuery, logIssues);
      if (shown.length) copy(shown.map((line) => line.raw).join("\n"), `已复制 ${shown.length} 条日志`);
      else toast("没有可复制的日志");
    }),
    lucideButton(FolderOpen, "打开日志目录", () => void window.cagemate.showLogs()),
    logSize,
  );
  const logList = h("div", { class: "net-log-list", tabIndex: 0 });
  const logJump = button("回到最新", () => {
    follow = true;
    logList.scrollTo({ top: logList.scrollHeight, behavior: "smooth" });
  }, { small: true, icon: ArrowDownToLine });
  logJump.classList.add("net-log-jump");
  logJump.hidden = true;
  logList.addEventListener("scroll", () => {
    follow = logList.scrollHeight - logList.scrollTop - logList.clientHeight < 24;
    logJump.hidden = follow;
  });
  // 并排时日志跟着左侧检查列表变高变矮，停在底部的继续停在底部。
  new ResizeObserver(() => {
    if (follow && logList.clientHeight) logList.scrollTop = logList.scrollHeight;
  }).observe(logList);
  const logBody = h("div", { class: "set-card net-log-body" }, logList, logJump);
  const logs = h("section", { class: "set-section net-logs" }, h("div", { class: "set-section-head net-head" }, logToggle, h("span", { class: "spacer" }), logTools), logBody);

  const root = h(
    "div",
    { class: "set-page net-page" },
    card(hero, h("div", { class: "net-metrics" }, exit, rule, metric("最近检查", checked, next), metric("连接", latency, traffic)), bridges),
    h(
      "section",
      { class: "set-section" },
      sectionHead(
        "工具连接",
        "已添加账号的工具会单独核对这些域名看到的出口。某个工具没通过时只限制它自己，其他工具照常使用。没有账号的工具不检查。",
        toolsNote,
      ),
      tools,
    ),
    h("div", { class: "net-lower" }, checks, logs),
  );

  ui = {
    root, hero, exit, rule, checked, next, latency, traffic, bridges, toolsNote, tools,
    checks, checksNote, checksTools, filter, expandAll, list,
    logs, logToggle, logNote, logTools, logSearch: search.querySelector("input")!, logFilter, logSize, logBody, logList, logJump,
  };
  paintLogFrame();
  return ui;
}

// ---------- 概览 ----------

const heroIcon: Record<Tone, IconNode> = { ok: ShieldCheck, warn: ShieldAlert, bad: ShieldX, busy: LoaderCircle, idle: ShieldOff };

function hero(status: Status): Child[] {
  const view = overview(status);
  const lost = status.channel?.state === "lost" && status.channel.action !== "restart";
  const base = status.vm.install?.base;
  const installing = status.phase === "installing" && base?.state === "installing";
  const counts = countChecks(status.report);
  const bar =
    status.report && !isBusy(status.phase) && status.channel?.state !== "lost"
      ? h(
          "div",
          { class: "net-score" },
          h("div", { class: "net-score-text" }, h("strong", { textContent: `${counts.passed}/${counts.total}` }), " 项通过"),
          h(
            "div",
            { class: "net-score-bar" },
            ...groupChecks(status.report.checks)
              .flatMap((group) => group.checks)
              .map((check) =>
                keep(
                  h("button", { type: "button", class: toneOf[check.state], title: `${check.title}：${stateName[check.state]}`, ariaLabel: `${check.title}：${stateName[check.state]}`, onclick: () => reveal(check.id) }),
                  `score:${check.id}`,
                ),
              ),
          ),
        )
      : false;
  return [
    h(
      "div",
      { class: `net-hero-row ${view.tone}` },
      h("span", { class: "net-hero-icon" }, lucide(heroIcon[view.tone])),
      h(
        "div",
        { class: "net-hero-text", role: "status" },
        h("h2", { textContent: view.title }),
        h("p", { textContent: installing && base.progress != null ? `${view.desc}（${Math.round(base.progress)}%）` : view.desc }),
      ),
      lost && keep(button("立即重启", () => void run("/vm/restart"), { primary: true, icon: RotateCcw, disabled: stopping() }), "restart"),
      view.fromChecks && keep(button("查看问题", () => reveal(), { small: true }), "issues"),
      bar,
    ),
    view.tone === "busy" && progress(installing ? base.progress : null),
  ];
}

function exitMetric(status: Status): Child[] {
  const { exit } = status;
  return [
    h("div", { class: "net-metric-label", textContent: exit && status.gate.mode !== "open" ? "上次出口 IP" : "出口 IP" }),
    exit ? h("div", { class: "net-metric-value net-mono" }, h("span", { class: "net-select", textContent: exit.ip }), copyButton(exit.ip, "复制出口 IP")) : h("div", { class: "net-metric-value", textContent: "—" }),
    h("div", { class: "net-metric-sub", textContent: exit ? placeOf(exit.location) : "检查后显示", title: exit ? `${placeOf(exit.location)}\n定位来源：${exit.location.source}` : "" }),
  ];
}

function ruleMetric(status: Status): Child[] {
  const rule = ruleText(status.config.exitRule);
  const upstream = upstreamText(status.config.upstream);
  return [
    h("span", { class: "net-metric-label" }, "出口规则", lucide(SlidersHorizontal)),
    h("span", { class: "net-metric-value", textContent: rule, title: rule }),
    h("span", { class: "net-metric-sub", textContent: upstream, title: upstream }),
  ];
}

const clock = (at: number | null) => (at ? new Date(at).toLocaleTimeString("zh-CN", { hour12: false }) : "—");

function setText(node: HTMLElement, text: string, title = ""): void {
  if (node.textContent !== text) node.textContent = text;
  if (node.title !== title) node.title = title;
}

function paintLive(status: Status): void {
  const page = ensure();
  const now = Date.now();
  setText(page.checked, agoText(status.lastCheckAt, now), `上次检查 ${clock(status.lastCheckAt)}`);
  setText(page.next, nextText(status, now), `下次检查 ${clock(status.nextCheckAt)}`);
  const open = status.gate.mode === "open";
  setText(page.latency, open && status.latency != null ? `${status.latency} ms` : "—", "最近一次建立连接的耗时");
  setText(page.traffic, open ? `${status.gate.connections} 个连接 · ↓ ${speed(state.rate.down)} ↑ ${speed(state.rate.up)}` : "未放行", open ? `下行 ${speed(state.rate.down)}，上行 ${speed(state.rate.up)}` : "");
}

function bridgeList(status: Status): { label: string; open: () => void }[] {
  const { adb, ios, docker, hostBuild } = status.config.hostBridge;
  return [
    adb && { label: "Android 设备", open: () => showSettings("devices", "android") },
    ios && { label: "iOS 模拟器", open: () => showSettings("devices", "ios") },
    docker && { label: "Docker", open: () => showSettings("devices", "docker") },
    hostBuild && { label: "在 Mac 上编译和安装", open: () => showSettings("build", "host") },
  ].filter((item): item is { label: string; open: () => void } => !!item);
}

function bridgeStrip(items: ReturnType<typeof bridgeList>): Child[] {
  if (!items.length) return [];
  return [
    lucide(Cable),
    h("span", { textContent: "直连本机网络的通道" }),
    ...items.map((item) => keep(h("button", { type: "button", class: "net-bridge", textContent: item.label, title: `管理${item.label}`, onclick: item.open }), `bridge:${item.label}`)),
    h("span", { class: "net-bridges-note", textContent: "不经过检查网关，不受出口规则限制" }),
  ];
}

// ---------- 工具 ----------

function hostRow(item: ToolView["hosts"][number], stale: boolean): HTMLElement {
  const exit = hostExit(item);
  const waiting = item.detail === "尚未检查";
  const tone = waiting ? "idle" : toneOf[item.state];
  const text = `${item.host} ${item.detail}`;
  const row = h(
    "li",
    { class: `net-host ${tone}`, title: `${item.host}\n${stateName[item.state]}：${item.detail}` },
    mark(waiting ? CircleDashed : stateIcon[item.state], stale && tone !== "idle" ? "idle" : tone),
    h("span", { class: "net-host-name", textContent: item.host }),
    exit
      ? h("span", { class: "net-host-exit" }, h("span", { class: "net-mono", textContent: exit.ip }), h("span", { class: "net-country", textContent: exit.country, title: countryName(exit.country) }))
      : h("span", { class: "net-host-detail", textContent: item.detail }),
  );
  return contextMenu(row, () => [
    { label: "复制域名", action: () => copy(item.host, `已复制 ${item.host}`) },
    ...(exit ? [{ label: "复制出口 IP", action: () => copy(exit.ip, `已复制 ${exit.ip}`) }] : []),
    { label: "复制检查结果", action: () => copy(text, "已复制检查结果") },
  ]);
}

function toolCard(status: Status, view: ToolView): HTMLElement {
  const { agent, install } = view;
  const stale = status.phase !== "ready" && status.phase !== "blocked";
  const manage = keep(lucideButton(Users, `管理 ${agentName[agent]} 账号`, () => showAccounts(agent)), `accounts:${agent}`);
  const head = h(
    "div",
    { class: "net-tool-head" },
    toolGlyph(agent),
    h("div", { class: "net-tool-title" }, h("strong", { textContent: agentName[agent] }), h("span", { textContent: view.sub, title: view.sub })),
    view.tone === "busy" ? h("span", { class: "chip net-chip-busy" }, spinner(), view.label) : chip(view.label, chipTone[view.tone]),
    !view.noAccount && manage,
  );
  if (view.noAccount) {
    return h(
      "div",
      { class: "set-card net-tool off" },
      head,
      h("div", { class: "net-tool-empty" }, keep(button("添加账号", () => showAccounts(agent), { small: true, icon: UserPlus }), `add:${agent}`)),
    );
  }
  const actions: Child[] = [
    view.fix === "settings" && keep(button("修改规则", openRules, { small: true }), `rules:${agent}`),
    (view.fix === "check" || view.fix === "settings") && canCheck(status) && keep(recheckButton(status, { small: true }), `check:${agent}`),
    view.fix === "install" && keep(button(install?.state === "failed" ? "重试安装" : "开始安装", () => void retryInstall(), { small: true, disabled: working(status) }), `install:${agent}`),
  ];
  return h(
    "div",
    { class: `set-card net-tool ${view.tone}` },
    head,
    h("ul", { class: "net-hosts" }, ...view.hosts.map((item) => hostRow(item, stale))),
    install &&
      h(
        "div",
        { class: `net-tool-note ${install.state === "failed" ? "bad" : ""}` },
        h("div", { textContent: install.message || "等待安装" }),
        install.state === "installing" && progress(install.progress),
      ),
    view.hint && h("div", { class: `net-tool-note ${view.tone}`, textContent: view.hint }),
    actions.some(Boolean) && h("div", { class: "net-tool-foot" }, ...actions),
  );
}

// ---------- 检查项 ----------

let onlyIssues = false;
/** 用户手动开合过的项；没动过的，有问题时展开。 */
const expanded = new Map<string, boolean>();
const isExpanded = (check: CheckItem) => expanded.get(check.id) ?? check.state !== "passed";

function visibleChecks(): CheckItem[] {
  return groupChecks(state.status?.report?.checks ?? [], onlyIssues).flatMap((group) => group.checks);
}

function toggleAll(): void {
  const checks = visibleChecks();
  const open = !checks.every(isExpanded);
  for (const check of checks) expanded.set(check.id, open);
  changed();
}

export function revealCheck(id?: string): void {
  reveal(id);
}

function reveal(id?: string): void {
  const page = ensure();
  const check = id ? state.status?.report?.checks.find((item) => item.id === id) : visibleIssues()[0];
  if (!check) return;
  if (check.state === "passed") {
    onlyIssues = false;
    page.filter.set("all");
  }
  expanded.set(check.id, true);
  changed();
  const target = page.list.querySelector<HTMLElement>(`[data-check="${check.id}"]`);
  if (!target) return;
  target.scrollIntoView({ block: "center", behavior: "smooth" });
  target.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  target.classList.remove("flash");
  void target.offsetWidth;
  target.classList.add("flash");
  target.addEventListener("animationend", () => target.classList.remove("flash"), { once: true });
}

const visibleIssues = () => groupChecks(state.status?.report?.checks ?? [], true).flatMap((group) => group.checks);

function fixButton(status: Status, fix: CheckFix, id: string): HTMLElement | false {
  const key = `${fix}:${id}`;
  if (fix === "settings") return keep(button("网络设置", () => showSettings("network", id === "proxy_transport" ? "upstream" : "rule"), { small: true, icon: SlidersHorizontal }), key);
  if (fix === "projects") return keep(button("管理共享目录", () => showSettings("projects", "list"), { small: true }), key);
  if (fix === "restart") return status.vm.running && keep(button("重启虚拟机", () => void restart(), { small: true, icon: RotateCcw, disabled: stopping() }), key);
  return canCheck(status) && keep(recheckButton(status, { small: true }), key);
}

function checkRow(status: Status, check: CheckItem): HTMLElement {
  const open = isExpanded(check);
  const issue = check.state !== "passed";
  const evidence = evidenceOf(check);
  const info = checkInfo[check.id];
  const head = keep(
    h(
      "button",
      {
        type: "button",
        class: "net-check-head",
        onclick: () => {
          expanded.set(check.id, !open);
          changed();
        },
      },
      mark(stateIcon[check.state], toneOf[check.state]),
      h("span", { class: "net-check-title", textContent: check.title }),
      issue ? chip(stateName[check.state], chipTone[toneOf[check.state]]) : h("span", { class: "net-check-summary", textContent: open ? "" : evidence.summary }),
      h("span", { class: "net-twist" }, lucide(ChevronRight)),
    ),
    `row:${check.id}`,
  );
  head.setAttribute("aria-expanded", String(open));
  const text = `${check.title}：${check.evidence}`;
  const node = h("div", { class: `net-check ${toneOf[check.state]}${open ? " open" : ""}` }, head);
  node.dataset.check = check.id;
  if (open) {
    node.append(
      h(
        "div",
        { class: "net-check-body" },
        info && h("p", { class: "net-check-about", textContent: info.about }),
        h(
          "div",
          { class: "net-evidence" },
          h(
            "div",
            { class: "net-evidence-rows" },
            evidence.shares.length > 0 &&
              h(
                "div",
                { class: "net-evidence-row" },
                h("span", { class: "net-evidence-label", textContent: "挂载" }),
                h("span", { class: "net-shares" }, ...evidence.shares.map((share) => h("span", { class: "net-share", textContent: share.tag, title: share.title }))),
              ),
            ...evidence.rows.map((row) =>
              h("div", { class: "net-evidence-row" }, row.label && h("span", { class: "net-evidence-label", textContent: row.label }), h("span", { textContent: row.text })),
            ),
          ),
          keep(lucideButton(Copy, "复制这项结果", () => copy(text, "已复制检查结果")), `copyrow:${check.id}`),
        ),
        issue &&
          h(
            "div",
            { class: "net-remedy" },
            h("span", { class: "net-remedy-text" }, h("strong", { textContent: "建议 " }), check.remedy),
            ...(info?.fixes ?? ["check" as CheckFix]).map((fix) => fixButton(status, fix, check.id)),
          ),
      ),
    );
  }
  return contextMenu(node, () => [
    { label: "复制这项结果", action: () => copy(text, "已复制检查结果") },
    { label: "复制完整报告", action: () => copy(reportText(state.status ?? status), "已复制检查报告") },
  ]);
}

function checkList(status: Status): Child[] {
  if (status.channel?.state === "lost") return [card(empty(Unplug, "暂时无法检查", "虚拟机连接中断，重启恢复后会重新检查"))];
  if (!status.report) {
    if (isBusy(status.phase)) return [card(empty(ClipboardCheck, "等待检查结果", "检查完成后在这里显示每一项的结果"))];
    return [
      card(
        empty(
          ClipboardCheck,
          "尚未检查",
          "启动环境后自动执行 11 项关键检查",
          status.phase === "stopped" ? button("启动环境", () => void run("/up"), { primary: true, icon: Play, disabled: pending.has("/up") }) : undefined,
        ),
      ),
    ];
  }
  const groups = groupChecks(status.report.checks, onlyIssues);
  const stale = status.phase !== "ready" && status.phase !== "blocked";
  const box = card(...groups.flatMap((group) => [h("div", { class: "net-group", textContent: group.title }), ...group.checks.map((check) => checkRow(status, check))]));
  box.classList.add("net-list");
  if (stale) box.classList.add("stale");
  return [box];
}

function paintChecks(status: Status): void {
  const page = ensure();
  const counts = countChecks(status.report);
  const issues = counts.failed + counts.unknown;
  const shown = !!status.report && status.channel?.state !== "lost";
  // 问题都解决后回到全部。
  if (!issues && onlyIssues) {
    onlyIssues = false;
    page.filter.set("all");
  }
  page.checksTools.hidden = !shown;
  page.filter.node.hidden = !issues;
  setText(page.filter.node.lastElementChild!.lastElementChild as HTMLElement, `异常 ${issues}`);
  const allOpen = shown && visibleChecks().every(isExpanded);
  keyed(page.expandAll, allOpen, () => [lucide(allOpen ? ChevronsDownUp : ChevronsUpDown), h("span", { textContent: allOpen ? "全部收起" : "全部展开" })]);
  const stale = status.phase !== "ready" && status.phase !== "blocked";
  setText(page.checksNote, !shown ? "" : stale ? `${clock(status.report!.createdAt)} 的结果` : `${counts.passed} / ${counts.total} 通过`);
  redraw(page.list, [status.report, onlyIssues, [...expanded], status.phase, status.vm.running, status.channel?.state, [...pending]], () => checkList(status));
}

// ---------- 日志 ----------

const LOGS_KEY = "networkLogsClosed";
let logsOpen = localStorage.getItem(LOGS_KEY) !== "1";
let logsTall = false;
let logQuery = "";
let logIssues = false;
let follow = true;
let logLines: LogLine[] = [];
let logStamp = "";

function setLogsOpen(open: boolean): void {
  logsOpen = open;
  localStorage.setItem(LOGS_KEY, open ? "0" : "1");
  paintLogFrame();
  if (open) paintLogs(true);
}

function paintLogFrame(): void {
  const page = ensure();
  page.logToggle.setAttribute("aria-expanded", String(logsOpen));
  page.logBody.hidden = page.logTools.hidden = !logsOpen;
  page.logList.classList.toggle("tall", logsTall);
  page.logSize.replaceChildren(lucide(logsTall ? Minimize2 : Maximize2));
  page.logSize.title = logsTall ? "缩小日志" : "放大日志";
  page.logSize.setAttribute("aria-label", page.logSize.title);
  paintLogNote();
}

function paintLogNote(): void {
  const page = ensure();
  const last = logLines.at(-1);
  const issues = logLines.filter((line) => line.issue).length;
  setText(page.logNote, logsOpen || !last ? `${logLines.length} 条` : `${last.time} ${last.text}`);
  setText(page.logFilter.node.lastElementChild!.lastElementChild as HTMLElement, issues ? `异常 ${issues}` : "异常");
}

function logRow(line: LogLine, today: string): HTMLElement {
  const parts = splitMatch(line.text, logQuery).map((part, index) => (index % 2 ? h("mark", { textContent: part }) : part));
  return h(
    "div",
    { class: `net-log ${line.tone}` },
    h("span", { class: "net-log-time", textContent: line.date && line.date !== today ? `${line.date.slice(5)} ${line.time}` : line.time, title: line.raw.slice(0, 23) }),
    h("span", { class: "net-log-text" }, ...parts),
  );
}

function paintLogs(reset = false): void {
  const page = ensure();
  paintLogNote();
  if (!logsOpen) return;
  const shown = filterLogs(logLines, logQuery, logIssues);
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const top = page.logList.scrollTop;
  fill(page.logList, ...(shown.length ? shown.map((line) => logRow(line, today)) : [emptyLine(logLines.length ? "没有符合条件的日志" : "还没有日志")]));
  if (reset) follow = true;
  page.logList.scrollTop = follow ? page.logList.scrollHeight : top;
  page.logJump.hidden = follow;
}

addEventListener("keydown", (event) => {
  if (state.view !== "network" || !ui || !event.metaKey || event.shiftKey || event.altKey || event.key.toLowerCase() !== "f" || document.querySelector(".dialog")) return;
  event.preventDefault();
  if (!logsOpen) setLogsOpen(true);
  ui.logs.scrollIntoView({ block: "nearest", behavior: "smooth" });
  ui.logSearch.focus({ preventScroll: true });
  ui.logSearch.select();
});

// ---------- 入口 ----------

let headStamp = "";
let headFirst: ChildNode | null = null;

function paintHead(status: Status | undefined): void {
  const tools = $("page-tools");
  const stamp = JSON.stringify(status ? [status.phase, status.message === "正在关闭虚拟机", status.vm.running, status.gate.mode, status.channel?.state, [...pending]] : null);
  // 虚拟机页共用这块区域，切回来时要重画。
  if (stamp === headStamp && tools.firstChild === headFirst) return;
  headStamp = stamp;
  fill(tools, ...(status ? headActions(status) : []));
  headFirst = tools.firstChild;
}

export function renderNetwork(): void {
  const { status } = state;
  paintHead(status);
  const host = $("network");
  if (!status) {
    keyed(host, "offline", () => [h("div", { class: "set-page net-page" }, card(empty(Unplug, "守护进程未连接", "连接恢复后这里会自动显示")))]);
    return;
  }
  const page = ensure();
  const attached = page.root.parentElement === host;
  keyed(host, "online", () => [page.root]);

  const { phase, gate } = status;
  const busy = [...pending];
  redraw(page.hero, [phase, status.message, gate.reason, gate.suspended, status.blocked, status.channel, status.report, phase === "installing" && status.vm.install?.base, busy], () => hero(status));
  redraw(page.exit, [status.exit, gate.mode === "open"], () => exitMetric(status));
  keyed(page.rule, [status.config.exitRule, status.config.upstream], () => ruleMetric(status));
  paintLive(status);
  const bridges = bridgeList(status);
  page.bridges.hidden = !bridges.length;
  redraw(page.bridges, bridges.map((item) => item.label), () => bridgeStrip(bridges));

  const views = AGENTS.map((agent) => toolView(status, agent));
  const owned = views.filter((view) => !view.noAccount);
  setText(page.toolsNote, !owned.length ? "还没有添加账号" : phase === "ready" ? `${owned.filter((view) => view.tone === "ok").length} / ${owned.length} 可用` : phaseName[phase]);
  redraw(page.tools, [views, phase, canCheck(status), working(status)], () => views.map((view) => toolCard(status, view)));

  paintChecks(status);

  const stamp = JSON.stringify(status.logs);
  if (stamp !== logStamp) {
    logStamp = stamp;
    logLines = status.logs.map(parseLog);
    paintLogs();
  } else if (!attached) paintLogs();
}
