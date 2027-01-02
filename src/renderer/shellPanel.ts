// 底部命令行面板：虚拟机 / Mac 两组，每个项目各自一套。
import { ChevronDown, Plus, X } from "lucide";
import { GENERAL_AGENT_DIR } from "../core/quickActions";
import { hostUrlForGuestLink } from "../core/hostLink";
import type { ShellInfo, ShellWhere } from "../main/shells";
import { $, h, keyed, toast } from "./dom";
import { lucide, lucideButton } from "./lucideIcon";
import { changed, refresh, show, start, state } from "./store";
import { inside, persistWorkspace, workspace } from "./workspaceState";
import { createPane, disposePane, loadPane, refreshPane, writePane, type Pane } from "./xtermPane";

let shells: ShellInfo[] = [];
const panes = new Map<string, Pane>();
/** 每个项目、每个位置当前选中的 shell。 */
const selected = new Map<string, string>();
const opening = new Set<string>();

const groupKey = (scope: string, where: ShellWhere) => `${where}\n${scope}`;

const group = (scope: string, where: ShellWhere) => shells.filter((item) => item.cwd === scope && item.where === where);

/** 虚拟机里打不开命令行的原因；可以打开时返回空串。 */
function blocked(scope: string, where: ShellWhere): { reason: string; canStart?: boolean } | undefined {
  if (where === "mac") return undefined;
  const status = state.status;
  if (!status) return { reason: "守护进程未连接" };
  if (!status.vm.running || status.phase === "starting" || status.phase === "installing") {
    const busy = status.phase === "starting" || status.phase === "installing";
    return { reason: busy ? "虚拟机启动中，稍后可以打开命令行" : "虚拟机未启动", canStart: !busy };
  }
  if (scope !== GENERAL_AGENT_DIR && !status.vm.workspaces.some((root) => inside(scope, root))) {
    return { reason: status.vm.liveShares ? "这个项目正在挂载到虚拟机，稍后可用" : "这个项目还没有挂载到虚拟机，重启环境后可用" };
  }
  return undefined;
}

async function openShell(scope: string, where: ShellWhere): Promise<void> {
  const key = groupKey(scope, where);
  if (opening.has(key)) return;
  opening.add(key);
  try {
    const id = await window.cagemate.shells.open({ where, cwd: scope, cols: 120, rows: 16 });
    selected.set(key, id);
    changed();
  } catch (err) {
    toast((err as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, ""));
  } finally {
    opening.delete(key);
  }
}

/** 展开面板或切换位置时，没有命令行就开一个。 */
export function ensureShell(scope: string): void {
  const where = workspace.shellWhere;
  if (!blocked(scope, where) && !group(scope, where).length) void openShell(scope, where);
}

export function toggleShellPanel(scope: string): void {
  workspace.shellOpen = !workspace.shellOpen;
  persistWorkspace();
  if (workspace.shellOpen) ensureShell(scope);
  changed();
}

function switchWhere(scope: string, where: ShellWhere): void {
  workspace.shellWhere = where;
  persistWorkspace();
  ensureShell(scope);
  changed();
}

async function openHostLink(url: string): Promise<void> {
  try {
    await refresh();
    const target = hostUrlForGuestLink(url, state.status?.ports ?? [], state.status?.config.forwardPorts ?? false);
    await window.cagemate.openHostLink(target);
  } catch (err) {
    toast((err as Error).message);
  }
}

function openLink(where: ShellWhere, url: string, event?: MouseEvent): void {
  if (!/^https?:\/\//i.test(url)) return;
  if (where === "mac") {
    void window.cagemate.openHostLink(url).catch((err: Error) => toast(err.message));
    return;
  }
  if (event && (event.ctrlKey || event.metaKey)) {
    void openHostLink(url);
    return;
  }
  void window.cagemate.openLink(url, "").catch((err: Error) => toast(err.message));
  show("browser");
}

function fitPane(pane: Pane): void {
  const box = $("ws-shell-body");
  if (box.clientWidth < 2 || box.clientHeight < 2) return;
  pane.fit.fit();
  refreshPane(pane);
}

function createShellPane(info: ShellInfo): Pane {
  const { id, where } = info;
  const pane = createPane({
    host: $("ws-shell-body"),
    onInput: (data) => window.cagemate.shells.input(id, data),
    onResize: (cols, rows) => window.cagemate.shells.resize(id, cols, rows),
    openLink: (url, event) => openLink(where, url, event),
  });
  panes.set(id, pane);
  void window.cagemate.shells.output(id).then((output) => {
    loadPane(pane, output);
    requestAnimationFrame(() => {
      fitPane(pane);
      pane.term.focus();
    });
  });
  return pane;
}

function renderHead(scope: string, current: string): void {
  const where = workspace.shellWhere;
  const items = group(scope, where);
  const creatable = !blocked(scope, where);
  keyed($("ws-shell-head"), [scope, where, current, items, creatable], () => {
    const segment = (value: ShellWhere, label: string) =>
      h("button", {
        type: "button",
        class: value === where ? "active" : "",
        textContent: label,
        onclick: () => switchWhere(scope, value),
      });
    const tabs = items.map((item) =>
      h(
        "div",
        {
          class: item.id === current ? "ws-shell-tab active" : "ws-shell-tab",
          onclick: () => {
            selected.set(groupKey(scope, where), item.id);
            changed();
          },
        },
        h("span", { class: item.running ? "dot on" : "dot off" }),
        h("span", { class: "label", textContent: `${item.name} ${item.seq}` }),
        item.where === "mac" && h("span", { class: "tag", textContent: "本机", title: "在 Mac 上执行，不经过检查网关" }),
        lucideButton(X, "结束命令行", () => window.cagemate.shells.close(item.id)),
      ),
    );
    return [
      h("div", { class: "ws-segment" }, segment("vm", "虚拟机"), segment("mac", "Mac")),
      h("div", { class: "ws-shell-tabs" }, ...tabs),
      creatable && lucideButton(Plus, "新建命令行", () => void openShell(scope, where)),
      h("span", { class: "spacer" }),
      lucideButton(ChevronDown, "收起命令行（Cmd+J）", () => toggleShellPanel(scope)),
    ];
  });
}

function renderEmpty(scope: string, count: number): void {
  const node = $("ws-shell-empty");
  const state_ = blocked(scope, workspace.shellWhere);
  node.hidden = count > 0;
  keyed(node, [scope, workspace.shellWhere, state_, count > 0], () => {
    if (count > 0) return [];
    if (state_) {
      return [
        h("span", { textContent: state_.reason }),
        state_.canStart && h("button", { type: "button", class: "primary", textContent: "启动环境", onclick: () => start("/up") }),
      ];
    }
    return [h("button", { type: "button", textContent: "新建命令行", onclick: () => void openShell(scope, workspace.shellWhere) })];
  });
}

/** 面板收起时只回收已关闭的终端。 */
export function renderShellPanel(scope: string): void {
  for (const [id, pane] of panes) {
    if (shells.some((item) => item.id === id)) continue;
    disposePane(pane);
    panes.delete(id);
  }
  if (!workspace.shellOpen || !scope) return;
  const where = workspace.shellWhere;
  const items = group(scope, where);
  const key = groupKey(scope, where);
  const current = items.find((item) => item.id === selected.get(key)) ?? items[items.length - 1];
  renderHead(scope, current?.id ?? "");
  renderEmpty(scope, items.length);
  const pane = current && (panes.get(current.id) ?? createShellPane(current));
  let switched = false;
  for (const other of panes.values()) {
    const visible = other === pane;
    if (visible && !other.element.classList.contains("current")) switched = true;
    other.element.classList.toggle("current", visible);
  }
  if (pane && switched) {
    requestAnimationFrame(() => {
      fitPane(pane);
      pane.term.focus();
    });
  }
}

export function fitShells(): void {
  for (const pane of panes.values()) fitPane(pane);
}

export function initShellPanel(): void {
  void window.cagemate.shells.list().then((list) => {
    shells = list;
    changed();
  });
  window.cagemate.shells.subscribe((event) => {
    if (event.type === "data") {
      const pane = panes.get(event.id);
      if (pane) writePane(pane, event.data);
      return;
    }
    shells = event.shells;
    changed();
  });
  new ResizeObserver(() => fitShells()).observe($("ws-shell-body"));
}
