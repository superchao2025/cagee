// 虚拟机页：实时查看 CPU、内存、磁盘、网络流量和进程，并可结束 cage 用户的进程。
import type { HostVmStats, VmProcess } from "../core/daemon";
import { $, h, heading, icon, menu, toast } from "./dom";
import { speed } from "./statusBar";
import { agentName, agentTag, displaySessionTitle, openSession, resumeEndedSession, show, start, state } from "./store";
import {
  buildProcForest,
  flattenProcForest,
  findProcNode,
  isSessionRoot,
  openMatchingBranches,
  sortProcForest,
  subtreePids,
  withAncestors,
  type ProcTreeNode,
  type ProcTreeRow,
} from "./vmTree";

type Filter = "all" | "session" | "browser" | "system";
type SortKey = "name" | "session" | "pid" | "user" | "cpu" | "rssBytes" | "elapsedSec";

const POLL_MS = 2_000;
const HISTORY = 60;
const FILTERS: [Filter, string][] = [
  ["all", "全部"],
  ["session", "会话"],
  ["browser", "浏览器"],
  ["system", "系统"],
];
const COLUMNS: [SortKey, string][] = [
  ["name", "名称"],
  ["session", "关联会话"],
  ["pid", "PID"],
  ["user", "用户"],
  ["cpu", "CPU"],
  ["rssBytes", "内存"],
  ["elapsedSec", "时长"],
];

const ui = {
  paused: false,
  query: "",
  filter: "all" as Filter,
  sortKey: "cpu" as SortKey,
  sortDir: -1,
  expanded: new Set<number>(),
  openTrees: new Set<number>(),
  hover: false,
  frozen: new Map<number, number[]>(),
  historyCpu: [] as number[],
  historyMem: [] as number[],
  stats: undefined as HostVmStats | undefined,
  error: "",
  stale: false,
  loading: false,
};

let timer = 0;
let inflight = false;
let built = false;

export function bytes(value: number): string {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${Math.round(value)} B`;
}

function pct(used: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, (used / total) * 100));
}

function tone(value: number): string {
  if (value >= 95) return "danger";
  if (value >= 80) return "warn";
  return "";
}

function uptime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days) return `${days} 天 ${hours} 小时`;
  if (hours) return `${hours} 小时 ${minutes} 分钟`;
  if (minutes) return `${minutes} 分钟`;
  return `${total} 秒`;
}

function duration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  if (total < 60) return `${total} 秒`;
  if (total < 3600) return `${Math.floor(total / 60)} 分钟`;
  if (total < 86400) return `${Math.floor(total / 3600)} 小时`;
  return `${Math.floor(total / 86400)} 天`;
}

function isBrowser(proc: VmProcess): boolean {
  return /chrom/i.test(proc.name) || /chrom/i.test(proc.command);
}

function category(proc: VmProcess): Filter {
  if (proc.sessionId) return "session";
  if (isBrowser(proc)) return "browser";
  return "system";
}

function matches(proc: VmProcess, query: string): boolean {
  if (!query) return true;
  const hay = `${proc.name} ${proc.pid} ${proc.user} ${proc.command} ${proc.sessionId ?? ""} ${sessionTitle(proc.sessionId)}`.toLowerCase();
  return hay.includes(query);
}

function sessionTitle(sessionId: string | undefined): string {
  if (!sessionId) return "";
  const live = state.terminals.find((item) => item.sessionId === sessionId)?.title;
  return displaySessionTitle(sessionId, live) || "会话";
}

function shortSessionTitle(sessionId: string | undefined): string {
  const title = sessionTitle(sessionId);
  return title.length > 10 ? `${title.slice(0, 10)}…` : title;
}

function sessionSortKey(proc: VmProcess): string {
  if (!proc.sessionId) return "";
  return `${proc.agent ?? ""} ${sessionTitle(proc.sessionId)}`;
}

function sessionCell(proc: VmProcess): HTMLElement {
  if (!proc.sessionId || !proc.agent) return h("span", { class: "vm-session-cell" });
  return h(
    "span",
    { class: "vm-session-cell" },
    h(
      "button",
      {
        type: "button",
        class: `vm-session ${proc.agent}`,
        title: `${agentName[proc.agent as keyof typeof agentName] ?? proc.agent} · ${sessionTitle(proc.sessionId)}`,
        onclick: (event) => {
          event.stopPropagation();
          openProcSession(proc);
        },
      },
      h("span", { class: `tag ${proc.agent}`, textContent: agentTag[proc.agent as keyof typeof agentTag] ?? proc.agent }),
      h("span", { class: "vm-session-title", textContent: shortSessionTitle(proc.sessionId) }),
    ),
  );
}

function bar(value: number): HTMLElement {
  const fill = h("i");
  fill.style.width = `${Math.min(100, Math.max(0, value)).toFixed(1)}%`;
  return h("div", { class: "vm-bar" }, fill);
}

function sparkline(values: number[], max = 100): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "vm-spark");
  svg.setAttribute("viewBox", "0 0 160 36");
  svg.setAttribute("preserveAspectRatio", "none");
  if (values.length < 2) return svg;
  const peak = Math.max(max, ...values, 1);
  const points = values
    .map((value, index) => {
      const x = (index / (values.length - 1)) * 160;
      const y = 34 - (Math.min(peak, value) / peak) * 32;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  svg.innerHTML = `<polygon points="0,36 ${points} 160,36" fill="currentColor" opacity="0.12"/><polyline points="${points}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>`;
  return svg;
}

function ensurePage(): HTMLElement {
  const root = $("vm");
  if (built) return root;
  built = true;
  root.replaceChildren(
    h("div", { class: "vm-empty", id: "vm-empty" }),
    h(
      "div",
      { id: "vm-live", hidden: true },
      h("p", { class: "vm-summary muted", id: "vm-summary" }),
      h("div", { class: "vm-banner", id: "vm-banner", hidden: true }),
      h("div", { class: "vm-metrics", id: "vm-metrics" }),
      // 标题只建一次：卡片内容每 1.5 秒刷新，重建说明按钮会吞掉点击。
      h(
        "div",
        { class: "card vm-traffic" },
        h(
          "div",
          { class: "vm-traffic-head" },
          heading("网络流量", "只统计虚拟机经过检查网关的流量，累计值从守护进程启动时算起。设备与 Docker 通道、在 Mac 上执行的命令走本机网络，不计在内。"),
          h("span", { class: "muted", id: "vm-latency" }),
        ),
        h("div", { class: "vm-traffic-grid", id: "vm-traffic" }),
      ),
      h(
        "div",
        { class: "card vm-procs" },
        h(
          "div",
          { class: "vm-proc-head" },
          h("strong", { textContent: "进程" }),
          h("input", {
            id: "vm-search",
            placeholder: "搜索名称、PID 或命令",
            oninput: (event) => {
              ui.query = (event.currentTarget as HTMLInputElement).value.trim().toLowerCase();
              paintTable();
            },
          }),
          h("div", { class: "vm-filters", id: "vm-filters" }),
        ),
        h("div", { class: "vm-table-wrap", id: "vm-table" }),
      ),
    ),
  );
  const table = $("vm-table");
  table.addEventListener("mouseenter", () => {
    ui.hover = true;
    ui.frozen = freezeForest(currentForest());
  });
  table.addEventListener("mouseleave", () => {
    ui.hover = false;
    ui.frozen = new Map();
    paintTable();
  });
  return root;
}

function matchedProcesses(): VmProcess[] {
  const list = ui.stats?.processes ?? [];
  return list.filter((proc) => (ui.filter === "all" || category(proc) === ui.filter) && matches(proc, ui.query));
}

function currentForest(): ProcTreeNode<VmProcess>[] {
  const list = ui.stats?.processes ?? [];
  const matched = matchedProcesses();
  const forest = buildProcForest(ui.query ? withAncestors(list, matched) : matched);
  if (ui.hover && ui.frozen.size) applyFrozenOrder(forest, ui.frozen);
  else sortProcForest(forest, ui.sortKey, ui.sortDir, sessionSortKey);
  return forest;
}

/** 会话主进程显示工具名，Node 默认的 MainThread 看不出是谁。 */
function procLabel(proc: VmProcess): string {
  if (!isSessionRoot(proc) || !proc.agent) return proc.name;
  return agentName[proc.agent as keyof typeof agentName] ?? proc.name;
}

function kidsLabel(item: ProcTreeRow<VmProcess>): string {
  return item.node.descendants && !item.open ? `${item.node.descendants} 个子进程` : "";
}

function freezeForest(forest: ProcTreeNode<VmProcess>[], parent = 0, into = new Map<number, number[]>()): Map<number, number[]> {
  into.set(
    parent,
    forest.map((node) => node.proc.pid),
  );
  for (const node of forest) freezeForest(node.children, node.proc.pid, into);
  return into;
}

function applyFrozenOrder(forest: ProcTreeNode<VmProcess>[], frozen: Map<number, number[]>, parent = 0): void {
  const order = frozen.get(parent);
  if (order?.length) {
    const rank = new Map(order.map((pid, index) => [pid, index]));
    forest.sort((a, b) => (rank.get(a.proc.pid) ?? order.length) - (rank.get(b.proc.pid) ?? order.length));
  }
  for (const node of forest) applyFrozenOrder(node.children, frozen, node.proc.pid);
}

function treeOpen(node: ProcTreeNode<VmProcess>, searchOpen: Set<number>): boolean {
  if (ui.query && searchOpen.has(node.proc.pid)) return true;
  return ui.openTrees.has(node.proc.pid);
}

function visibleRows(): ProcTreeRow<VmProcess>[] {
  const forest = currentForest();
  const searchOpen = ui.query ? openMatchingBranches(forest, new Set(matchedProcesses().map((proc) => proc.pid))) : new Set<number>();
  return flattenProcForest(forest, (node) => treeOpen(node, searchOpen));
}

function counts(): Record<Filter, number> {
  const list = (ui.stats?.processes ?? []).filter((proc) => matches(proc, ui.query));
  return {
    all: list.length,
    session: list.filter((proc) => category(proc) === "session").length,
    browser: list.filter((proc) => category(proc) === "browser").length,
    system: list.filter((proc) => category(proc) === "system").length,
  };
}

function paintEmpty(message: string, action?: HTMLElement): void {
  $("vm-empty").hidden = false;
  $("vm-live").hidden = true;
  $("vm-empty").replaceChildren(
    h("p", { class: "muted", textContent: message }),
    ...(action ? [action] : []),
  );
}

function vmMetaText(): string {
  if (!state.status) return "守护进程未连接";
  if (!state.status.vm.running) return "未启动";
  const stats = ui.stats;
  if (!stats) return ui.error || "正在读取虚拟机状态";
  const cpus = state.status.vm.appliedCpus || stats.cpus || 0;
  const memory = state.status.vm.appliedMemoryMiB
    ? `${(state.status.vm.appliedMemoryMiB / 1024).toFixed(state.status.vm.appliedMemoryMiB % 1024 ? 1 : 0)} GB`
    : "";
  return `运行中 · 已运行 ${uptime(stats.uptimeSec)} · ${cpus} 核${memory ? ` / ${memory}` : ""}`;
}

function paintHead(): void {
  const summary = document.getElementById("vm-summary");
  if (summary) summary.textContent = vmMetaText();
  const running = !!state.status?.vm.running;
  $("page-tools").replaceChildren(
    ...(running
      ? [
          h("button", {
            type: "button",
            textContent: ui.paused ? "继续刷新" : "暂停刷新",
            onclick: () => {
              ui.paused = !ui.paused;
              paint();
              if (ui.paused) stopPoll();
              else startPoll();
            },
          }),
        ]
      : []),
    h("button", {
      type: "button",
      textContent: "调整资源",
      onclick: () => show("settings", { settingsTab: "vm" }),
    }),
  );
}

function metricCard(title: string, value: string, detail: string, usedPct: number, extra: (Node | string)[]): HTMLElement {
  return h(
    "div",
    { class: `card vm-metric ${tone(usedPct)}` },
    h("div", { class: "vm-metric-title", textContent: title }),
    h("div", { class: "vm-metric-value", textContent: value }),
    bar(usedPct),
    h("div", { class: "muted", textContent: detail }),
    ...extra,
  );
}

function paintMetrics(): void {
  const stats = ui.stats;
  if (!stats) {
    $("vm-metrics").replaceChildren();
    return;
  }
  const memPct = pct(stats.memory.usedBytes, stats.memory.totalBytes);
  const diskPct = pct(stats.disk.usedBytes, stats.disk.totalBytes);
  $("vm-metrics").replaceChildren(
    metricCard("CPU", `${stats.cpu.total}%`, `负载 ${stats.load.map((n) => n.toFixed(2)).join(" · ")}`, stats.cpu.total, [
      sparkline(ui.historyCpu),
    ]),
    metricCard(
      "内存",
      `${bytes(stats.memory.usedBytes)} / ${bytes(stats.memory.totalBytes)}`,
      `缓存 ${bytes(stats.memory.cachedBytes)} · 交换区 ${bytes(stats.memory.swapUsedBytes)} / ${bytes(stats.memory.swapTotalBytes)}`,
      memPct,
      [sparkline(ui.historyMem)],
    ),
    metricCard(
      "磁盘",
      `${bytes(stats.disk.usedBytes)} / ${bytes(stats.disk.totalBytes)}`,
      stats.disk.hostAllocatedBytes == null ? "本机占用未知" : `本机实际占用 ${bytes(stats.disk.hostAllocatedBytes)}`,
      diskPct,
      [h("div", { class: "vm-spark-slot" })],
    ),
  );
}

function trafficColumn(label: string, rate: number, total: number, history: number[]): HTMLElement {
  return h(
    "div",
    { class: "vm-metric" },
    h("div", { class: "vm-metric-title", textContent: label }),
    h("div", { class: "vm-metric-value", textContent: speed(rate) }),
    h("div", { class: "muted", textContent: `累计 ${bytes(total)} · 近期峰值 ${speed(Math.max(0, ...history))}` }),
    // 纵轴最低按 10 KB/s，空闲时的零星流量不会画成高峰。
    sparkline(history, 10 * 1024),
  );
}

function paintTraffic(): void {
  const status = state.status;
  if (!status || ui.paused) return;
  const { rate, rateHistory } = state;
  $("vm-latency").textContent = status.latency == null ? "延迟 —" : `延迟 ${status.latency} ms`;
  $("vm-traffic").replaceChildren(
    trafficColumn("↓ 下载", rate.down, status.traffic.down, rateHistory.map((item) => item.down)),
    trafficColumn("↑ 上传", rate.up, status.traffic.up, rateHistory.map((item) => item.up)),
  );
}

function killReason(proc: VmProcess): string {
  if (proc.user !== "cage") return "只能结束 cage 用户的进程";
  return "";
}

async function killProc(proc: VmProcess, force: boolean): Promise<void> {
  const reason = killReason(proc);
  if (reason) {
    toast(reason);
    return;
  }
  const verb = force ? "强制结束" : "结束";
  const kids = findProcNode(currentForest(), proc.pid)?.descendants;
  const extra = [
    proc.sessionId ? "该进程属于正在运行的会话，结束后可能导致会话退出。" : "",
    kids ? `该进程下还有 ${kids} 个子进程。` : "",
  ].join("");
  if (!confirm(`${verb}进程 ${proc.name}（PID ${proc.pid}）？${extra}`)) return;
  try {
    await window.cagemate.api("POST", "/vm/kill", { pid: proc.pid, startTime: proc.startTime, force });
    toast(`已${verb} ${proc.name}`);
    ui.expanded.delete(proc.pid);
    ui.openTrees.delete(proc.pid);
    await tick();
  } catch (err) {
    toast((err as Error).message);
  }
}

function openProcSession(proc: VmProcess): void {
  if (!proc.sessionId) return;
  const live = state.terminals.find((item) => item.kind === "session" && item.sessionId === proc.sessionId);
  if (live) {
    resumeEndedSession(live);
    return;
  }
  const record = state.status?.sessions.find((item) => item.id === proc.sessionId);
  if (record) openSession(record.agent, record.cwd, record.id, undefined, record.cli);
  else toast("找不到对应会话");
}

function procMenu(event: MouseEvent, proc: VmProcess): void {
  const blocked = killReason(proc);
  menu(
    event.currentTarget as HTMLElement,
    [
      { label: "复制命令", action: () => void window.cagemate.files.copyText(proc.command).then(() => toast("已复制命令"), (err: Error) => toast(err.message)) },
      ...(proc.sessionId ? [{ label: "打开会话", action: () => openProcSession(proc) }] : []),
      { label: "结束进程", action: () => void killProc(proc, false), disabled: !!blocked, title: blocked },
      { label: "强制结束", action: () => void killProc(proc, true), disabled: !!blocked, title: blocked },
    ],
    false,
    false,
    { x: event.clientX, y: event.clientY },
  );
}

function detailRow(proc: VmProcess): HTMLElement {
  const blocked = killReason(proc);
  return h(
    "div",
    { class: "vm-detail" },
    h("div", { class: "vm-detail-cmd", textContent: proc.command || proc.name }),
    h("div", {
      class: "muted",
      textContent: `PPID ${proc.ppid} · 状态 ${proc.state || "—"} · 线程 ${proc.threads} · 用户 ${proc.user}`,
    }),
    h(
      "div",
      { class: "toolbar-row" },
      h("button", {
        type: "button",
        textContent: "复制命令",
        onclick: () =>
          void window.cagemate.files.copyText(proc.command).then(
            () => toast("已复制命令"),
            (err: Error) => toast(err.message),
          ),
      }),
      proc.sessionId && h("button", { type: "button", textContent: "打开会话", onclick: () => openProcSession(proc) }),
      h("button", {
        type: "button",
        textContent: "结束进程",
        disabled: !!blocked,
        title: blocked,
        onclick: () => void killProc(proc, false),
      }),
      h("button", {
        type: "button",
        textContent: "强制结束",
        disabled: !!blocked,
        title: blocked,
        onclick: () => void killProc(proc, true),
      }),
    ),
  );
}

function paintFilters(): void {
  const tally = counts();
  $("vm-filters").replaceChildren(
    ...FILTERS.map(([id, label]) =>
      h("button", {
        type: "button",
        class: ui.filter === id ? "active" : "",
        textContent: `${label} ${tally[id]}`,
        onclick: () => {
          ui.filter = id;
          paintTable();
        },
      }),
    ),
  );
}

let tableKey = "";

function tableSignature(rows: ProcTreeRow<VmProcess>[]): string {
  return JSON.stringify([
    ui.filter,
    ui.query,
    ui.sortKey,
    ui.sortDir,
    [...ui.expanded],
    [...ui.openTrees],
    rows.map((row) => [row.node.proc.pid, row.node.proc.startTime, row.node.proc.sessionId, row.node.proc.agent, row.depth, row.open, row.node.descendants, ui.expanded.has(row.node.proc.pid)]),
  ]);
}

function groupedStats(row: ProcTreeRow<VmProcess>): { cpu: number; rssBytes: number } {
  if (row.node.children.length && !row.open) return { cpu: row.node.cpu, rssBytes: row.node.rssBytes };
  return { cpu: row.node.proc.cpu, rssBytes: row.node.proc.rssBytes };
}

function fillRow(row: HTMLElement, item: ProcTreeRow<VmProcess>): void {
  const proc = item.node.proc;
  const stats = groupedStats(item);
  const name = row.querySelector(".vm-proc-name");
  const kids = row.querySelector(".vm-kids");
  const twist = row.querySelector(".tree-twist");
  const tag = row.querySelector(".tag");
  const title = row.querySelector(".vm-session-title");
  const session = row.querySelector<HTMLElement>(".vm-session");
  const pid = row.children[2];
  const user = row.children[3];
  const cpu = row.children[4];
  const rss = row.children[5];
  const elapsed = row.children[6];
  if (name) name.textContent = procLabel(proc);
  if (kids) kids.textContent = kidsLabel(item);
  if (twist) twist.classList.toggle("open", item.open);
  if (tag) tag.textContent = proc.agent ? (agentTag[proc.agent as keyof typeof agentTag] ?? proc.agent) : "";
  if (title) title.textContent = shortSessionTitle(proc.sessionId);
  if (session) session.title = `${agentName[proc.agent as keyof typeof agentName] ?? proc.agent} · ${sessionTitle(proc.sessionId)}`;
  if (pid) pid.textContent = String(proc.pid);
  if (user) user.textContent = proc.user;
  if (cpu) {
    cpu.className = tone(stats.cpu);
    cpu.textContent = `${stats.cpu}%`;
  }
  if (rss) rss.textContent = bytes(stats.rssBytes);
  if (elapsed) elapsed.textContent = duration(proc.elapsedSec);
  row.classList.toggle("active", ui.expanded.has(proc.pid));
}

/** 顶层一次展开或收起整棵树，避免逐层点开 npm、sh；子层仍可单独收起。 */
function toggleTree(item: ProcTreeRow<VmProcess>): void {
  const opening = !item.open;
  const pids = item.depth === 0 ? subtreePids(item.node) : [item.node.proc.pid];
  for (const pid of pids) {
    if (opening) ui.openTrees.add(pid);
    else ui.openTrees.delete(pid);
  }
  ui.frozen = new Map();
  paintTable();
}

function nameCell(item: ProcTreeRow<VmProcess>): HTMLElement {
  const hasKids = item.node.children.length > 0;
  const twist = hasKids
    ? h(
        "button",
        {
          type: "button",
          class: item.open ? "tree-twist open" : "tree-twist",
          title: item.open ? "收起子进程" : "展开子进程",
          onclick: (event) => {
            event.stopPropagation();
            toggleTree(item);
          },
        },
        icon("chevron"),
      )
    : h("span", { class: "tree-twist placeholder" });
  const cell = h(
    "div",
    { class: "vm-name" },
    twist,
    h("span", { class: "vm-proc-name", textContent: procLabel(item.node.proc) }),
    h("span", { class: "vm-kids muted", textContent: kidsLabel(item) }),
  );
  cell.style.paddingLeft = `${item.depth * 14}px`;
  return cell;
}

function paintTable(): void {
  paintFilters();
  const rows = visibleRows();
  const nextKey = tableSignature(rows);
  const table = $("vm-table");
  if (tableKey === nextKey && table.childElementCount) {
    for (const item of rows) {
      const row = table.querySelector<HTMLElement>(`.vm-row[data-pid="${item.node.proc.pid}"]`);
      if (row) fillRow(row, item);
    }
    return;
  }
  tableKey = nextKey;
  const head = h(
    "div",
    { class: "vm-row vm-cols" },
    ...COLUMNS.map(([key, label]) =>
      h("button", {
        type: "button",
        class: ui.sortKey === key ? "active" : "",
        textContent: ui.sortKey === key ? `${label}${ui.sortDir < 0 ? "↓" : "↑"}` : label,
        onclick: () => {
          if (ui.sortKey === key) ui.sortDir *= -1;
          else {
            ui.sortKey = key;
            ui.sortDir = key === "name" || key === "user" || key === "session" ? 1 : -1;
          }
          ui.frozen = new Map();
          paintTable();
        },
      }),
    ),
  );
  const body = rows.flatMap((item) => {
    const proc = item.node.proc;
    const stats = groupedStats(item);
    const open = ui.expanded.has(proc.pid);
    const row = h(
      "div",
      {
        class: open ? "vm-row active" : "vm-row",
        onclick: () => {
          if (ui.expanded.has(proc.pid)) ui.expanded.delete(proc.pid);
          else ui.expanded.add(proc.pid);
          paintTable();
        },
        oncontextmenu: (event) => {
          event.preventDefault();
          procMenu(event, proc);
        },
      },
      nameCell(item),
      sessionCell(proc),
      h("span", { textContent: String(proc.pid) }),
      h("span", { textContent: proc.user }),
      h("span", { class: tone(stats.cpu), textContent: `${stats.cpu}%` }),
      h("span", { textContent: bytes(stats.rssBytes) }),
      h("span", { textContent: duration(proc.elapsedSec) }),
    );
    row.dataset.pid = String(proc.pid);
    return open ? [row, detailRow(proc)] : [row];
  });
  table.replaceChildren(
    head,
    ...(body.length ? body : [h("p", { class: "muted vm-none", textContent: ui.stats ? "没有匹配的进程" : "正在读取进程列表" })]),
  );
}

function paintBanner(): void {
  const banner = $("vm-banner");
  if (ui.error && ui.stats) {
    banner.hidden = false;
    banner.className = "vm-banner stale";
    banner.textContent = `数据已过期：${ui.error}`;
    return;
  }
  if (ui.paused) {
    banner.hidden = false;
    banner.className = "vm-banner";
    banner.textContent = "已暂停刷新";
    return;
  }
  banner.hidden = true;
}

function paint(): void {
  ensurePage();
  paintHead();
  const running = !!state.status?.vm.running;
  if (!state.status) {
    paintEmpty("守护进程未连接");
    return;
  }
  if (!running) {
    paintEmpty("虚拟机未启动，启动后可查看 CPU、内存、磁盘、网络流量和进程。", h("button", { type: "button", class: "primary", textContent: "启动环境", onclick: () => start("/up") }));
    return;
  }
  if (state.status.channel?.state === "lost") {
    const lost = state.status;
    paintEmpty(
      lost.message,
      lost.channel.action === "restart" ? undefined : h("button", { type: "button", class: "primary", textContent: "立即重启", onclick: () => start("/vm/restart") }),
    );
    return;
  }
  if (!ui.stats && ui.error) {
    paintEmpty(ui.error, h("button", { type: "button", textContent: "重试", onclick: () => void tick() }));
    return;
  }
  $("vm-empty").hidden = true;
  $("vm-live").hidden = false;
  paintBanner();
  paintMetrics();
  paintTraffic();
  paintTable();
}

async function tick(): Promise<void> {
  if (state.view !== "vm" || document.hidden || ui.paused || inflight) return;
  if (!state.status?.vm.running) {
    ui.stats = undefined;
    ui.error = "";
    paint();
    return;
  }
  inflight = true;
  ui.loading = true;
  try {
    const stats = await window.cagemate.api<HostVmStats>("GET", "/vm/stats");
    ui.stats = stats;
    ui.error = "";
    ui.stale = false;
    ui.historyCpu = [...ui.historyCpu, stats.cpu.total].slice(-HISTORY);
    ui.historyMem = [...ui.historyMem, pct(stats.memory.usedBytes, stats.memory.totalBytes)].slice(-HISTORY);
  } catch (err) {
    ui.error = (err as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, "");
    ui.stale = !!ui.stats;
  } finally {
    inflight = false;
    ui.loading = false;
    if (state.view === "vm") paint();
  }
}

function stopPoll(): void {
  if (timer) window.clearInterval(timer);
  timer = 0;
}

function startPoll(): void {
  if (timer) return;
  void tick();
  timer = window.setInterval(() => void tick(), POLL_MS);
}

export function renderVm(): void {
  ensurePage();
  if (state.view !== "vm") {
    stopPoll();
    return;
  }
  paint();
  if (document.hidden || ui.paused) stopPoll();
  else startPoll();
}

if (!(window as Window & { cagemateVmBound?: boolean }).cagemateVmBound) {
  (window as Window & { cagemateVmBound?: boolean }).cagemateVmBound = true;
  document.addEventListener("visibilitychange", () => {
    if (state.view !== "vm") return;
    if (document.hidden) stopPoll();
    else if (!ui.paused) startPoll();
  });
}
