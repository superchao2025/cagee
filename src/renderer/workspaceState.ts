// 工作区状态：当前项目、每个项目的中间标签、收起的对话和面板尺寸，保存在 localStorage。
import { GENERAL_AGENT_DIR, isGeneralSession } from "../core/quickActions";
import {
  activeAfterClose,
  activeTab,
  emptyTabs,
  mergeOrder,
  moveTab,
  parseTabId,
  pruneOrder,
  renameFileTabs,
  renameTab,
  tabId,
  visibleTabs,
  type TabState,
} from "../core/workspaceTabs";
import type { ChatActivity } from "../main/chats";
import type { ShellWhere } from "../main/shells";
import type { TerminalInfo } from "../main/terminals";
import { state } from "./store";

interface Saved {
  project: string;
  tabs: Record<string, TabState>;
  hidden: string[];
  treeOpen: boolean;
  treeWidth: number;
  shellOpen: boolean;
  shellHeight: number;
  shellWhere: ShellWhere;
}

const STORAGE_KEY = "workspace";
const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<Saved>;

export const workspace = {
  project: saved.project ?? "",
  tabs: saved.tabs ?? {},
  hidden: new Set(saved.hidden ?? []),
  treeOpen: saved.treeOpen ?? true,
  treeWidth: saved.treeWidth ?? 260,
  shellOpen: saved.shellOpen ?? false,
  shellHeight: saved.shellHeight ?? 240,
  shellWhere: saved.shellWhere ?? ("vm" as ShellWhere),
};

let written = localStorage.getItem(STORAGE_KEY) ?? "";

export function persistWorkspace(): void {
  const next = JSON.stringify({ ...workspace, hidden: [...workspace.hidden] } satisfies Saved);
  // 每次绘制都会走到这里，没有变化时不写。
  if (next === written) return;
  written = next;
  localStorage.setItem(STORAGE_KEY, next);
}

export const inside = (cwd: string, project: string): boolean => cwd === project || cwd.startsWith(`${project}/`);

/** 会话归到路径最深的那个项目。 */
export function projectOf(cwd: string, workspaces: string[]): string | undefined {
  return workspaces.filter((dir) => inside(cwd, dir)).sort((a, b) => b.length - a.length)[0];
}

/** 终端对应的会话记录；重启恢复的终端没带标记，要从记录里取。 */
export const recordOf = (info: TerminalInfo) => state.status?.sessions.find((item) => item.id === info.sessionId);

/** 会话归在哪一组：项目目录，或通用 Agent。 */
export function scopeOf(cwd: string, mcpInstall?: boolean): string | undefined {
  return isGeneralSession(cwd, mcpInstall) ? GENERAL_AGENT_DIR : projectOf(cwd, state.status?.config.workspaces ?? []);
}

export const terminalScope = (info: TerminalInfo): string | undefined => scopeOf(info.cwd, recordOf(info)?.mcpInstall);

export function scopeTerminals(scope: string): TerminalInfo[] {
  return state.terminals.filter((item) => item.kind === "session" && terminalScope(item) === scope);
}

/** 还没发出第一条消息的新对话。 */
export const CHAT_DRAFT = "new";
const CHAT_DRAFT_TAB = tabId("chat", CHAT_DRAFT);

/** 会话拿到 ID 之前暂用终端 ID。 */
export const terminalTabId = (info: TerminalInfo): string => tabId("agent", info.sessionId || info.id);

export function terminalOfTab(scope: string, id: string): TerminalInfo | undefined {
  return scopeTerminals(scope).find((item) => terminalTabId(item) === id);
}

const tabsFor = (scope: string): TabState => (workspace.tabs[scope] ??= emptyTabs());

const knownKeys = new Map<string, string>();

/** 会话刚拿到 ID（或换到另一个会话）时，标签和收起记录跟着换键。 */
function syncTabKeys(): void {
  for (const info of state.terminals) {
    if (info.kind !== "session") continue;
    const next = terminalTabId(info);
    const previous = knownKeys.get(info.id) ?? tabId("agent", info.id);
    knownKeys.set(info.id, next);
    if (previous === next) continue;
    for (const [scope, tabs] of Object.entries(workspace.tabs)) workspace.tabs[scope] = renameTab(tabs, previous, next);
    if (workspace.hidden.delete(previous)) workspace.hidden.add(next);
  }
}

/** 批量转换期间：只有这些会话的标签保留下来。 */
let keptTabs: ReadonlySet<string> | undefined;
export const keepConvertedTabs = (ids?: ReadonlySet<string>): void => void (keptTabs = ids);

/** 终端会话转成对话后，原来显示着的标签原位换成对话标签。 */
export function adoptConvertedTabs(): void {
  const chats = new Map((state.status?.chatSessions ?? []).filter((item) => item.open !== false).map((item) => [item.id, item.chainId || item.id]));
  if (!chats.size) return;
  for (const [scope, tabs] of Object.entries(workspace.tabs)) {
    let next = tabs;
    for (const id of tabs.order) {
      const tab = parseTabId(id);
      const chain = tab?.kind === "agent" ? chats.get(tab.key) : undefined;
      if (!tab || !chain) continue;
      const shown = !workspace.hidden.has(id) && (!keptTabs || keptTabs.has(tab.key));
      workspace.hidden.delete(id);
      next = shown ? renameTab(next, id, tabId("chat", chain)) : { ...next, order: next.order.filter((item) => item !== id) };
    }
    workspace.tabs[scope] = next;
  }
}

/** 当前要显示的标签和激活项。暂时缺席的当前项不改写，恢复后仍回到它。 */
export function tabsOf(scope: string): { visible: string[]; active: string } {
  syncTabKeys();
  adoptConvertedTabs();
  const tabs = tabsFor(scope);
  const live = scopeTerminals(scope).map(terminalTabId);
  let order = mergeOrder(tabs.order, live);
  if (state.status) {
    const open = state.status.sessions.filter((item) => item.open !== false).map((item) => tabId("agent", item.id));
    const chats = (state.status.chatSessions ?? []).filter((item) => item.open !== false).map((item) => tabId("chat", item.chainId || item.id));
    order = pruneOrder(order, new Set([...live, ...open, ...chats, CHAT_DRAFT_TAB]));
  }
  tabs.order = order;
  const visible = visibleTabs(order, live, workspace.hidden);
  return { visible, active: activeTab(visible, tabs.active) };
}

export function activateTab(scope: string, id: string): void {
  const tabs = tabsFor(scope);
  if (!tabs.order.includes(id)) tabs.order = [...tabs.order, id];
  tabs.active = id;
  workspace.hidden.delete(id);
  persistWorkspace();
}

/** 调整标签顺序，当前项不变。 */
export function reorderTab(scope: string, id: string, anchor: string, after: boolean): void {
  const { active } = tabsOf(scope);
  const tabs = tabsFor(scope);
  tabs.order = moveTab(tabs.order, id, anchor, after);
  // 没记下当前项时默认选最后一个，换了顺序要固定住原来那个。
  if (!tabs.order.includes(tabs.active)) tabs.active = active;
  persistWorkspace();
}

/** 运行中的对话，由对话视图维护。 */
export const chatActivity = new Map<string, ChatActivity>();

/** 在后台加一个标签，当前项不变。 */
export function addTab(scope: string, id: string): void {
  const { active } = tabsOf(scope);
  const tabs = tabsFor(scope);
  if (!tabs.order.includes(id)) tabs.order = [...tabs.order, id];
  tabs.active = active || id;
  workspace.hidden.delete(id);
  persistWorkspace();
}

/** 切到项目并激活某个标签。 */
export function revealTab(scope: string, id: string): void {
  workspace.project = scope;
  activateTab(scope, id);
}

/** 新对话发出第一条消息后，草稿标签换成正式对话。 */
export function renameChatDraft(scope: string, chainId: string): void {
  workspace.tabs[scope] = renameTab(tabsFor(scope), CHAT_DRAFT_TAB, tabId("chat", chainId));
  persistWorkspace();
}

export function revealTerminal(info: TerminalInfo): void {
  const scope = terminalScope(info);
  if (scope) revealTab(scope, terminalTabId(info));
}

/** 终端会话标签只收起，会话继续运行；对话和文件标签直接移除。 */
export function closeTab(scope: string, id: string): void {
  const { visible, active } = tabsOf(scope);
  const tabs = tabsFor(scope);
  tabs.active = activeAfterClose(visible, id, active);
  if (parseTabId(id)?.kind !== "agent") tabs.order = tabs.order.filter((item) => item !== id);
  else workspace.hidden.add(id);
  persistWorkspace();
}

export function renameFiles(from: string, to: string): void {
  for (const [scope, tabs] of Object.entries(workspace.tabs)) workspace.tabs[scope] = renameFileTabs(tabs, from, to);
  persistWorkspace();
}

/** 已删除文件或目录下的文件标签一并关掉。 */
export function removeFiles(target: string): void {
  for (const scope of Object.keys(workspace.tabs)) {
    for (const id of [...workspace.tabs[scope]!.order]) {
      const tab = parseTabId(id);
      if (tab?.kind === "file" && inside(tab.key, target)) closeTab(scope, id);
    }
  }
}
