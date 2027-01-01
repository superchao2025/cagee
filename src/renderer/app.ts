// 界面入口：订阅状态与终端事件，按当前视图绘制。
import { renderBrowser } from "./browserView";
import { $, dialog, h, icon, toast } from "./dom";
import { filesTitle, renderFiles } from "./filesView";
import { renderHome, renderNetwork, renderSettings } from "./pages";
import { renderSidebar } from "./sidebar";
import { renderStatusBar } from "./statusBar";
import { act, displaySessionTitle, onChange, phaseName, post, refresh, show, state, toolName, type View } from "./store";
import type { TerminalInfo } from "../main/terminals";
import { renderTerminals, scrollTerminalToBottom, syncLimitDialogs, writeTerminal } from "./terminalView";
import { renderVm } from "./vmPage";

function title(): string {
  const titles: Record<View, string> = {
    home: "cagee",
    browser: "浏览器",
    files: "文件",
    network: "网络检查",
    vm: "虚拟机",
    settings: "设置",
    terminal: "终端",
  };
  if (state.view === "files") return filesTitle();
  if (state.view === "network") return state.status ? phaseName[state.status.phase] : titles.network;
  if (state.view !== "terminal") return titles[state.view];
  const info = state.terminals.find((t) => t.id === state.terminalId);
  if (!info) return titles.terminal;
  if (info.mcpServer) return `授权 ${info.mcpServer}`;
  if (info.kind === "login") return "";
  return displaySessionTitle(info.sessionId, info.title) || "未命名会话";
}

let editingTitle = false;

function currentSessionId(): string | undefined {
  if (state.view !== "terminal") return undefined;
  const info = state.terminals.find((item) => item.id === state.terminalId);
  return info?.kind === "session" ? info.sessionId : undefined;
}

function paintTitle(): void {
  if (editingTitle) return;
  const box = $("title");
  const sessionId = currentSessionId();
  const label = title();
  if (!sessionId) {
    box.replaceChildren(label);
    return;
  }
  box.replaceChildren(
    h("button", {
      type: "button",
      class: "session-title",
      title: "点击修改会话名称",
      textContent: label,
      onclick: () => startEditTitle(sessionId, label),
    }),
  );
}

function formatTime(value?: number): string {
  return value ? new Date(value).toLocaleString() : "—";
}

function sessionStatus(info: TerminalInfo, stopped?: boolean): string {
  if (info.limit) return "等待确认如何继续";
  if (info.limitWait) return "等待原账号额度恢复";
  if (info.busy) return "正在执行";
  if (info.running) return "已打开，空闲";
  if (stopped) return "已停止";
  return "已结束";
}

function accountLabel(info: TerminalInfo, accountId?: string): string {
  const account = state.status?.accounts.find((item) => item.id === (info.accountId || accountId));
  if (!account) return info.account || "—";
  const extra = [account.email, account.identity].find(
    (value) => value && value.toLowerCase() !== account.name.toLowerCase(),
  );
  return extra ? `${account.name} · ${extra}` : account.name;
}

function fact(label: string, value: string): HTMLElement[] {
  return [h("dt", { textContent: label }), h("dd", { textContent: value || "—" })];
}

function showSessionInfo(): void {
  const info = state.terminals.find((item) => item.id === state.terminalId);
  if (!info || info.kind !== "session") return;
  const record = state.status?.sessions.find((item) => item.id === info.sessionId);
  const title = displaySessionTitle(info.sessionId, info.title) || "未命名会话";
  const body = h(
    "dl",
    { class: "facts" },
    ...fact("名称", title),
    ...fact("工具", toolName(info.agent, info.cli ?? record?.cli)),
    ...fact("当前账号", accountLabel(info, record?.accountId)),
    ...fact("项目", info.cwd || record?.cwd || ""),
    ...fact("状态", sessionStatus(info, record?.stopped)),
    ...fact("创建时间", formatTime(record?.createdAt)),
    ...fact("最近更新", formatTime(record?.updatedAt)),
    ...fact("会话 ID", info.sessionId || record?.id || ""),
    ...(record?.nativeId && record.nativeId !== record.id ? fact("原生会话 ID", record.nativeId) : []),
    ...(record?.chainId ? fact("接力链", record.chainId) : []),
  );
  const close = dialog("会话信息", body, [h("button", { type: "button", class: "primary", textContent: "关闭", onclick: () => close() })]);
  document.querySelector(".dialog")?.classList.add("session-info-dialog");
}

function startEditTitle(sessionId: string, current: string): void {
  editingTitle = true;
  const input = h("input", { class: "session-title-input", value: current, maxLength: 80 });
  $("title").replaceChildren(input);
  input.focus();
  input.select();
  const finish = (save: boolean) => {
    if (!editingTitle) return;
    editingTitle = false;
    const next = input.value.trim();
    if (save && next && next !== current) void act(() => post("/sessions/title", { id: sessionId, title: next }));
    else paintTitle();
  };
  input.onkeydown = (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      finish(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      finish(false);
    }
  };
  input.onblur = () => finish(true);
}

function render(): void {
  const { view } = state;
  const info = state.terminals.find((t) => t.id === state.terminalId);
  // MCP 授权和账号登录不同：终端和浏览器并排显示。
  const login = view === "terminal" && info?.kind === "login" && !info.mcpServer;
  const split = view === "terminal" && state.split && !login;
  $("content").dataset.view = login ? "browser" : split ? "split" : view;
  $("topbar").hidden = view === "files";
  const detailTopbar = view === "vm" || view === "network";
  $("topbar").classList.toggle("detail-topbar", detailTopbar);
  paintTitle();
  $("scroll-bottom").hidden = view !== "terminal" || login;
  $("toggle-browser").hidden = view !== "terminal" || login;
  $("toggle-browser").title = state.split ? "收起浏览器" : "并排浏览器";
  $("toggle-browser").classList.toggle("active", state.split);
  $("toggle-browser").setAttribute("aria-label", $("toggle-browser").title);
  $("session-info").hidden = view !== "terminal" || login || info?.kind !== "session";
  $("session-info").title = "会话信息";
  $("session-info").setAttribute("aria-label", "会话信息");
  $("browser-tools").hidden = !(view === "browser" || split || login);
  $("settings-tools").hidden = view !== "settings";
  $("page-tools").hidden = !detailTopbar;
  renderSidebar();
  renderStatusBar();
  if (view === "home") renderHome();
  if (view === "network") renderNetwork();
  if (view === "settings") renderSettings();
  if (view === "files") renderFiles();
  renderVm();
  renderTerminals();
  renderBrowser();
  syncLimitDialogs();
}

onChange(render);

const finishedLogins = new Set<string>();

window.cage.terminals.subscribe((event) => {
  if (event.type === "data") {
    writeTerminal(event.id, event.data);
    return;
  }
  state.terminals = event.terminals;
  const login = event.terminals.find((t) => t.id === state.terminalId && t.kind === "login" && !t.running);
  if (login?.mcpServer && !finishedLogins.has(login.id)) {
    finishedLogins.add(login.id);
    const done = login.exitCode === 0;
    toast(done ? "授权完成" : "授权未完成，原因见终端输出");
    // 失败时保留终端，方便查看输出。
    if (done) {
      window.cage.terminals.close(login.id);
      show("settings", { settingsTab: "mcp", terminalId: "", split: false });
      void refresh();
      return;
    }
  }
  if (login && !login.mcpServer && !finishedLogins.has(login.id)) {
    finishedLogins.add(login.id);
    toast(login.exitCode === 0 ? "登录完成" : "登录未完成");
    window.cage.terminals.close(login.id);
    if (state.view === "terminal") show("settings", { settingsTab: login.agent, terminalId: "", split: false });
    void refresh();
    return;
  }
  render();
  // 会话结束后回收站列表会变化。
  void refresh();
});

window.cage.onNavigate((view) => show(view as View));
$("scroll-bottom").append(icon("bottom"));
$("scroll-bottom").title = "滚到底部";
$("scroll-bottom").setAttribute("aria-label", "滚到底部");
$("scroll-bottom").onclick = () => scrollTerminalToBottom();
$("toggle-browser").append(icon("chrome"));
$("toggle-browser").onclick = () => show("terminal", { split: !state.split });
$("session-info").append(icon("info"));
$("session-info").onclick = () => showSessionInfo();

const initial = new URLSearchParams(location.search).get("view");
if (initial) state.view = initial as View;
void window.cage.terminals.list().then((terminals) => {
  state.terminals = terminals;
  render();
});
void refresh();
setInterval(() => void refresh(), 1_500);
