// 虚拟机页：实时查看 CPU、内存、磁盘、网络流量和进程，并可结束 cage 用户的进程。
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleStop,
  Copy,
  Cpu,
  Ellipsis,
  ExternalLink,
  HardDrive,
  List,
  ListTree,
  MemoryStick,
  OctagonX,
  Pause,
  Play,
  Power,
  RotateCw,
  Search,
  Server,
  SlidersHorizontal,
  TriangleAlert,
  Unplug,
  X,
  type IconNode,
} from "lucide";
import type { HostVmStats, VmProcess } from "../core/daemon";
import type { Agent } from "../core/gateway/agents";
import { $, dialog, h, infoButton, keyed, menu, toast, type MenuItem } from "./dom";
import { lucide, lucideButton } from "./lucideIcon";
import { speed } from "./statusBar";
import { displaySessionTitle, openSession, phaseName, resumeEndedSession, show, start, state, toolClass, toolName, toolTag } from "./store";
import { chart, type Chart } from "./vmChart";
import {
  bytes,
  commandHint,
  duration,
  highlightParts,
  matchTerms,
  pct,
  procState,
  runnerPurpose,
  runnerTool,
  searchTerms,
  tone,
  uptime,
} from "./vmFormat";
import {
  branchPids,
  buildProcForest,
  buildProcList,
  findProcNode,
  flattenProcForest,
  isSessionRoot,
  openMatchingBranches,
  sortProcForest,
  subtreePids,
  withAncestors,
  type ProcTreeNode,
  type ProcTreeRow,
  type TreeSortKey,
} from "./vmTree";

export { bytes };

type Filter = "all" | "session" | "browser" | "system";
type SortKey = TreeSortKey;
type Mode = "tree" | "list";
type Row = ProcTreeRow<VmProcess>;
type TreeNode = ProcTreeNode<VmProcess>;

const POLL_MS = 2_000;
const HISTORY = 60;
const RATE_STEP_MS = 1_500;
/** 离开页面太久后，旧曲线和新数据接在一起会误导。 */
const HISTORY_GAP_MS = 30_000;
const STORAGE_KEY = "vmPage";
const FILTERS: [Filter, string][] = [
  ["all", "全部"],
  ["session", "会话"],
  ["browser", "浏览器"],
  ["system", "系统"],
];
const COLUMNS: { key: SortKey; label: string; cls: string; title?: string }[] = [
  { key: "name", label: "名称", cls: "c-name" },
  { key: "session", label: "关联会话", cls: "c-session" },
  { key: "pid", label: "PID", cls: "c-pid num" },
  { key: "user", label: "用户", cls: "c-user" },
  { key: "cpu", label: "CPU", cls: "c-cpu num", title: "单核占满为 100%，多核并行时可超过 100%" },
  { key: "rssBytes", label: "内存", cls: "c-mem num" },
  { key: "elapsedSec", label: "时长", cls: "c-time num" },
];

interface Prefs {
  filter: Filter;
  sortKey: SortKey;
  sortDir: number;
  mode: Mode;
}

const defaultDir = (key: SortKey): number => (key === "name" || key === "user" || key === "session" || key === "pid" ? 1 : -1);

function loadPrefs(): Prefs {
  let saved: Partial<Prefs> = {};
  try {
    saved = (JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") ?? {}) as Partial<Prefs>;
  } catch {
    // 记录损坏时用默认值。
  }
  const sortKey = COLUMNS.find((col) => col.key === saved.sortKey)?.key ?? "cpu";
  return {
    filter: FILTERS.find(([id]) => id === saved.filter)?.[0] ?? "all",
    sortKey,
    sortDir: saved.sortDir === 1 || saved.sortDir === -1 ? saved.sortDir : defaultDir(sortKey),
    mode: saved.mode === "list" ? "list" : "tree",
  };
}

const ui = {
  ...loadPrefs(),
  paused: false,
  query: "",
  terms: [] as string[],
  expanded: new Set<number>(),
  openTrees: new Set<number>(),
  /** 搜索时被手动收起的分支。 */
  searchClosed: new Set<number>(),
  killing: new Set<number>(),
  focusPid: 0,
  hover: false,
  frozen: new Map<number, number[]>(),
  historyCpu: [] as number[],
  historyMem: [] as number[],
  stats: undefined as HostVmStats | undefined,
  fetchedAt: 0,
  error: "",
};

let timer = 0;
let inflight: Promise<void> | undefined;
let forced = false;

function savePrefs(): void {
  const { filter, sortKey, sortDir, mode } = ui;
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ filter, sortKey, sortDir, mode } satisfies Prefs));
}

const errorText = (err: unknown): string => ((err as Error)?.message ?? String(err)).replace(/^Error invoking remote method '[^']+': Error: /, "");

function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

function setTitle(node: HTMLElement, text: string): void {
  if (node.title !== text) node.title = text;
}

function setMarked(node: HTMLElement, text: string): void {
  const key = `${ui.query}\n${text}`;
  if (node.dataset.marked === key) return;
  node.dataset.marked = key;
  if (!ui.terms.length) {
    node.textContent = text;
    return;
  }
  node.replaceChildren(...highlightParts(text, ui.terms).map((part) => (part.hit ? h("mark", { textContent: part.text }) : part.text)));
}

function button(label: string, onclick: () => void, options: { icon?: IconNode; cls?: string; title?: string; disabled?: boolean } = {}): HTMLButtonElement {
  return h(
    "button",
    {
      type: "button",
      class: `vm-btn ${options.cls ?? ""}`.trim(),
      title: options.title ?? "",
      disabled: !!options.disabled,
      onclick: (event) => {
        event.stopPropagation();
        onclick();
      },
    },
    options.icon && lucide(options.icon),
    h("span", { textContent: label }),
  );
}

// ---------- 进程信息 ----------

function isBrowser(proc: VmProcess): boolean {
  return /chrom/i.test(proc.name) || /chrom/i.test(proc.command);
}

function category(proc: VmProcess): Filter {
  if (proc.sessionId) return "session";
  if (isBrowser(proc)) return "browser";
  return "system";
}

const liveTerminal = (sessionId: string) =>
  state.terminals.find((item) => item.kind === "session" && item.sessionId === sessionId && item.running) ??
  state.terminals.find((item) => item.kind === "session" && item.sessionId === sessionId);

const sessionRecord = (sessionId: string) => state.status?.sessions.find((item) => item.id === sessionId);

function sessionTitle(sessionId: string | undefined): string {
  if (!sessionId) return "";
  return displaySessionTitle(sessionId, liveTerminal(sessionId)?.title) || "会话";
}

function sessionTool(proc: VmProcess): { name: string; tag: string; cls: string } | undefined {
  if (!proc.sessionId || !proc.agent) return undefined;
  const agent = proc.agent as Agent;
  const cli = liveTerminal(proc.sessionId)?.cli ?? sessionRecord(proc.sessionId)?.cli;
  return { name: toolName(agent, cli) ?? proc.agent, tag: toolTag(agent, cli) ?? proc.agent, cls: toolClass(agent, cli) };
}

/** 会话主进程显示工具名，Node 默认的 MainThread 看不出是谁。 */
function procLabel(proc: VmProcess): string {
  if (isSessionRoot(proc) && proc.agent) return sessionTool(proc)?.name ?? proc.name;
  const tool = runnerTool(proc.command);
  if (!tool) return proc.name;
  return tool === "grok" ? toolName("cursor", "grok") : toolName(tool as Agent);
}

function procHint(proc: VmProcess): string {
  if (isSessionRoot(proc) && proc.agent) return "";
  if (runnerTool(proc.command)) return runnerPurpose(proc.command);
  return commandHint(proc.name, proc.command);
}

function matches(proc: VmProcess): boolean {
  if (!ui.terms.length) return true;
  const tool = sessionTool(proc);
  return matchTerms(
    `${proc.name} ${procLabel(proc)} ${procHint(proc)} ${proc.pid} ${proc.user} ${proc.command} ${proc.sessionId ?? ""} ${sessionTitle(proc.sessionId)} ${tool?.name ?? ""} ${tool?.tag ?? ""}`,
    ui.terms,
  );
}

const sessionSortKey = (proc: VmProcess): string => (proc.sessionId ? `${proc.agent ?? ""} ${sessionTitle(proc.sessionId)}` : "");

// ---------- 指标卡片 ----------

interface Metric {
  node: HTMLElement;
  value: HTMLElement;
  total: HTMLElement;
  share: HTMLElement;
  fill: HTMLElement;
  extra: HTMLElement;
  detail: HTMLElement;
  sort?: HTMLButtonElement;
}

function metricCard(title: string, icon: IconNode, foot: HTMLElement, sortBy?: SortKey): Metric {
  const value = h("span", { class: "vm-metric-value" });
  const total = h("span", { class: "vm-metric-total" });
  const share = h("span", { class: "vm-metric-share" });
  const fill = h("i");
  const extra = h("i", { class: "extra" });
  const detail = h("div", { class: "vm-metric-detail" });
  const sort = sortBy ? lucideButton(ArrowUpDown, `进程按${title}从高到低排序`, () => sortFromCard(sortBy)) : undefined;
  const node = h(
    "div",
    { class: "vm-card vm-metric" },
    h(
      "div",
      { class: "vm-metric-head" },
      lucide(icon),
      h("span", { class: "vm-metric-title", textContent: title }),
      h("span", { class: "spacer" }),
      share,
      sort,
    ),
    h("div", { class: "vm-metric-main" }, value, total),
    h("div", { class: "vm-bar" }, fill, extra),
    detail,
    foot,
  );
  return { node, value, total, share, fill, extra, detail, sort };
}

function fillMetric(card: Metric, data: { value: string; total?: string; share: string; used: number; extra?: number; detail: string; tip?: string }): void {
  setText(card.value, data.value);
  setText(card.total, data.total ?? "");
  setText(card.share, data.share);
  setText(card.detail, data.detail);
  setTitle(card.detail, data.tip ?? data.detail);
  const used = Math.min(100, Math.max(0, data.used));
  card.fill.style.width = `${used.toFixed(1)}%`;
  card.extra.style.width = `${Math.min(100 - used, Math.max(0, data.extra ?? 0)).toFixed(1)}%`;
  const level = tone(used);
  card.node.classList.toggle("warn", level === "warn");
  card.node.classList.toggle("danger", level === "danger");
}

interface Flow {
  node: HTMLElement;
  rate: HTMLElement;
  detail: HTMLElement;
  chart: Chart;
}

function flow(label: string, icon: IconNode, cls: string): Flow {
  const rate = h("span", { class: "vm-flow-rate" });
  const detail = h("div", { class: "vm-metric-detail" });
  // 纵轴最低按 10 KB/s，空闲时的零星流量不会画成高峰。
  const trend = chart({ slots: HISTORY, floor: 10 * 1024, stepMs: RATE_STEP_MS, format: speed });
  const node = h(
    "div",
    { class: `vm-flow ${cls}` },
    h("div", { class: "vm-flow-text" }, h("div", { class: "vm-flow-main" }, h("span", { class: "vm-flow-label" }, lucide(icon), label), rate), detail),
    trend.node,
  );
  return { node, rate, detail, chart: trend };
}

function fillFlow(item: Flow, rate: number, total: number, history: number[]): void {
  setText(item.rate, speed(rate));
  const detail = `累计 ${bytes(total)} · 峰值 ${speed(Math.max(0, ...history))}`;
  setText(item.detail, detail);
  setTitle(item.detail, detail);
  item.chart.update(history);
}

const percentText = (value: number): string => `${Math.round(value * 10) / 10}%`;

// ---------- 页面骨架 ----------

function buildPage() {
  const statusDot = h("span", { class: "dot on" });
  const statusText = h("strong");
  const uptimeText = h("span");
  const specText = h("span");
  const refreshText = h("span", { class: "vm-refresh" });
  const summary = h(
    "div",
    { class: "vm-summary" },
    h("span", { class: "vm-status" }, statusDot, statusText),
    uptimeText,
    specText,
    h("span", { class: "spacer" }),
    refreshText,
  );

  const bannerText = h("span", { class: "spacer" });
  const retry = button("立即重试", () => void refreshNow(), { icon: RotateCw, cls: "small" });
  const banner = h("div", { class: "vm-banner", role: "status", hidden: true }, lucide(TriangleAlert), bannerText, retry);

  const cpuChart = chart({ slots: HISTORY, floor: 100, stepMs: POLL_MS, format: percentText });
  const memChart = chart({ slots: HISTORY, floor: 100, stepMs: POLL_MS, format: percentText });
  const diskHost = h("b");
  const cpu = metricCard("CPU", Cpu, cpuChart.node, "cpu");
  const mem = metricCard("内存", MemoryStick, memChart.node, "rssBytes");
  const disk = metricCard(
    "磁盘",
    HardDrive,
    h(
      "dl",
      { class: "vm-facts" },
      h("div", {}, h("dt", { textContent: "本机实际占用" }), h("dd", {}, diskHost)),
      h("small", { textContent: "磁盘文件在 Mac 上实际占用的空间" }),
    ),
  );

  const latencyText = h("span");
  const latency = h(
    "button",
    { type: "button", class: "vm-link", title: "查看网络检查", onclick: () => show("network") },
    latencyText,
    lucide(ArrowUpRight),
  );
  const down = flow("下载", ArrowDown, "down");
  const up = flow("上传", ArrowUp, "up");
  const traffic = h(
    "div",
    { class: "vm-card vm-traffic" },
    h(
      "div",
      { class: "vm-metric-head" },
      lucide(Activity),
      h("span", { class: "vm-metric-title", textContent: "网络流量" }),
      infoButton("网络流量", "只统计虚拟机经过检查网关的流量，累计值从守护进程启动时算起。设备与 Docker 通道、在 Mac 上执行的命令走本机网络，不计在内。"),
      h("span", { class: "spacer" }),
      latency,
    ),
    h("div", { class: "vm-flows" }, down.node, up.node),
  );

  const search = h("input", { id: "vm-search", placeholder: "搜索名称、PID、命令或会话", spellcheck: false, autocomplete: "off" });
  search.setAttribute("aria-label", "搜索进程");
  const clear = lucideButton(X, "清除搜索（Esc）", () => {
    setQuery("");
    search.focus();
  });
  clear.classList.add("vm-search-clear");
  const kbd = h("kbd", { textContent: "⌘F" });
  search.addEventListener("input", (event) => {
    if ((event as InputEvent).isComposing) return;
    setQuery(search.value);
  });
  search.addEventListener("compositionend", () => setQuery(search.value));
  search.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (search.value) setQuery("");
      else search.blur();
    } else if (event.key === "ArrowDown" || event.key === "Enter") {
      const target = rows.find((row) => !ui.terms.length || matched.has(row.node.proc.pid)) ?? rows[0];
      if (!target) return;
      event.preventDefault();
      focusRow(target.node.proc.pid);
    }
  });

  const filters = FILTERS.map(([id, label]) => {
    const count = h("em");
    const node = h("button", { type: "button", onclick: () => setFilter(id) }, h("span", { textContent: label }), count);
    return { id, node, count };
  });

  const modes = (
    [
      ["tree", "树形", ListTree, "按父子关系分组"],
      ["list", "平铺", List, "每个进程单独一行"],
    ] as [Mode, string, IconNode, string][]
  ).map(([id, label, icon, title]) => ({
    id,
    node: h("button", { type: "button", title, onclick: () => setMode(id) }, lucide(icon), h("span", { textContent: label })),
  }));

  const foldAll = lucideButton(ChevronsUpDown, "展开全部", toggleAll);
  foldAll.classList.add("vm-tool");

  const columns = COLUMNS.map((col) => {
    const arrow = h("span", { class: "vm-sort" });
    const node = h(
      "button",
      { type: "button", class: col.cls, title: col.title ?? `按${col.label}排序`, onclick: () => setSort(col.key) },
      h("span", { textContent: col.label }),
      arrow,
    );
    return { ...col, node, arrow };
  });
  const head = h("div", { class: "vm-grid vm-cols" }, ...columns.map((col) => col.node), h("span"));

  const body = h("div", { class: "vm-body", role: "tree" });
  body.setAttribute("aria-label", "进程列表");
  const none = h("div", { class: "vm-none", hidden: true });
  const scroller = h("div", { class: "vm-table-wrap" }, head, body, none);
  body.addEventListener("mouseenter", () => {
    ui.hover = true;
    refreeze();
  });
  body.addEventListener("mouseleave", () => {
    ui.hover = false;
    release();
  });
  body.addEventListener("keydown", onRowKey);
  body.addEventListener("focusin", (event) => {
    const pid = Number((event.target as HTMLElement).closest<HTMLElement>(".vm-item")?.dataset.pid);
    if (!pid) return;
    ui.focusPid = pid;
    syncTabStop();
    if (!ui.frozen.size) refreeze();
  });
  body.addEventListener("focusout", () => setTimeout(release));

  const countText = h("span");
  const foot = h(
    "div",
    { class: "vm-foot" },
    countText,
    h("span", { class: "spacer" }),
    h("span", { class: "vm-foot-hint", textContent: "单击查看详情 · 右键更多操作 · ↑↓ 选择 · ←→ 收起或展开" }),
  );

  const procs = h(
    "section",
    { class: "vm-card vm-procs" },
    h(
      "div",
      { class: "vm-proc-head" },
      h("strong", { textContent: "进程" }),
      h("div", { class: "vm-seg" }, ...filters.map((item) => item.node)),
      h("span", { class: "spacer" }),
      h("label", { class: "vm-search" }, lucide(Search), search, kbd, clear),
      h("div", { class: "vm-seg" }, ...modes.map((item) => item.node)),
      foldAll,
    ),
    scroller,
    foot,
  );

  const empty = h("div", { class: "vm-empty" });
  const live = h(
    "div",
    { id: "vm-live", hidden: true },
    summary,
    banner,
    h("div", { class: "vm-metrics" }, cpu.node, mem.node, disk.node, traffic),
    procs,
  );
  $("vm").replaceChildren(empty, live);

  return {
    empty, live, statusDot, statusText, uptimeText, specText, refreshText, banner, bannerText, retry,
    cpu, mem, disk, cpuChart, memChart, diskHost, latency, latencyText, down, up,
    search, clear, kbd, filters, modes, foldAll, columns, body, none, scroller, countText,
  };
}

let pageRef: ReturnType<typeof buildPage> | undefined;
const page = () => (pageRef ??= buildPage());

// ---------- 列表数据 ----------

let forest: TreeNode[] = [];
let rows: Row[] = [];
let matched = new Set<number>();

function freezeForest(nodes: TreeNode[], parent = 0, into = new Map<number, number[]>()): Map<number, number[]> {
  into.set(parent, nodes.map((node) => node.proc.pid));
  for (const node of nodes) if (node.children.length) freezeForest(node.children, node.proc.pid, into);
  return into;
}

function applyFrozenOrder(nodes: TreeNode[], frozen: Map<number, number[]>, parent = 0): void {
  const order = frozen.get(parent);
  if (order?.length) {
    const rank = new Map(order.map((pid, index) => [pid, index]));
    nodes.sort((a, b) => (rank.get(a.proc.pid) ?? order.length) - (rank.get(b.proc.pid) ?? order.length));
  }
  for (const node of nodes) if (node.children.length) applyFrozenOrder(node.children, frozen, node.proc.pid);
}

/** 鼠标停在列表上、用键盘浏览、菜单或确认框开着时，行顺序保持不动。 */
function holding(): boolean {
  if (ui.hover) return true;
  const active = document.activeElement;
  if (active && page().body.contains(active) && active.matches(":focus-visible")) return true;
  return ui.frozen.size > 0 && !!document.querySelector("body > .menu, body > .dialog-mask");
}

function refreeze(): void {
  ui.frozen = holding() ? freezeForest(forest) : new Map();
}

function release(): void {
  if (!pageRef || state.view !== "vm" || holding() || !ui.frozen.size) return;
  ui.frozen = new Map();
  paintTable();
}

function treeOpen(node: TreeNode, searchOpen: Set<number>): boolean {
  const pid = node.proc.pid;
  if (ui.terms.length) return !ui.searchClosed.has(pid) && (searchOpen.has(pid) || ui.openTrees.has(pid));
  return ui.openTrees.has(pid);
}

function computeRows(): Record<Filter, number> {
  const list = ui.stats?.processes ?? [];
  const tally: Record<Filter, number> = { all: 0, session: 0, browser: 0, system: 0 };
  const found: VmProcess[] = [];
  for (const proc of list) {
    if (!matches(proc)) continue;
    const kind = category(proc);
    tally.all++;
    tally[kind]++;
    if (ui.filter === "all" || ui.filter === kind) found.push(proc);
  }
  matched = new Set(found.map((proc) => proc.pid));
  const searching = ui.terms.length > 0;
  forest = ui.mode === "list" ? buildProcList(found) : buildProcForest(searching ? withAncestors(list, found) : found);
  sortProcForest(forest, ui.sortKey, ui.sortDir, sessionSortKey, procLabel);
  if (ui.frozen.size && holding()) {
    applyFrozenOrder(forest, ui.frozen);
    // 新出现的进程也记进固定顺序。
    ui.frozen = freezeForest(forest);
  } else ui.frozen = new Map();
  const searchOpen = searching && ui.mode === "tree" ? openMatchingBranches(forest, matched) : new Set<number>();
  rows = flattenProcForest(forest, (node) => treeOpen(node, searchOpen));
  return tally;
}

/** 用户主动改了筛选或排序后重新排，并在需要时按新顺序固定。 */
function rearrange(toTop = false): void {
  ui.frozen = new Map();
  paintTable();
  refreeze();
  if (toTop) page().scroller.scrollTop = 0;
}

function setQuery(value: string): void {
  const { search } = page();
  if (search.value !== value) search.value = value;
  const next = value.trim().toLowerCase();
  if (next === ui.query) return syncSearch();
  ui.query = next;
  ui.terms = searchTerms(next);
  ui.searchClosed.clear();
  rearrange(true);
}

function setFilter(filter: Filter): void {
  if (ui.filter === filter) return;
  ui.filter = filter;
  savePrefs();
  rearrange(true);
}

function setMode(mode: Mode): void {
  if (ui.mode === mode) return;
  ui.mode = mode;
  savePrefs();
  rearrange(true);
}

function setSort(key: SortKey): void {
  if (ui.sortKey === key) ui.sortDir *= -1;
  else {
    ui.sortKey = key;
    ui.sortDir = defaultDir(key);
  }
  savePrefs();
  rearrange(true);
}

function sortFromCard(key: SortKey): void {
  ui.sortKey = key;
  ui.sortDir = -1;
  ui.filter = "all";
  savePrefs();
  rearrange(true);
  page().scroller.closest(".vm-procs")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function setOpen(pids: number[], open: boolean): void {
  for (const pid of pids) {
    if (open) {
      ui.openTrees.add(pid);
      ui.searchClosed.delete(pid);
    } else {
      ui.openTrees.delete(pid);
      if (ui.terms.length) ui.searchClosed.add(pid);
    }
  }
}

/** 顶层一次展开或收起整棵树，避免逐层点开 npm、sh；子层仍可单独收起。 */
function toggleTree(item: Row): void {
  if (!item.node.children.length) return;
  setOpen(item.depth === 0 ? subtreePids(item.node) : [item.node.proc.pid], !item.open);
  paintTable();
}

const anyOpen = (): boolean => rows.some((row) => row.open);

function toggleAll(): void {
  const opening = !anyOpen();
  setOpen(branchPids(forest), opening);
  if (!opening) ui.openTrees.clear();
  paintTable();
}

function toggleDetail(pid: number): void {
  if (ui.expanded.has(pid)) ui.expanded.delete(pid);
  else ui.expanded.add(pid);
  paintTable();
  if (ui.expanded.has(pid)) views.get(pid)?.item.scrollIntoView({ block: "nearest" });
}

/** 跳到指定进程：必要时清掉筛选，展开祖先并打开详情。 */
function reveal(pid: number): void {
  const list = ui.stats?.processes ?? [];
  const byPid = new Map(list.map((proc) => [proc.pid, proc]));
  const target = byPid.get(pid);
  if (!target) return toast(`进程 ${pid} 不在列表中`);
  if (!matched.has(pid)) {
    ui.query = "";
    ui.terms = [];
    ui.searchClosed.clear();
    page().search.value = "";
    if (ui.filter !== "all" && category(target) !== ui.filter) {
      ui.filter = "all";
      savePrefs();
    }
  }
  const seen = new Set<number>();
  for (let at = byPid.get(target.ppid); at && !seen.has(at.pid); at = byPid.get(at.ppid)) {
    seen.add(at.pid);
    setOpen([at.pid], true);
  }
  ui.expanded.add(pid);
  rearrange();
  focusRow(pid, "center");
}

// ---------- 操作 ----------

function killReason(proc: VmProcess): string {
  if (proc.pid <= 1) return "不能结束该进程";
  if (proc.user !== "cage") return "只能结束 cage 用户的进程";
  if (ui.killing.has(proc.pid)) return "正在结束该进程";
  return "";
}

function copy(text: string, what: string): void {
  void window.cagemate.files.copyText(text).then(
    () => toast(`已复制${what}`),
    (err: Error) => toast(errorText(err)),
  );
}

function confirmKill(proc: VmProcess, verb: string, notes: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (ok: boolean) => {
      close();
      resolve(ok);
    };
    const cancel = h("button", { type: "button", textContent: "取消", onclick: () => finish(false) });
    const close = dialog(
      `${verb}进程 ${procLabel(proc)}？`,
      h(
        "div",
        { class: "vm-confirm" },
        h("p", { textContent: `PID ${proc.pid} · 用户 ${proc.user}` }),
        h("div", { class: "vm-detail-cmd", textContent: proc.command || proc.name }),
        ...notes.map((text) => h("p", { class: "vm-confirm-note" }, lucide(TriangleAlert), h("span", { textContent: text }))),
      ),
      [cancel, h("button", { type: "button", class: "vm-danger-solid", textContent: verb, onclick: () => finish(true) })],
      () => resolve(false),
    );
    cancel.focus();
  });
}

async function killProc(proc: VmProcess, force: boolean): Promise<void> {
  const reason = killReason(proc);
  if (reason) return toast(reason);
  const verb = force ? "强制结束" : "结束";
  const kids = findProcNode(buildProcForest(ui.stats?.processes ?? []), proc.pid)?.descendants;
  const notes = [
    proc.sessionId ? `该进程属于会话“${sessionTitle(proc.sessionId)}”，结束后可能导致会话退出。` : "",
    kids ? `该进程下还有 ${kids} 个子进程。` : "",
    force ? "强制结束不会给进程保存数据的机会。" : "",
  ].filter(Boolean);
  if (!(await confirmKill(proc, verb, notes))) return;
  ui.killing.add(proc.pid);
  paintTable();
  try {
    await window.cagemate.api("POST", "/vm/kill", { pid: proc.pid, startTime: proc.startTime, force });
    toast(`已${verb} ${procLabel(proc)}`);
    ui.expanded.delete(proc.pid);
    ui.openTrees.delete(proc.pid);
    // 进行中的采样可能早于结束操作，等它结束后再取一次。
    await inflight;
    await tick(true);
  } catch (err) {
    toast(errorText(err));
  } finally {
    ui.killing.delete(proc.pid);
    if (state.view === "vm") paintTable();
  }
}

function openProcSession(proc: VmProcess): void {
  if (!proc.sessionId) return;
  const live = liveTerminal(proc.sessionId);
  if (live) return resumeEndedSession(live);
  const record = sessionRecord(proc.sessionId);
  if (record) openSession(record.agent, record.cwd, record.id, undefined, record.cli);
  else toast("找不到对应会话");
}

function procMenu(anchor: HTMLElement, pid: number, at?: { x: number; y: number }): void {
  const item = views.get(pid)?.data;
  if (!item) return;
  const proc = item.node.proc;
  const blocked = killReason(proc);
  const items: MenuItem[] = [
    { label: ui.expanded.has(pid) ? "收起详情" : "查看详情", action: () => toggleDetail(pid) },
    ...(item.node.children.length ? [{ label: item.open ? "收起子进程" : "展开子进程", action: () => toggleTree(views.get(pid)?.data ?? item) }] : []),
    ...(proc.sessionId ? [{ label: "打开会话", action: () => openProcSession(proc) }] : []),
    { label: "复制命令", action: () => copy(proc.command || proc.name, "命令") },
    { label: "复制 PID", action: () => copy(String(proc.pid), " PID") },
    { label: "结束进程", className: "acct-danger", action: () => void killProc(proc, false), disabled: !!blocked, title: blocked },
    { label: "强制结束", className: "acct-danger", action: () => void killProc(proc, true), disabled: !!blocked, title: blocked },
  ];
  ui.frozen = freezeForest(forest);
  menu(anchor, items, false, false, at);
}

// ---------- 行 ----------

interface Detail {
  node: HTMLElement;
  cmd: HTMLElement;
  facts: HTMLElement;
  actions: HTMLElement;
}

interface RowView {
  data: Row;
  item: HTMLElement;
  row: HTMLElement;
  nameCell: HTMLElement;
  twist: HTMLButtonElement;
  name: HTMLElement;
  kids: HTMLButtonElement;
  hint: HTMLElement;
  session: HTMLButtonElement;
  tag: HTMLElement;
  title: HTMLElement;
  pid: HTMLElement;
  user: HTMLElement;
  cpu: HTMLElement;
  mem: HTMLElement;
  time: HTMLElement;
  detail?: Detail;
}

const views = new Map<number, RowView>();

function buildRow(data: Row): RowView {
  const pid = data.node.proc.pid;
  const twist = h(
    "button",
    {
      type: "button",
      class: "vm-twist",
      tabIndex: -1,
      onclick: (event) => {
        event.stopPropagation();
        toggleTree(view.data);
      },
    },
    lucide(ChevronRight),
  );
  const name = h("span", { class: "vm-proc-name" });
  const kids = h("button", {
    type: "button",
    class: "vm-kids",
    tabIndex: -1,
    title: "展开子进程",
    onclick: (event) => {
      event.stopPropagation();
      toggleTree(view.data);
    },
  });
  const hint = h("span", { class: "vm-hint" });
  const nameCell = h("div", { class: "c-name vm-name" }, twist, name, kids, hint);
  const tag = h("span");
  const title = h("span", { class: "vm-session-title" });
  const session = h(
    "button",
    {
      type: "button",
      tabIndex: -1,
      onclick: (event) => {
        event.stopPropagation();
        openProcSession(view.data.node.proc);
      },
    },
    tag,
    title,
  );
  const pidCell = h("span", { class: "c-pid num dim" });
  const user = h("span", { class: "c-user dim" });
  const cpu = h("span", { class: "c-cpu num vm-meter" });
  const mem = h("span", { class: "c-mem num vm-meter" });
  const time = h("span", { class: "c-time num dim" });
  const more = lucideButton(Ellipsis, "更多操作", () => procMenu(more, pid));
  more.tabIndex = -1;
  const row = h(
    "div",
    {
      class: "vm-grid vm-row",
      role: "treeitem",
      tabIndex: -1,
      onclick: () => toggleDetail(pid),
      oncontextmenu: (event) => {
        event.preventDefault();
        ui.focusPid = pid;
        procMenu(row, pid, { x: event.clientX, y: event.clientY });
      },
    },
    nameCell,
    h("span", { class: "c-session vm-session-cell" }, session),
    pidCell,
    user,
    cpu,
    mem,
    time,
    h("span", { class: "vm-more" }, more),
  );
  const item = h("div", { class: "vm-item" }, row);
  item.dataset.pid = String(pid);
  const view: RowView = { data, item, row, nameCell, twist, name, kids, hint, session, tag, title, pid: pidCell, user, cpu, mem, time };
  return view;
}

function fillMeter(cell: HTMLElement, text: string, ratio: number, level: string, tip: string): void {
  setText(cell, text);
  setTitle(cell, tip);
  cell.style.setProperty("--fill", `${(Math.min(1, Math.max(0, ratio)) * 100).toFixed(0)}%`);
  cell.classList.toggle("idle", ratio <= 0);
  cell.classList.toggle("warn", level === "warn");
  cell.classList.toggle("danger", level === "danger");
}

function fillRow(view: RowView, item: Row, memPeak: number): void {
  view.data = item;
  const { node, depth, open } = item;
  const proc = node.proc;
  const branch = node.children.length > 0;
  const grouped = branch && !open;
  const cpu = grouped ? node.cpu : proc.cpu;
  const rss = grouped ? node.rssBytes : proc.rssBytes;
  const expanded = ui.expanded.has(proc.pid);
  const tool = sessionTool(proc);

  view.row.classList.toggle("active", expanded);
  view.row.classList.toggle("child", depth > 0);
  view.row.classList.toggle("context", ui.terms.length > 0 && !matched.has(proc.pid));
  view.row.classList.toggle("killing", ui.killing.has(proc.pid));
  view.row.setAttribute("aria-level", String(depth + 1));
  view.row.setAttribute("aria-selected", String(expanded));
  if (branch) view.row.setAttribute("aria-expanded", String(open));
  else view.row.removeAttribute("aria-expanded");

  view.nameCell.style.setProperty("--depth", String(Math.min(depth, 8)));
  view.twist.classList.toggle("open", open);
  view.twist.classList.toggle("leaf", !branch);
  view.twist.classList.toggle("gone", ui.mode === "list");
  view.twist.disabled = !branch;
  setTitle(view.twist, open ? "收起子进程" : "展开子进程");
  setMarked(view.name, procLabel(proc));
  setTitle(view.name, proc.command || proc.name);
  view.kids.hidden = !grouped;
  if (grouped) setText(view.kids, `${node.descendants} 个子进程`);
  setMarked(view.hint, procHint(proc));

  view.session.hidden = !tool;
  if (tool) {
    const full = sessionTitle(proc.sessionId);
    const cls = `vm-session ${tool.cls}`;
    if (view.session.className !== cls) view.session.className = cls;
    if (view.tag.className !== `tag ${tool.cls}`) view.tag.className = `tag ${tool.cls}`;
    setText(view.tag, tool.tag);
    setMarked(view.title, full);
    setTitle(view.session, `${tool.name} · ${full}\n点击打开会话`);
  }

  setMarked(view.pid, String(proc.pid));
  setMarked(view.user, proc.user);
  setTitle(view.user, proc.user);
  const tip = grouped ? `含 ${node.descendants} 个子进程的合计` : "";
  fillMeter(view.cpu, `${cpu}%`, cpu / 100, tone(cpu), tip);
  fillMeter(view.mem, bytes(rss), memPeak ? rss / memPeak : 0, "", tip);
  setText(view.time, duration(proc.elapsedSec));
  setTitle(view.time, uptime(proc.elapsedSec));

  if (expanded) {
    if (!view.detail) {
      view.detail = buildDetail();
      view.item.append(view.detail.node);
    }
    fillDetail(view.detail, item);
  } else if (view.detail) {
    view.detail.node.remove();
    view.detail = undefined;
  }
}

function buildDetail(): Detail {
  const cmd = h("div", { class: "vm-detail-cmd" });
  const facts = h("dl", { class: "vm-detail-facts" });
  const actions = h("div", { class: "vm-detail-actions" });
  return { node: h("div", { class: "vm-detail" }, cmd, facts, actions), cmd, facts, actions };
}

function fillDetail(detail: Detail, item: Row): void {
  const proc = item.node.proc;
  setMarked(detail.cmd, proc.command || proc.name);
  const parent = ui.stats?.processes.find((other) => other.pid === proc.ppid);
  const fact = (label: string, value: string | Node) => h("div", {}, h("dt", { textContent: label }), h("dd", {}, value));
  const parentLabel = parent ? `${procLabel(parent)}（${proc.ppid}）` : String(proc.ppid);
  const facts: [string, string][] = [
    ["PID", String(proc.pid)],
    ["状态", procState(proc.state)],
    ["线程", String(proc.threads)],
    ["用户", proc.user],
    ["已运行", uptime(proc.elapsedSec)],
    ...(item.node.children.length
      ? ([
          ["自身占用", `${proc.cpu}% · ${bytes(proc.rssBytes)}`],
          [`整组（${item.node.descendants + 1} 个进程）`, `${item.node.cpu}% · ${bytes(item.node.rssBytes)}`],
        ] as [string, string][])
      : []),
  ];
  keyed(detail.facts, [parentLabel, facts], () => [
    fact("父进程", parent ? h("button", { type: "button", class: "vm-link", title: "定位到父进程", textContent: parentLabel, onclick: () => reveal(proc.ppid) }) : parentLabel),
    ...facts.map(([label, value]) => fact(label, value)),
  ]);
  const blocked = killReason(proc);
  const killing = ui.killing.has(proc.pid);
  const latest = () => views.get(proc.pid)?.data.node.proc ?? proc;
  keyed(detail.actions, [blocked, killing, proc.sessionId], () => [
    button("复制命令", () => copy(latest().command || latest().name, "命令"), { icon: Copy, cls: "small" }),
    button("复制 PID", () => copy(String(proc.pid), " PID"), { icon: Copy, cls: "small" }),
    proc.sessionId && button("打开会话", () => openProcSession(latest()), { icon: ExternalLink, cls: "small" }),
    h("span", { class: "spacer" }),
    killing
      ? h("span", { class: "vm-detail-note" }, h("span", { class: "spinner" }), "正在结束…")
      : blocked
        ? h("span", { class: "vm-detail-note", textContent: blocked })
        : h(
            "span",
            { class: "vm-detail-kill" },
            button("结束进程", () => void killProc(latest(), false), { icon: CircleStop, cls: "small danger" }),
            button("强制结束", () => void killProc(latest(), true), { icon: OctagonX, cls: "small danger" }),
          ),
  ]);
}

// ---------- 键盘 ----------

function syncTabStop(): void {
  const stop = views.has(ui.focusPid) ? ui.focusPid : rows[0]?.node.proc.pid;
  for (const [pid, view] of views) {
    const index = pid === stop ? 0 : -1;
    if (view.row.tabIndex !== index) view.row.tabIndex = index;
  }
}

function focusRow(pid: number, block: ScrollLogicalPosition = "nearest"): void {
  const view = views.get(pid);
  if (!view) return;
  ui.focusPid = pid;
  syncTabStop();
  view.row.focus({ preventScroll: true });
  view.row.scrollIntoView({ block });
}

function onRowKey(event: KeyboardEvent): void {
  const target = event.target as HTMLElement;
  if (!target.classList.contains("vm-row") || event.metaKey || event.ctrlKey || event.altKey) return;
  const pid = Number(target.parentElement?.dataset.pid);
  const index = rows.findIndex((row) => row.node.proc.pid === pid);
  const item = rows[index];
  if (!item) return;
  const move = (to: number) => {
    const next = rows[Math.max(0, Math.min(rows.length - 1, to))];
    if (next) focusRow(next.node.proc.pid);
  };
  switch (event.key) {
    case "ArrowDown":
      move(index + 1);
      break;
    case "ArrowUp":
      if (index === 0) page().search.focus();
      else move(index - 1);
      break;
    case "PageDown":
      move(index + 10);
      break;
    case "PageUp":
      move(index - 10);
      break;
    case "Home":
      move(0);
      break;
    case "End":
      move(rows.length - 1);
      break;
    case "ArrowRight":
      if (item.node.children.length && !item.open) toggleTree(item);
      else if (item.open) move(index + 1);
      break;
    case "ArrowLeft":
      if (item.open) toggleTree(item);
      else if (item.depth > 0) {
        for (let i = index - 1; i >= 0; i--) {
          if (rows[i]!.depth < item.depth) {
            move(i);
            break;
          }
        }
      }
      break;
    case "Enter":
    case " ":
      toggleDetail(pid);
      break;
    case "Escape":
      if (ui.expanded.has(pid)) toggleDetail(pid);
      else target.blur();
      break;
    case "ContextMenu": {
      const rect = target.getBoundingClientRect();
      procMenu(target, pid, { x: rect.left + 40, y: rect.bottom });
      break;
    }
    default:
      return;
  }
  event.preventDefault();
}

// ---------- 绘制 ----------

function syncSearch(): void {
  const { search, clear, kbd } = page();
  clear.hidden = !search.value;
  kbd.hidden = !!search.value;
}

function paintTable(): void {
  const p = page();
  const tally = computeRows();
  syncSearch();

  for (const { id, node, count } of p.filters) {
    node.classList.toggle("active", ui.filter === id);
    node.classList.toggle("zero", !tally[id] && ui.filter !== id);
    node.setAttribute("aria-pressed", String(ui.filter === id));
    setText(count, String(tally[id]));
  }
  for (const { id, node } of p.modes) {
    node.classList.toggle("active", ui.mode === id);
    node.setAttribute("aria-pressed", String(ui.mode === id));
  }
  p.foldAll.hidden = ui.mode === "list";
  p.scroller.classList.toggle("flat", ui.mode === "list");
  p.foldAll.disabled = !forest.some((node) => node.children.length);
  const open = anyOpen();
  const foldTitle = open ? "收起全部" : "展开全部";
  if (p.foldAll.title !== foldTitle) {
    p.foldAll.title = foldTitle;
    p.foldAll.setAttribute("aria-label", foldTitle);
    p.foldAll.replaceChildren(lucide(open ? ChevronsDownUp : ChevronsUpDown));
  }
  for (const col of p.columns) {
    const active = ui.sortKey === col.key;
    col.node.classList.toggle("active", active);
    keyed(col.arrow, active ? ui.sortDir : 0, () => (active ? [lucide(ui.sortDir < 0 ? ArrowDown : ArrowUp)] : []));
  }

  p.cpu.sort?.classList.toggle("on", ui.sortKey === "cpu" && ui.sortDir < 0);
  p.mem.sort?.classList.toggle("on", ui.sortKey === "rssBytes" && ui.sortDir < 0);

  const active = document.activeElement as HTMLElement | null;
  const focused = active && p.body.contains(active) ? active : undefined;
  const memPeak = Math.max(0, ...forest.map((node) => node.rssBytes));
  const keep = new Map(rows.map((item) => [item.node.proc.pid, item.node.proc.startTime]));
  for (const [pid, view] of views) {
    if (keep.get(pid) === view.data.node.proc.startTime) continue;
    view.item.remove();
    views.delete(pid);
  }
  rows.forEach((item, index) => {
    const proc = item.node.proc;
    let view = views.get(proc.pid);
    if (!view) {
      view = buildRow(item);
      views.set(proc.pid, view);
    }
    fillRow(view, item, memPeak);
    const current = p.body.children[index];
    if (current !== view.item) p.body.insertBefore(view.item, current ?? null);
  });
  syncTabStop();
  if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });

  const filtered = ui.terms.length > 0 || ui.filter !== "all";
  p.none.hidden = rows.length > 0;
  if (!rows.length) {
    const filterName = FILTERS.find(([id]) => id === ui.filter)?.[1] ?? "";
    const message = !ui.stats ? "正在读取进程列表" : ui.terms.length ? "没有匹配的进程" : ui.filter !== "all" ? `当前没有${filterName}进程` : "没有进程";
    keyed(p.none, [message, filtered, !!ui.stats], () =>
      !ui.stats
        ? [h("span", { class: "spinner" }), h("span", { textContent: message })]
        : [
            lucide(Search),
            h("span", { textContent: message }),
            filtered &&
              button("查看全部进程", () => {
                ui.filter = "all";
                savePrefs();
                if (ui.query) setQuery("");
                else rearrange(true);
              }, { cls: "small" }),
          ],
    );
  }

  const total = ui.stats?.processes.length ?? 0;
  const scope = filtered ? `匹配 ${matched.size} / ${total} 个进程` : `共 ${total} 个进程`;
  setText(p.countText, !ui.stats ? "" : ui.mode === "tree" && forest.length ? `${scope} · ${forest.length} 组` : scope);
}

function paintEmpty(key: unknown, build: () => { icon?: IconNode; busy?: boolean; title: string; text: string; action?: HTMLElement }): void {
  const p = page();
  p.empty.hidden = false;
  p.live.hidden = true;
  ui.hover = false;
  ui.frozen = new Map();
  keyed(p.empty, key, () => {
    const { icon, busy, title, text, action } = build();
    return [
      h("span", { class: "vm-empty-icon" }, busy || !icon ? h("span", { class: "spinner" }) : lucide(icon)),
      h("strong", { textContent: title }),
      h("p", { class: "muted", textContent: text }),
      action,
    ];
  });
}

function togglePause(): void {
  ui.paused = !ui.paused;
  if (ui.paused) stopPoll();
  else startPoll();
  paint();
}

function paintTools(): void {
  const tools = $("page-tools");
  const canPause = !!state.status?.vm.running && !!ui.stats && state.status.channel?.state !== "lost";
  const key = `vm:${canPause}:${ui.paused}`;
  // 网络检查页共用这块区域，按当前内容判断是否要重建。
  if (tools.firstElementChild?.getAttribute("data-vm") === key) return;
  const adjust = button("调整资源", () => show("settings", { settingsTab: "vm" }), { icon: SlidersHorizontal, cls: "small", title: "调整 CPU、内存、磁盘和交换区" });
  const pause = button(ui.paused ? "继续刷新" : "暂停刷新", togglePause, {
    icon: ui.paused ? Play : Pause,
    cls: ui.paused ? "small primary" : "small",
  });
  const nodes = canPause ? [pause, adjust] : [adjust];
  nodes[0]!.dataset.vm = key;
  tools.replaceChildren(...nodes);
}

function paintSummary(): void {
  const p = page();
  const stats = ui.stats;
  const vm = state.status?.vm;
  p.live.classList.toggle("loading", !stats);
  p.live.classList.toggle("paused", ui.paused);
  p.statusDot.className = `dot ${!stats ? "off" : ui.error || ui.paused ? "warn" : "on"}`;
  setText(p.statusText, !stats ? "正在读取虚拟机状态" : ui.paused ? "已暂停刷新" : ui.error ? "刷新失败" : "运行中");
  p.uptimeText.hidden = p.specText.hidden = !stats;
  if (stats) {
    const cpus = vm?.appliedCpus || stats.cpus || 0;
    const mib = vm?.appliedMemoryMiB;
    const memory = mib ? `${(mib / 1024).toFixed(mib % 1024 ? 1 : 0)} GB` : bytes(stats.memory.totalBytes);
    setText(p.uptimeText, `已运行 ${uptime(stats.uptimeSec)}`);
    setText(p.specText, `${cpus} 核 / ${memory}`);
  }
  setText(p.refreshText, !stats ? "" : ui.paused ? `数据停留在 ${new Date(ui.fetchedAt).toLocaleTimeString()}` : `每 ${POLL_MS / 1000} 秒自动刷新`);

  p.banner.hidden = !(ui.error && stats);
  if (ui.error && stats) setText(p.bannerText, `数据已过期：${ui.error}`);
}

function paintMetrics(): void {
  const p = page();
  const stats = ui.stats;
  if (!stats) {
    for (const card of [p.cpu, p.mem, p.disk]) fillMetric(card, { value: "—", share: "", used: 0, detail: "读取中" });
    p.cpuChart.update([]);
    p.memChart.update([]);
    setText(p.diskHost, "—");
    return;
  }
  const { memory, disk } = stats;
  const load = stats.load.map((n) => n.toFixed(2));
  fillMetric(p.cpu, {
    value: `${stats.cpu.total}%`,
    total: `${stats.cpus} 核`,
    share: `峰值 ${Math.round(Math.max(stats.cpu.total, ...ui.historyCpu))}%`,
    used: stats.cpu.total,
    detail: `负载 ${load.join(" · ")}`,
    tip: `平均负载：1 分钟 ${load[0]}，5 分钟 ${load[1]}，15 分钟 ${load[2]}`,
  });
  p.cpuChart.update(ui.historyCpu);

  const memPct = pct(memory.usedBytes, memory.totalBytes);
  const swap = memory.swapTotalBytes ? `交换区 ${bytes(memory.swapUsedBytes)} / ${bytes(memory.swapTotalBytes)}` : "未启用交换区";
  fillMetric(p.mem, {
    value: bytes(memory.usedBytes),
    total: `/ ${bytes(memory.totalBytes)}`,
    share: `${Math.round(memPct)}%`,
    used: memPct,
    extra: pct(memory.cachedBytes, memory.totalBytes),
    detail: `缓存 ${bytes(memory.cachedBytes)} · ${swap}`,
    tip: `已用 ${bytes(memory.usedBytes)}，可用 ${bytes(memory.availableBytes)}，缓存 ${bytes(memory.cachedBytes)}（进度条浅色部分），${swap}`,
  });
  p.memChart.update(ui.historyMem);

  const diskPct = pct(disk.usedBytes, disk.totalBytes);
  fillMetric(p.disk, {
    value: bytes(disk.usedBytes),
    total: `/ ${bytes(disk.totalBytes)}`,
    share: `${Math.round(diskPct)}%`,
    used: diskPct,
    detail: diskPct >= 80 ? `仅剩 ${bytes(disk.availableBytes)}，可在“调整资源”中扩容` : `可用 ${bytes(disk.availableBytes)}`,
  });
  setText(p.diskHost, disk.hostAllocatedBytes == null ? "未知" : bytes(disk.hostAllocatedBytes));
}

let trafficPainted = false;

function paintTraffic(): void {
  const status = state.status;
  if (!status || (ui.paused && trafficPainted)) return;
  trafficPainted = true;
  const p = page();
  const { rate, rateHistory } = state;
  const offline = status.phase === "paused" || status.phase === "blocked";
  setText(p.latencyText, offline ? phaseName[status.phase] : status.latency == null ? "延迟 —" : `延迟 ${status.latency} ms`);
  p.latency.classList.toggle("warn", offline);
  fillFlow(p.down, rate.down, status.traffic.down, rateHistory.map((item) => item.down));
  fillFlow(p.up, rate.up, status.traffic.up, rateHistory.map((item) => item.up));
}

function resetStats(): void {
  ui.stats = undefined;
  ui.error = "";
  ui.paused = false;
  ui.historyCpu = [];
  ui.historyMem = [];
  ui.expanded.clear();
  ui.openTrees.clear();
  ui.frozen = new Map();
}

function paint(): void {
  page();
  const status = state.status;
  if (status && !status.vm.running && (ui.stats || ui.error)) resetStats();
  paintTools();
  if (!status) {
    paintEmpty("offline", () => ({ icon: Unplug, title: "守护进程未连接", text: "连接恢复后会自动显示虚拟机状态。" }));
    return;
  }
  if (!status.vm.running) {
    const starting = status.phase === "starting";
    paintEmpty(["stopped", starting, starting && status.message], () =>
      starting
        ? { busy: true, title: "虚拟机启动中", text: status.message || "启动完成后会自动显示。" }
        : {
            icon: Server,
            title: "虚拟机未启动",
            text: "启动后可查看 CPU、内存、磁盘、网络流量和进程。",
            action: button("启动环境", () => start("/up"), { icon: Power, cls: "primary" }),
          },
    );
    return;
  }
  if (status.channel?.state === "lost") {
    const waiting = status.channel.action === "restart";
    paintEmpty(["lost", status.message, waiting], () => ({
      icon: Unplug,
      busy: waiting,
      title: "无法连接虚拟机",
      text: status.message,
      action: waiting ? undefined : button("立即重启", () => start("/vm/restart"), { icon: RotateCw, cls: "primary" }),
    }));
    return;
  }
  if (!ui.stats && ui.error) {
    paintEmpty(["error", ui.error], () => ({
      icon: TriangleAlert,
      title: "读取虚拟机状态失败",
      text: ui.error,
      action: button("重试", () => void refreshNow(), { icon: RotateCw }),
    }));
    return;
  }
  const p = page();
  p.empty.hidden = true;
  p.live.hidden = false;
  paintSummary();
  paintMetrics();
  paintTraffic();
  paintTable();
}

// ---------- 轮询 ----------

async function refreshNow(): Promise<void> {
  const { retry } = page();
  retry.disabled = true;
  if (!ui.stats) {
    ui.error = "";
    paint();
  }
  await tick(true);
  retry.disabled = false;
}

async function fetchStats(): Promise<void> {
  try {
    const stats = await window.cagemate.api<HostVmStats>("GET", "/vm/stats");
    // 请求途中点了暂停，就保留暂停那一刻的数据。
    if (ui.paused && !forced) return;
    const now = Date.now();
    const restarted = !!ui.stats && stats.uptimeSec < ui.stats.uptimeSec;
    if (restarted) {
      const paused = ui.paused;
      resetStats();
      ui.paused = paused;
    } else if (now - ui.fetchedAt > HISTORY_GAP_MS) {
      ui.historyCpu = [];
      ui.historyMem = [];
    }
    ui.stats = stats;
    ui.fetchedAt = now;
    ui.error = "";
    ui.historyCpu = [...ui.historyCpu, stats.cpu.total].slice(-HISTORY);
    ui.historyMem = [...ui.historyMem, pct(stats.memory.usedBytes, stats.memory.totalBytes)].slice(-HISTORY);
    const alive = new Set(stats.processes.map((proc) => proc.pid));
    for (const set of [ui.expanded, ui.openTrees]) for (const pid of set) if (!alive.has(pid)) set.delete(pid);
  } catch (err) {
    if (ui.paused && !forced) return;
    ui.error = errorText(err);
  } finally {
    inflight = undefined;
    forced = false;
    if (state.view === "vm") paint();
  }
}

function tick(force = false): Promise<void> {
  if (inflight) {
    forced ||= force;
    return inflight;
  }
  if (state.view !== "vm" || document.hidden || (ui.paused && !force)) return Promise.resolve();
  if (!state.status?.vm.running) {
    paint();
    return Promise.resolve();
  }
  forced = force;
  inflight = fetchStats();
  return inflight;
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
  if (state.view !== "vm") {
    stopPoll();
    ui.hover = false;
    ui.frozen = new Map();
    if (state.status && !state.status.vm.running && (ui.stats || ui.error)) resetStats();
    return;
  }
  paint();
  if (document.hidden || ui.paused) stopPoll();
  else startPoll();
}

document.addEventListener("visibilitychange", () => {
  if (state.view !== "vm") return;
  if (document.hidden) stopPoll();
  else if (!ui.paused) startPoll();
});

document.addEventListener("keydown", (event) => {
  if (state.view !== "vm" || !pageRef || pageRef.live.hidden || event.isComposing) return;
  if (document.querySelector("body > .dialog-mask, body > .menu")) return;
  const find = (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.code === "KeyF";
  const typing = (event.target as HTMLElement).closest?.("input, textarea, [contenteditable]");
  const slash = event.key === "/" && !typing && !event.metaKey && !event.ctrlKey;
  if (!find && !slash) return;
  event.preventDefault();
  pageRef.search.focus();
  pageRef.search.select();
});
