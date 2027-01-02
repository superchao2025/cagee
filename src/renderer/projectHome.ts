// 项目首页：没有打开标签时显示项目信息、开始对话的入口和最近会话。
import { ArrowRight, Bot, Box, ChevronRight, CodeXml, FolderOpen, FolderTree, GitBranch, MessageSquare, MessageSquarePlus, MousePointer2, Play, Sparkles, SquareTerminal, UserPlus, Zap, type IconNode } from "lucide";
import type { Agent } from "../core/gateway/agents";
import { groupLabelOfProject, projectDisplayName, syncProjectTree } from "../core/projectGroups";
import { GENERAL_AGENT_DIR, GENERAL_AGENT_NAME } from "../core/quickActions";
import type { SessionCli } from "../core/sessions";
import { askRenameConversation, chatStatus, openChat, removeConversation, scopeConversations } from "./chatView";
import { h, icon, keyed, menu, toast, type MenuItem } from "./dom";
import { openGitDialog } from "./gitDialog";
import { hiddenTerminals, toggleHistory } from "./historyPanel";
import { lucide } from "./lucideIcon";
import { openRunMenu } from "./runMenu";
import { ago, isBuiltin, isBuiltinRecord, pendingSessions, recordTitle, sessionItems, terminalTitle } from "./sessionActions";
import { shortPath } from "./settingsUi";
import { toggleShellPanel } from "./shellPanel";
import { changed, closeTerminal, openSession, sessionKinds, showSettings, state, terminalKinds, toolClass, toolName } from "./store";
import { CHAT_DRAFT, revealTerminal, workspace } from "./workspaceState";

const RECENT_LIMIT = 6;

const toolIcons: Record<Agent | "grok", IconNode> = { claude: Sparkles, cursor: MousePointer2, codex: CodeXml, grok: Zap };

export const toolGlyph = (agent: Agent, cli?: SessionCli): IconNode => toolIcons[cli === "grok" ? "grok" : agent];

export function scopeLabel(scope: string): string {
  if (scope === GENERAL_AGENT_DIR) return GENERAL_AGENT_NAME;
  const config = state.status?.config;
  if (!config) return scope.split("/").filter(Boolean).pop() ?? scope;
  return projectDisplayName(syncProjectTree(config.projectTree, config.workspaces), scope);
}

function groupLabel(scope: string): string {
  const config = state.status?.config;
  if (!config || scope === GENERAL_AGENT_DIR) return "";
  return groupLabelOfProject(syncProjectTree(config.projectTree, config.workspaces), scope);
}

const tile = (glyph: HTMLElement, tone = "") => h("span", { class: `home-tile ${tone}`.trim() }, glyph);

const since = (time: number): string => {
  const text = ago(time);
  return text === "刚刚" ? text : `${text}前`;
};

interface Recent {
  id: string;
  label: string;
  agent: Agent;
  cli?: SessionCli;
  kind: string;
  builtin: boolean;
  /** busy、warn、on 或空。 */
  status: string;
  meta: string;
  open(): void;
  menu(): MenuItem[];
}

function recents(scope: string): Recent[] {
  const live = hiddenTerminals(scope).map(
    (info): Recent => ({
      id: info.id,
      label: terminalTitle(info),
      agent: info.agent,
      cli: info.cli,
      kind: "终端",
      builtin: isBuiltin(info),
      status: info.limit || info.limitWait ? "warn" : info.busy ? "busy" : info.running ? "on" : "",
      meta: info.limit || info.limitWait ? "待处理" : info.busy ? "正在执行" : info.running ? "运行中" : "已结束",
      open: () => {
        revealTerminal(info);
        changed();
      },
      menu: () => [
        ...(info.sessionId ? sessionItems({ id: info.sessionId, agent: info.agent, cli: info.cli, cwd: info.cwd }, info) : []),
        { label: "删除会话", action: () => closeTerminal(info) },
      ],
    }),
  );
  const saved = [
    ...pendingSessions(scope).map((session) => ({
      at: session.updatedAt,
      item: {
        id: session.id,
        label: recordTitle(session),
        agent: session.agent,
        cli: session.cli,
        kind: "终端",
        builtin: isBuiltinRecord(session),
        status: "",
        meta: since(session.updatedAt),
        open: () => openSession(session.agent, session.cwd, session.id, undefined, session.cli),
        menu: () => sessionItems(session),
      } satisfies Recent,
    })),
    ...scopeConversations(scope)
      .filter((chat) => chat.open)
      .map((chat) => {
        const status = chatStatus(chat.chainId);
        return {
          at: chat.updatedAt,
          item: {
            id: chat.chainId,
            label: chat.title || "新对话",
            agent: chat.latest.agent,
            cli: chat.latest.cli,
            kind: "对话",
            builtin: false,
            status: status?.waiting ? "warn" : status?.busy ? "busy" : "",
            meta: status?.waiting ? "等待确认" : status?.busy ? "正在回复" : since(chat.updatedAt),
            open: () => openChat(scope, chat.chainId),
            menu: () => [
              { label: "重命名", action: () => void askRenameConversation(chat) },
              { label: "删除对话", action: () => void removeConversation(chat) },
            ],
          } satisfies Recent,
        };
      }),
  ].sort((a, b) => b.at - a.at);
  return [...live, ...saved.map(({ item }) => item)];
}

function header(scope: string, group: string): HTMLElement {
  const general = scope === GENERAL_AGENT_DIR;
  const path = general
    ? h("div", { class: "home-path", textContent: "处理 Cagemate 配置等不属于项目的事情" })
    : h(
        "button",
        {
          type: "button",
          class: "home-path",
          title: `${scope}\n在访达中显示`,
          onclick: () => void window.cagemate.files.reveal(scope).catch((err: Error) => toast(err.message)),
        },
        h("span", { textContent: shortPath(scope) }),
        lucide(FolderOpen),
      );
  return h(
    "header",
    { class: "home-head" },
    tile(general ? icon("cage") : lucide(Box)),
    h(
      "div",
      { class: "home-title" },
      h("div", { class: "home-name" }, h("h2", { textContent: scopeLabel(scope) }), group && h("span", { class: "home-group", textContent: group })),
      path,
    ),
  );
}

function startCard(scope: string, kinds: { agent: Agent; cli?: SessionCli }[]): HTMLElement {
  if (!kinds.length) {
    const connected = !!state.status;
    return h(
      "div",
      { class: "home-start idle" },
      tile(lucide(UserPlus)),
      h(
        "span",
        { class: "home-text" },
        h("strong", { textContent: connected ? "还没有可用的工具" : "守护进程未连接" }),
        h("span", { textContent: connected ? "添加账号并完成安装后就能开始对话" : "连接恢复后这里会自动刷新" }),
      ),
      connected && h("button", { type: "button", class: "primary", textContent: "添加账号", onclick: () => showSettings("accounts") }),
    );
  }
  return h(
    "button",
    { type: "button", class: "home-start", onclick: () => openChat(scope, CHAT_DRAFT) },
    tile(lucide(MessageSquarePlus)),
    h(
      "span",
      { class: "home-text" },
      h("strong", { textContent: "新对话" }),
      h("span", { textContent: scope === GENERAL_AGENT_DIR ? "让 Agent 帮你处理配置和其他杂事" : "让 Agent 阅读代码、修改功能或排查问题" }),
    ),
    h(
      "span",
      { class: "home-tools" },
      ...kinds.map(({ agent, cli }) => {
        const node = tile(lucide(toolGlyph(agent, cli)), toolClass(agent, cli));
        node.title = toolName(agent, cli);
        return node;
      }),
    ),
    h("span", { class: "home-go" }, lucide(ArrowRight)),
  );
}

function shortcut(glyph: IconNode, label: string, title: string, onclick: (node: HTMLElement) => void): HTMLElement {
  const node: HTMLButtonElement = h("button", { type: "button", class: "home-shortcut", title, onclick: () => onclick(node) }, lucide(glyph), h("span", { textContent: label }));
  return node;
}

function shortcuts(scope: string, showTree: () => void): HTMLElement {
  const project = scope !== GENERAL_AGENT_DIR;
  return h(
    "div",
    { class: "home-shortcuts" },
    project && shortcut(GitBranch, "Git", "查看改动、提交和推送", () => openGitDialog(scope)),
    project && shortcut(Play, "启动与部署", "启动服务或部署项目", (node) => void openRunMenu(node, scope)),
    shortcut(FolderTree, "文件", "展开文件列表（Cmd+Option+B）", showTree),
    shortcut(SquareTerminal, "命令行", "打开命令行（Cmd+J）", () => {
      if (!workspace.shellOpen) toggleShellPanel(scope);
    }),
  );
}

function terminals(scope: string, kinds: { agent: Agent; cli?: SessionCli }[]): HTMLElement {
  return h(
    "section",
    { class: "home-section" },
    h("div", { class: "home-label" }, h("span", { textContent: "新建终端会话" })),
    h(
      "div",
      { class: "home-shortcuts" },
      ...kinds.map(({ agent, cli }) => {
        const node = shortcut(toolGlyph(agent, cli), toolName(agent, cli), `新建 ${toolName(agent, cli)} 终端会话`, () => openSession(agent, scope, undefined, undefined, cli));
        node.firstElementChild!.classList.add("ws-tool", toolClass(agent, cli));
        return node;
      }),
    ),
  );
}

function recentRow(item: Recent): HTMLElement {
  const glyph = item.builtin ? Bot : item.kind === "对话" ? MessageSquare : toolGlyph(item.agent, item.cli);
  return h(
    "button",
    {
      type: "button",
      class: "home-recent",
      title: item.label,
      onclick: () => item.open(),
      oncontextmenu: (event: MouseEvent) => {
        const items = item.menu();
        if (!items.length) return;
        event.preventDefault();
        menu(event.currentTarget as HTMLElement, items, false, false, { x: event.clientX, y: event.clientY });
      },
    },
    tile(lucide(glyph), toolClass(item.agent, item.cli)),
    h("span", { class: "home-text" }, h("strong", { textContent: item.label }), h("span", { textContent: `${toolName(item.agent, item.cli)} · ${item.builtin ? "内置任务" : item.kind}` })),
    h(
      "span",
      { class: `home-meta ${item.status}`.trim() },
      item.status && h("span", { class: item.status === "busy" ? "spinner" : `dot ${item.status}` }),
      item.meta,
    ),
    lucide(ChevronRight),
  );
}

function recentSection(scope: string, all: Recent[]): HTMLElement {
  // 列表挂在标签栏的按钮下面，从页面中部弹出容易超出窗口。
  const more = h("button", {
    type: "button",
    class: "home-more",
    textContent: "查看全部",
    onclick: () => {
      const mode = all.every((item) => item.builtin) ? "builtin" : "history";
      toggleHistory(document.querySelector<HTMLElement>(`[data-history="${mode}"]`) ?? more, scope, mode);
    },
  });
  return h(
    "section",
    { class: "home-section" },
    h("div", { class: "home-label" }, h("span", { textContent: "最近会话" }), all.length > RECENT_LIMIT && more),
    all.length
      ? h("div", { class: "home-list" }, ...all.slice(0, RECENT_LIMIT).map(recentRow))
      : h("div", { class: "home-none" }, lucide(MessageSquare), h("span", { textContent: "还没有会话，开始后会显示在这里" })),
  );
}

export function renderProjectHome(node: HTMLElement, scope: string, showTree: () => void): void {
  const accounts = sessionKinds();
  const kinds = terminalKinds();
  const group = groupLabel(scope);
  const all = recents(scope);
  const key = [scope, scopeLabel(scope), group, accounts, kinds, !!state.status, all.length, all.slice(0, RECENT_LIMIT).map((item) => [item.id, item.label, item.agent, item.cli, item.status, item.meta])];
  keyed(node, key, () => [
    h(
      "div",
      { class: "home" },
      header(scope, group),
      h("div", { class: "home-actions" }, startCard(scope, accounts), shortcuts(scope, showTree)),
      kinds.length > 0 && terminals(scope, kinds),
      (all.length > 0 || accounts.length > 0) && recentSection(scope, all),
    ),
  ]);
}
