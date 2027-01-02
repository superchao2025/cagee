// 工作区右上角的会话列表：历史会话、内置任务和回收站，按周分隔。
import { Trash2 } from "lucide";
import type { Status } from "../core/daemon";
import { groupByWeek } from "../core/weeks";
import type { TerminalInfo } from "../main/terminals";
import { tabId } from "../core/workspaceTabs";
import {
  askRenameConversation,
  chatStatus,
  openChat,
  purgeConversations,
  removeConversation,
  restoreConversation,
  scopeConversations,
  type Conversation,
} from "./chatView";
import { h, keyed, menu } from "./dom";
import { lucideButton } from "./lucideIcon";
import { ago, isBuiltin, isBuiltinRecord, pendingSessions, recordTitle, sessionItems, terminalTitle, trashSessions } from "./sessionActions";
import { changed, closeOpenSession, closeTerminal, openSession, purgeSessions, toolClass, toolName, toolTag } from "./store";
import { recordOf, revealTerminal, scopeTerminals, terminalTabId, workspace } from "./workspaceState";

export type HistoryMode = "history" | "builtin" | "trash";

const TITLES: Record<HistoryMode, string> = { history: "历史会话", builtin: "内置任务", trash: "回收站" };
const EMPTY: Record<HistoryMode, string> = { history: "没有历史会话", builtin: "没有内置任务会话", trash: "回收站是空的" };

let open: { node: HTMLElement; scope: string; mode: HistoryMode } | undefined;

export const historyMode = (): HistoryMode | undefined => open?.mode;

export function hiddenTerminals(scope: string): TerminalInfo[] {
  return scopeTerminals(scope).filter((item) => workspace.hidden.has(terminalTabId(item)));
}

/** 没有开着标签的对话。 */
export function closedConversations(scope: string): Conversation[] {
  const order = workspace.tabs[scope]?.order ?? [];
  return scopeConversations(scope).filter((item) => item.open && !order.includes(tabId("chat", item.chainId)));
}

/** 看不到的会话里有需要处理的事项时，对应按钮显示提醒点。 */
export function historyAttention(scope: string, mode: "history" | "builtin"): boolean {
  const builtin = mode === "builtin";
  const terminals = hiddenTerminals(scope).some((item) => isBuiltin(item) === builtin && (item.limit || item.limitWait));
  return terminals || closedConversations(scope).some((item) => isBuiltinRecord(item.latest) === builtin && chatStatus(item.chainId)?.waiting);
}

export function closeHistory(): void {
  if (!open) return;
  open.node.remove();
  open = undefined;
  for (const button of document.querySelectorAll("[data-history]")) button.classList.remove("active");
  removeEventListener("mousedown", outside, true);
  removeEventListener("keydown", escape, true);
  removeEventListener("resize", closeHistory);
}

function outside(event: Event): void {
  const target = event.target as Element;
  // 右键菜单和确认框开在面板外，点它们不关面板。
  if (!open || open.node.contains(target) || target.closest?.(".menu, .dialog-mask")) return;
  // 点列表按钮由按钮自己切换。
  if (target.closest?.("[data-history]")) return;
  closeHistory();
}

function escape(event: KeyboardEvent): void {
  if (event.key !== "Escape" || document.querySelector(".menu, .dialog-mask")) return;
  event.preventDefault();
  event.stopPropagation();
  closeHistory();
}

/** 点同一个按钮收起，点另一个切换列表。 */
export function toggleHistory(anchor: HTMLElement, scope: string, mode: HistoryMode): void {
  const same = open?.mode === mode;
  closeHistory();
  if (same) return;
  const node = h("div", { class: "ws-history" });
  document.body.append(node);
  open = { node, scope, mode };
  anchor.classList.add("active");
  const rect = anchor.getBoundingClientRect();
  node.style.top = `${rect.bottom + 4}px`;
  node.style.left = `${Math.max(8, Math.min(rect.right - node.offsetWidth, window.innerWidth - node.offsetWidth - 8))}px`;
  addEventListener("mousedown", outside, true);
  addEventListener("keydown", escape, true);
  addEventListener("resize", closeHistory);
  renderHistory(scope);
}

interface Entry {
  time: number;
  /** 变化时重绘列表。 */
  signature: unknown[];
  render: () => HTMLElement;
}

function row(options: {
  label: string;
  agent: Status["sessions"][number]["agent"];
  cli?: Status["sessions"][number]["cli"];
  dot: string;
  time: number;
  onclick: (event: MouseEvent) => void;
  onmenu: (event: MouseEvent) => void;
  remove: { title: string; action: () => void };
}): HTMLElement {
  return h(
    "div",
    {
      class: "row session",
      title: options.label,
      onclick: options.onclick,
      oncontextmenu: (event: MouseEvent) => {
        event.preventDefault();
        options.onmenu(event);
      },
    },
    options.dot === "busy" ? h("span", { class: "spinner", title: "正在执行" }) : h("span", { class: `dot ${options.dot}` }),
    h("span", { class: "label", textContent: options.label }),
    h("span", {
      class: `tag ${toolClass(options.agent, options.cli)}`,
      textContent: toolTag(options.agent, options.cli),
      title: toolName(options.agent, options.cli),
    }),
    h("span", { class: "meta", textContent: ago(options.time) }),
    h("span", { class: "actions" }, lucideButton(Trash2, options.remove.title, options.remove.action)),
  );
}

function popup(event: MouseEvent, items: Parameters<typeof menu>[1]): void {
  menu(event.currentTarget as HTMLElement, items, false, false, { x: event.clientX, y: event.clientY });
}

const REMOVE = "删除（移到回收站）";
const PURGE = "彻底删除";

function terminalEntry(info: TerminalInfo): Entry {
  const record = recordOf(info);
  const time = record?.updatedAt ?? Date.now();
  const label = terminalTitle(info);
  const dot = info.limit || info.limitWait ? "warn" : info.busy ? "busy" : info.running ? "on" : "off";
  return {
    time,
    signature: [info.id, info.sessionId, label, dot, record?.updatedAt],
    render: () => {
      const remove = () => closeTerminal(info);
      return row({
        label,
        agent: info.agent,
        cli: info.cli,
        dot,
        time,
        onclick: () => {
          revealTerminal(info);
          closeHistory();
          changed();
        },
        onmenu: (event) =>
          popup(event, [
            ...(info.sessionId ? sessionItems({ id: info.sessionId, agent: info.agent, cli: info.cli, cwd: info.cwd }, info) : []),
            { label: "删除会话", action: remove },
          ]),
        remove: { title: REMOVE, action: remove },
      });
    },
  };
}

function recordEntry(session: Status["sessions"][number]): Entry {
  const label = recordTitle(session);
  return {
    time: session.updatedAt,
    signature: [session.id, label, session.updatedAt],
    render: () => {
      const remove = () => closeOpenSession(session);
      return row({
        label,
        agent: session.agent,
        cli: session.cli,
        dot: "off",
        time: session.updatedAt,
        onclick: () => {
          closeHistory();
          openSession(session.agent, session.cwd, session.id, undefined, session.cli);
        },
        onmenu: (event) => popup(event, [...sessionItems(session), { label: "删除会话", action: remove }]),
        remove: { title: REMOVE, action: remove },
      });
    },
  };
}

function chatEntry(scope: string, item: Conversation): Entry {
  const status = chatStatus(item.chainId);
  const label = item.title || "新对话";
  const dot = status?.waiting ? "warn" : status?.busy ? "busy" : status ? "on" : "off";
  return {
    time: item.updatedAt,
    signature: [item.chainId, label, dot, item.updatedAt],
    render: () => {
      const remove = () => void removeConversation(item);
      return row({
        label,
        agent: item.latest.agent,
        cli: item.latest.cli,
        dot,
        time: item.updatedAt,
        onclick: () => {
          closeHistory();
          openChat(scope, item.chainId);
        },
        onmenu: (event) =>
          popup(event, [
            { label: "重命名", action: () => void askRenameConversation(item) },
            { label: "删除对话", action: remove },
          ]),
        remove: { title: REMOVE, action: remove },
      });
    },
  };
}

function deletedRecordEntry(session: Status["sessions"][number]): Entry {
  const label = recordTitle(session);
  return {
    time: session.updatedAt,
    signature: [session.id, label, session.updatedAt],
    render: () => {
      const purge = () => void purgeSessions([session.id], "彻底删除这个会话？虚拟机里的对话也会删除，无法恢复。");
      return row({
        label,
        agent: session.agent,
        cli: session.cli,
        dot: "off",
        time: session.updatedAt,
        onclick: (event) => popup(event, sessionItems(session)),
        onmenu: (event) => popup(event, [...sessionItems(session), { label: PURGE, action: purge }]),
        remove: { title: PURGE, action: purge },
      });
    },
  };
}

function deletedChatEntry(item: Conversation): Entry {
  const label = item.title || "新对话";
  return {
    time: item.updatedAt,
    signature: [item.chainId, label, item.updatedAt],
    render: () => {
      const purge = () => {
        if (confirm("彻底删除这个对话？虚拟机里的记录也会删除，无法恢复。")) void purgeConversations([item.chainId]);
      };
      const actions = [
        { label: "恢复", action: () => void restoreConversation(item) },
        { label: PURGE, action: purge },
      ];
      return row({
        label,
        agent: item.latest.agent,
        cli: item.latest.cli,
        dot: "off",
        time: item.updatedAt,
        onclick: (event) => popup(event, actions),
        onmenu: (event) => popup(event, actions),
        remove: { title: PURGE, action: purge },
      });
    },
  };
}

function entries(scope: string, mode: HistoryMode): Entry[] {
  if (mode === "trash") {
    return [
      ...trashSessions(scope).map(deletedRecordEntry),
      ...scopeConversations(scope)
        .filter((item) => !item.open)
        .map(deletedChatEntry),
    ];
  }
  const builtin = mode === "builtin";
  return [
    // 已删除、终端还没收走的会话只在回收站里出现。
    ...scopeTerminals(scope)
      .filter((item) => isBuiltin(item) === builtin && recordOf(item)?.open !== false)
      .map(terminalEntry),
    ...pendingSessions(scope)
      .filter((item) => isBuiltinRecord(item) === builtin)
      .map(recordEntry),
    ...scopeConversations(scope)
      .filter((item) => item.open && isBuiltinRecord(item.latest) === builtin)
      .map((item) => chatEntry(scope, item)),
  ];
}

async function purgeAll(scope: string): Promise<void> {
  if (!confirm("清空回收站？其中的会话和虚拟机里的对话都会删除，无法恢复。")) return;
  const sessionIds = trashSessions(scope).map((item) => item.id);
  const chainIds = scopeConversations(scope)
    .filter((item) => !item.open)
    .map((item) => item.chainId);
  if (sessionIds.length) await purgeSessions(sessionIds);
  await purgeConversations(chainIds);
}

export function renderHistory(scope: string): void {
  if (!open) return;
  // 切换项目后面板内容已经无关。
  if (open.scope !== scope) {
    closeHistory();
    return;
  }
  const { node, mode } = open;
  const list = entries(scope, mode);
  keyed(node, [scope, mode, list.map((item) => item.signature), Math.floor(Date.now() / 60_000)], () => [
    h(
      "div",
      { class: "ws-history-head" },
      h("span", { textContent: TITLES[mode] }),
      mode === "trash" &&
        list.length > 0 &&
        h("button", { type: "button", textContent: "清空", onclick: () => void purgeAll(scope) }),
    ),
    !list.length && h("p", { class: "muted ws-history-empty", textContent: EMPTY[mode] }),
    ...groupByWeek(list, Date.now()).flatMap((group) => [
      h("div", { class: "section-label" }, group.label),
      ...group.items.map((item) => item.render()),
    ]),
  ]);
}
