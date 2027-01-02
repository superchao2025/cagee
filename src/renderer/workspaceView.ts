// 工作区：中间的对话与文件标签、右侧文件列表、底部命令行。
import {
  ArrowDownToLine,
  Bot,
  CodeXml,
  FileText,
  History,
  List,
  MessageSquare,
  MousePointer2,
  PanelBottom,
  PanelRight,
  Plus,
  Sparkles,
  X,
  Zap,
  type IconNode,
} from "lucide";
import type { Agent } from "../core/gateway/agents";
import { projectDisplayName, syncProjectTree } from "../core/projectGroups";
import { GENERAL_AGENT_DIR, GENERAL_AGENT_NAME } from "../core/quickActions";
import { isVmPath, vmPathOf } from "../core/vmPath";
import type { SessionCli } from "../core/sessions";
import { parseTabId, tabId } from "../core/workspaceTabs";
import type { TerminalInfo } from "../main/terminals";
import {
  askRenameConversation,
  chatStatus,
  conversations,
  openChat,
  removeConversation,
  renameConversation,
  renderChat,
  scopeConversations,
  type Conversation,
} from "./chatView";
import { $, h, keyed, menu, type MenuItem } from "./dom";
import { discardFile, handleEditorKey, isDirty, onDirtyChange, renameDrafts, renderFileEditor, discardUnder } from "./fileEditor";
import { renderFileTree } from "./fileTree";
import { closeHistory, hiddenTerminals, historyAttention, historyMode, renderHistory, toggleHistory, type HistoryMode } from "./historyPanel";
import { lucide, lucideButton, WheelieBin } from "./lucideIcon";
import {
  ago,
  isBuiltin,
  newSessionMenu,
  pendingSessions,
  recordTitle,
  sessionItems,
  showSessionInfo,
  terminalTitle,
} from "./sessionActions";
import { fitShells, initShellPanel, renderShellPanel, toggleShellPanel } from "./shellPanel";
import {
  act,
  changed,
  closeTerminal,
  openSession,
  terminalKinds,
  post,
  reconnectSession,
  sessionKinds,
  state,
  toolClass,
  toolName,
} from "./store";
import { onTerminalScroll, scrollTerminalToBottom, terminalAtBottom } from "./terminalView";
import {
  activateTab,
  CHAT_DRAFT,
  closeTab,
  persistWorkspace,
  removeFiles,
  renameFiles,
  revealTerminal,
  tabsOf,
  terminalOfTab,
  workspace,
} from "./workspaceState";

/** 中间列比这个窄时自动收起文件列表。 */
const MAIN_MIN_WIDTH = 420;
const SHELL_MIN_HEIGHT = 120;
const TREE_MIN_WIDTH = 180;

/** 正在改名的标签。 */
let editing = "";
let scrolledTo = "";

/** 切到项目；调用方负责切换到工作区视图。 */
export function selectProject(scope: string): void {
  workspace.project = scope;
  persistWorkspace();
}

/** 侧栏高亮用。 */
export const currentProject = (): string => workspace.project;

function scopeLabel(scope: string): string {
  if (scope === GENERAL_AGENT_DIR) return GENERAL_AGENT_NAME;
  const config = state.status?.config;
  if (!config) return scope.split("/").filter(Boolean).pop() ?? scope;
  return projectDisplayName(syncProjectTree(config.projectTree, config.workspaces), scope);
}

/** 项目被移除后退回第一个项目。 */
function ensureProject(): string {
  const roots = state.status?.config.workspaces;
  if (roots && workspace.project !== GENERAL_AGENT_DIR && !roots.includes(workspace.project)) {
    workspace.project = roots[0] ?? GENERAL_AGENT_DIR;
  }
  return workspace.project;
}

const toolIcons: Record<Agent | "grok", IconNode> = { claude: Sparkles, cursor: MousePointer2, codex: CodeXml, grok: Zap };

const toolGlyph = (agent: Agent, cli?: SessionCli): IconNode => toolIcons[cli === "grok" ? "grok" : agent];

const baseName = (file: string): string => file.slice(file.lastIndexOf("/") + 1);

interface TabView {
  id: string;
  label: string;
  title: string;
  kind: "agent" | "chat" | "file";
  info?: TerminalInfo;
  chat?: Conversation;
  builtin?: boolean;
  dirty?: boolean;
}

function tabViews(scope: string, ids: string[]): TabView[] {
  const chats = conversations();
  const names = ids.flatMap((id) => (parseTabId(id)?.kind === "file" ? [baseName(parseTabId(id)!.key)] : []));
  return ids.flatMap((id): TabView[] => {
    const tab = parseTabId(id);
    if (tab?.kind === "file") {
      const name = baseName(tab.key);
      // 同名文件带上所在目录区分。
      const duplicated = names.filter((item) => item === name).length > 1;
      const parent = vmPathOf(tab.key).split("/").slice(-2, -1)[0];
      return [{ id, kind: "file", label: duplicated && parent ? `${name} · ${parent}` : name, title: isVmPath(tab.key) ? `虚拟机 ${vmPathOf(tab.key)}` : tab.key, dirty: isDirty(tab.key) }];
    }
    if (tab?.kind === "chat") {
      const chat = chats.find((item) => item.chainId === tab.key);
      const label = chat?.title || "新对话";
      return [{ id, kind: "chat", label, title: label, chat }];
    }
    const info = terminalOfTab(scope, id);
    if (!info) return [];
    const label = terminalTitle(info);
    return [{ id, kind: "agent", label, title: `${label}\n${toolName(info.agent, info.cli)}`, info, builtin: isBuiltin(info) }];
  });
}

function requestClose(scope: string, id: string): void {
  const tab = parseTabId(id);
  if (tab?.kind === "file") {
    if (isDirty(tab.key) && !confirm("有未保存的修改，仍要关闭？")) return;
    discardFile(tab.key);
  }
  closeTab(scope, id);
  changed();
}

export function closeActiveTab(): boolean {
  const scope = workspace.project;
  const { active } = tabsOf(scope);
  if (!active) return false;
  requestClose(scope, active);
  return true;
}

function select(scope: string, id: string): void {
  activateTab(scope, id);
  changed();
}

const renamable = (view: TabView): boolean => !!(view.info?.sessionId || view.chat);

function commitRename(view: TabView, title: string): void {
  editing = "";
  const next = title.trim();
  if (next && next !== view.label) {
    if (view.chat) void renameConversation(view.chat.chainId, next);
    else void act(() => post("/sessions/title", { id: view.info!.sessionId, title: next }));
  }
  changed();
}

function renameInput(view: TabView): HTMLInputElement {
  const input = h("input", { class: "ws-tab-input", value: view.label, maxLength: 80 });
  input.onkeydown = (event) => {
    if (event.isComposing) return;
    if (event.key === "Enter") commitRename(view, input.value);
    else if (event.key === "Escape") commitRename(view, "");
    else return;
    event.preventDefault();
  };
  input.onblur = () => {
    if (editing === view.id) commitRename(view, input.value);
  };
  input.onclick = (event) => event.stopPropagation();
  queueMicrotask(() => {
    input.focus();
    input.select();
  });
  return input;
}

function startRename(view: TabView): void {
  if (!renamable(view)) return;
  editing = view.id;
  changed();
}

function tabMenu(event: MouseEvent, scope: string, view: TabView, visible: string[]): void {
  event.preventDefault();
  const others = visible.filter((id) => id !== view.id);
  const closeOthers: MenuItem = {
    label: "收起其他标签",
    disabled: !others.length,
    action: () => {
      for (const id of others) {
        const tab = parseTabId(id);
        // 有草稿的文件保留，避免批量关闭丢内容。
        if (tab?.kind === "file" && isDirty(tab.key)) continue;
        if (tab?.kind === "file") discardFile(tab.key);
        closeTab(scope, id);
      }
      select(scope, view.id);
    },
  };
  const info = view.info;
  const items: MenuItem[] = [];
  if (info) {
    items.push({ label: "重命名", action: () => startRename(view), disabled: !info.sessionId });
    if (info.sessionId) items.push(...sessionItems({ id: info.sessionId, agent: info.agent, cli: info.cli, cwd: info.cwd }, info));
    if (info.running) items.push({ label: "停止", action: () => window.cagemate.terminals.stop(info.id) });
    items.push(
      { label: "会话信息", action: () => showSessionInfo(info) },
      { label: "收起标签", action: () => requestClose(scope, view.id) },
      closeOthers,
      { label: "删除会话", action: () => closeTerminal(info) },
    );
  } else if (view.kind === "chat") {
    const chat = view.chat;
    items.push(
      { label: "重命名", action: () => (chat ? startRename(view) : undefined), disabled: !chat },
      { label: "收起标签", action: () => requestClose(scope, view.id) },
      closeOthers,
      { label: "删除对话", action: () => chat && void removeConversation(chat), disabled: !chat },
    );
  } else {
    const path = parseTabId(view.id)!.key;
    items.push(
      { label: "关闭", action: () => requestClose(scope, view.id) },
      closeOthers,
      { label: "复制路径", action: () => void window.cagemate.files.copyText(vmPathOf(path)) },
    );
    if (!isVmPath(path)) items.push({ label: "在访达中显示", action: () => void window.cagemate.files.reveal(path) });
  }
  items.push({
    label: state.split ? "收起浏览器" : "并排浏览器",
    action: () => {
      state.split = !state.split;
      changed();
    },
  });
  menu(event.currentTarget as HTMLElement, items, false, false, { x: event.clientX, y: event.clientY });
}

function tabStatus(view: TabView): HTMLElement {
  const info = view.info;
  if (view.kind === "file") return lucide(FileText);
  if (!info) {
    const status = view.chat && chatStatus(view.chat.chainId);
    if (status?.waiting) return h("span", { class: "dot warn", title: "等待确认" });
    if (status?.busy) return h("span", { class: "spinner", title: "正在回复" });
    const glyph = lucide(MessageSquare);
    if (view.chat) glyph.classList.add("ws-tool", toolClass(view.chat.latest.agent, view.chat.latest.cli));
    return glyph;
  }
  if (info.limit || info.limitWait) return h("span", { class: "dot warn", title: "待处理" });
  if (info.busy) return h("span", { class: "spinner", title: "正在执行" });
  const node = lucide(view.builtin ? Bot : toolGlyph(info.agent, info.cli));
  node.classList.add("ws-tool", toolClass(info.agent, info.cli));
  return node;
}

function tabNode(scope: string, view: TabView, active: string, visible: string[]): HTMLElement {
  const classes = ["ws-tab", view.kind];
  if (view.id === active) classes.push("active");
  if (view.dirty) classes.push("dirty");
  if (view.info && !view.info.running) classes.push("ended");
  const node = h(
    "div",
    {
      class: classes.join(" "),
      title: view.title,
      onclick: (event: MouseEvent) => {
        // 重绘会换掉节点，用点击次数判断双击。
        if (event.detail === 2) startRename(view);
        else select(scope, view.id);
      },
      onauxclick: (event: MouseEvent) => {
        if (event.button === 1) requestClose(scope, view.id);
      },
      oncontextmenu: (event: MouseEvent) => tabMenu(event, scope, view, visible),
    },
    tabStatus(view),
    editing === view.id ? renameInput(view) : h("span", { class: "label", textContent: view.label }),
    h(
      "span",
      { class: "ws-tab-close" },
      view.dirty && h("span", { class: "ws-dirty-dot" }),
      lucideButton(X, view.kind === "file" ? "关闭" : "收起（会话继续运行）", () => requestClose(scope, view.id)),
    ),
  );
  return node;
}

function renderTabs(scope: string, visible: string[], active: string): void {
  const views = tabViews(scope, visible);
  const box = $("ws-tabs");
  // 改名时不重绘，避免打断输入。
  if (editing && box.querySelector(".ws-tab-input")) return;
  const key = views.map((view) => [
    view.id,
    view.label,
    view.dirty,
    view.info?.busy,
    view.info?.running,
    !!(view.info?.limit || view.info?.limitWait),
    view.builtin,
    view.chat && chatStatus(view.chat.chainId),
    view.chat?.latest.agent,
  ]);
  keyed(box, [scope, active, editing, key], () => views.map((view) => tabNode(scope, view, active, visible)));
  const target = `${scope}\n${active}`;
  if (target !== scrolledTo) {
    scrolledTo = target;
    box.querySelector(".ws-tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

function listMenu(anchor: HTMLElement, scope: string, views: TabView[], active: string): void {
  if (!views.length) {
    menu(anchor, [{ label: "没有打开的标签", action: () => undefined, disabled: true }]);
    return;
  }
  menu(
    anchor,
    views.map((view) => ({ label: view.label, title: view.title, checked: view.id === active, action: () => select(scope, view.id) })),
    false,
    views.length > 8,
  );
}

function listButton(scope: string, mode: HistoryMode, glyph: IconNode, title: string, attention: boolean): HTMLButtonElement {
  const button = lucideButton(glyph, title, () => toggleHistory(button, scope, mode));
  button.dataset.history = mode;
  button.classList.toggle("active", historyMode() === mode);
  if (attention) button.append(h("span", { class: "ws-badge" }));
  return button;
}

function renderActions(scope: string, visible: string[], active: string): void {
  const attention = historyAttention(scope, "history");
  const builtinAttention = historyAttention(scope, "builtin");
  keyed($("ws-actions"), [scope, visible, active, attention, builtinAttention, historyMode(), workspace.shellOpen], () => {
    const list = lucideButton(List, "全部标签", () => listMenu(list, scope, tabViews(scope, visible), active));
    const plus = lucideButton(Plus, "新建会话", () => newSessionMenu(plus, scope));
    const shell = lucideButton(PanelBottom, "命令行（Cmd+J）", () => toggleShellPanel(scope));
    shell.classList.toggle("active", workspace.shellOpen);
    return [
      plus,
      listButton(scope, "history", History, "历史会话", attention),
      listButton(scope, "builtin", Bot, "内置任务", builtinAttention),
      listButton(scope, "trash", WheelieBin, "回收站", false),
      list,
      h("span", { class: "ws-divider" }),
      shell,
    ];
  });
}

function toggleTree(): void {
  workspace.treeOpen = !workspace.treeOpen;
  persistWorkspace();
  changed();
}

const treeToggle = lucideButton(PanelRight, "文件列表（Cmd+Option+B）", () => toggleTree());

/** 文件列表开关只有一个，始终在工作区最右端：展开时在文件列表头部，收起时在标签栏末尾。 */
function placeTreeToggle(): void {
  const shown = !$("ws-side").hidden;
  const host = shown ? $("files-side-head").querySelector(".ws-head-actions") : $("ws-actions");
  const title = `${shown ? "收起" : "展开"}文件列表（Cmd+Option+B）`;
  treeToggle.title = title;
  treeToggle.setAttribute("aria-label", title);
  if (host && host.lastElementChild !== treeToggle) host.append(treeToggle);
}

function renderResume(info: TerminalInfo | undefined): void {
  const ended = !!info && !info.running && !!info.sessionId;
  const node = $("ws-resume");
  node.hidden = !ended;
  keyed(node, [info?.id, ended], () => {
    if (!ended) return [];
    return [
      h("span", { textContent: "会话已结束，上面是保留的输出" }),
      h("button", { type: "button", class: "primary", textContent: "续接", onclick: () => reconnectSession(info!) }),
    ];
  });
}

function renderBottomButton(): void {
  const button = $<HTMLButtonElement>("ws-bottom");
  button.hidden = !state.terminalId || terminalAtBottom(state.terminalId);
}

function startCard(icon: IconNode, tone: string, label: string, onclick: () => void): HTMLElement {
  const glyph = lucide(icon);
  if (tone) glyph.classList.add("ws-tool", tone);
  return h("button", { type: "button", class: "ws-card", onclick }, glyph, h("span", { textContent: label }));
}

function recentRow(label: string, meta: string, onclick: () => void): HTMLElement {
  return h(
    "button",
    { type: "button", class: "ws-recent", onclick },
    h("span", { class: "label", textContent: label }),
    h("span", { class: "meta", textContent: meta }),
  );
}

function renderEmpty(scope: string, empty: boolean): void {
  const node = $("ws-empty");
  node.hidden = !empty;
  if (!empty) return;
  const accounts = sessionKinds();
  const kinds = terminalKinds();
  const hidden = hiddenTerminals(scope);
  const saved = [
    ...pendingSessions(scope).map((session) => ({
      label: recordTitle(session),
      updatedAt: session.updatedAt,
      open: () => openSession(session.agent, session.cwd, session.id, undefined, session.cli),
    })),
    ...scopeConversations(scope)
      .filter((item) => item.open)
      .map((item) => ({ label: item.title || "新对话", updatedAt: item.updatedAt, open: () => openChat(scope, item.chainId) })),
  ].sort((a, b) => b.updatedAt - a.updatedAt);
  const key = [
    scope,
    scopeLabel(scope),
    accounts,
    kinds,
    hidden.map((item) => [item.id, terminalTitle(item), item.busy, item.running]),
    saved.map((item) => [item.label, item.updatedAt]),
    !!state.status,
  ];
  keyed(node, key, () => {
    const recent = [
      ...hidden.map((info) =>
        recentRow(terminalTitle(info), info.busy ? "正在执行" : info.running ? "运行中" : "已结束", () => {
          revealTerminal(info);
          changed();
        }),
      ),
      ...saved.map((item) => recentRow(item.label, ago(item.updatedAt), item.open)),
    ].slice(0, 6);
    return [
      h("h2", { textContent: scopeLabel(scope) }),
      accounts.length
        ? h(
            "div",
            { class: "ws-cards" },
            startCard(MessageSquare, "", "新对话", () => openChat(scope, CHAT_DRAFT)),
            ...kinds.map(({ agent, cli }) =>
              startCard(toolGlyph(agent, cli), toolClass(agent, cli), `${toolName(agent, cli)} 终端`, () => openSession(agent, scope, undefined, undefined, cli)),
            ),
          )
        : h("p", { class: "muted", textContent: state.status ? "还没有可用的工具，请先添加账号并完成安装" : "守护进程未连接" }),
      recent.length > 0 && h("div", { class: "ws-recents" }, h("div", { class: "section-label" }, "最近会话"), ...recent),
    ];
  });
}

const treeHandlers = {
  open: (path: string) => select(workspace.project, tabId("file", path)),
  renamed: (from: string, to: string) => {
    renameDrafts(from, to);
    renameFiles(from, to);
    changed();
  },
  removed: (path: string) => {
    discardUnder(path);
    removeFiles(path);
    changed();
  },
};

function applySizes(): void {
  const content = $("content");
  const treeWidth = Math.max(TREE_MIN_WIDTH, workspace.treeWidth);
  const showTree = workspace.treeOpen && content.clientWidth - treeWidth >= MAIN_MIN_WIDTH;
  const maxHeight = Math.max(SHELL_MIN_HEIGHT, content.clientHeight - 200);
  const shellHeight = Math.min(maxHeight, Math.max(SHELL_MIN_HEIGHT, workspace.shellHeight));
  content.style.setProperty("--ws-tree", showTree ? `${treeWidth}px` : "0px");
  content.style.setProperty("--ws-shell", workspace.shellOpen ? `${shellHeight}px` : "0px");
  $("ws-side").hidden = !showTree;
  $("ws-tree-resizer").hidden = !showTree;
  placeTreeToggle();
  $("ws-shell").hidden = !workspace.shellOpen;
  $("ws-shell-resizer").hidden = !workspace.shellOpen;
}

/** 离开工作区时传 false。 */
export function renderWorkspace(visible: boolean): void {
  const content = $("content");
  if (!visible) {
    closeHistory();
    content.dataset.wsSplit = "";
    return;
  }
  const scope = ensureProject();
  const { visible: ids, active } = tabsOf(scope);
  const tab = parseTabId(active);
  const info = tab?.kind === "agent" ? terminalOfTab(scope, active) : undefined;
  state.terminalId = info?.id ?? "";
  const file = tab?.kind === "file" ? tab.key : "";
  const chat = tab?.kind === "chat" ? tab.key : "";

  content.dataset.wsSplit = state.split ? "1" : "";
  $("ws-browser-slot").hidden = !state.split;
  $("ws-terminal").classList.toggle("current", !!info);
  $("ws-file").classList.toggle("current", !!file);
  $("ws-chat").classList.toggle("current", !!chat);
  if (chat) renderChat(chat, scope);
  applySizes();
  renderTabs(scope, ids, active);
  renderActions(scope, ids, active);
  renderResume(info);
  renderEmpty(scope, !info && !file && !chat);
  renderBottomButton();
  renderFileEditor(file);
  renderFileTree(scope, file, treeHandlers);
  // 上面两处重绘会把开关换下来。
  placeTreeToggle();
  renderShellPanel(scope);
  renderHistory(scope);
  persistWorkspace();
}

function bindResizer(id: string, cursor: string, resize: (event: PointerEvent, box: DOMRect) => void): void {
  const handle = $(id);
  handle.addEventListener("pointerdown", (down) => {
    if (down.button !== 0) return;
    down.preventDefault();
    handle.setPointerCapture(down.pointerId);
    document.body.style.cursor = cursor;
    const move = (event: PointerEvent) => {
      resize(event, $("content").getBoundingClientRect());
      applySizes();
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      document.body.style.cursor = "";
      persistWorkspace();
      fitShells();
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("lostpointercapture", up, { once: true });
  });
}

/** 工作区快捷键；处理过返回 true。 */
export function handleWorkspaceKey(event: KeyboardEvent): boolean {
  if (document.querySelector(".dialog-mask")) return false;
  const scope = workspace.project;
  const only = (meta: boolean, ctrl: boolean, alt: boolean) =>
    event.metaKey === meta && event.ctrlKey === ctrl && event.altKey === alt && !event.shiftKey;
  const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
  if ((event.code === "KeyJ" && only(true, false, false)) || (event.code === "Backquote" && only(false, true, false))) {
    toggleShellPanel(scope);
  } else if (event.code === "KeyB" && only(true, false, true)) {
    toggleTree();
  } else if (digit && only(true, false, false)) {
    const id = tabsOf(scope).visible[Number(digit) - 1];
    if (id) select(scope, id);
  } else {
    // 焦点在命令行里时，查找和保存留给命令行。
    const inShell = !!(event.target as HTMLElement | null)?.closest?.("#ws-shell");
    return !inShell && parseTabId(tabsOf(scope).active)?.kind === "file" && handleEditorKey(event);
  }
  event.preventDefault();
  event.stopPropagation();
  return true;
}

export function initWorkspace(): void {
  initShellPanel();
  onDirtyChange(() => changed());
  onTerminalScroll(() => renderBottomButton());
  const bottom = $<HTMLButtonElement>("ws-bottom");
  bottom.replaceChildren(lucide(ArrowDownToLine), h("span", { textContent: "回到底部" }));
  bottom.onclick = () => scrollTerminalToBottom();
  bindResizer("ws-tree-resizer", "col-resize", (event, box) => {
    workspace.treeWidth = Math.round(Math.min(box.width - MAIN_MIN_WIDTH, Math.max(TREE_MIN_WIDTH, box.right - event.clientX)));
  });
  bindResizer("ws-shell-resizer", "row-resize", (event, box) => {
    workspace.shellHeight = Math.round(Math.min(box.height - 200, Math.max(SHELL_MIN_HEIGHT, box.bottom - event.clientY)));
  });
  new ResizeObserver(() => {
    if ($("content").dataset.view === "workspace") applySizes();
  }).observe($("content"));
}
