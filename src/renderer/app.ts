// 界面入口：订阅状态与终端事件，按当前视图绘制。
import { locationName } from "../core/quickActions";
import { renderBrowser } from "./browserView";
import { $, syncLoops, toast } from "./dom";
import { renderNetwork } from "./networkPage";
import { renderHome } from "./pages";
import { renderSettings } from "./settingsNav";
import { renderSidebar } from "./sidebar";
import { renderStatusBar } from "./statusBar";
import { onChange, refresh, show, showAccounts, state, type View } from "./store";
import { renderTerminals, syncLimitDialogs, writeTerminal } from "./terminalView";
import { renderVm } from "./vmPage";
import { initChatLinks } from "./chatLinks";
import { closeActiveTab, handleWorkspaceKey, initWorkspace, renderWorkspace } from "./workspaceView";

function title(): string {
  const titles: Record<View, string> = {
    home: "Cagemate",
    workspace: "",
    login: "账号登录",
    browser: "浏览器",
    network: "网络检查",
    vm: "虚拟机",
    settings: "设置",
  };
  return titles[state.view];
}

/** 并排浏览器时顶栏隐藏，剪贴板按钮挪到标签栏。 */
function placeBrowserTools(inTabbar: boolean): void {
  const tools = $("browser-tools");
  if (inTabbar) {
    if (tools.parentElement !== $("ws-browser-tools")) $("ws-browser-tools").append(tools);
  } else if (tools.parentElement !== $("topbar")) {
    $("topbar").insertBefore(tools, $("settings-tools"));
  }
}

function render(): void {
  const { view } = state;
  const workspace = view === "workspace";
  const split = workspace && state.split;
  $("content").dataset.view = view === "login" ? "browser" : view;
  $("topbar").hidden = workspace;
  const detailTopbar = view === "vm" || view === "network";
  $("topbar").classList.toggle("detail-topbar", detailTopbar);
  $("title").textContent = title();
  placeBrowserTools(split);
  $("browser-tools").hidden = !(view === "browser" || split || view === "login");
  $("settings-tools").hidden = view !== "settings";
  $("page-tools").hidden = !detailTopbar;
  // 先定下工作区的当前终端，侧栏和终端画面都依赖它。
  renderWorkspace(workspace);
  renderSidebar();
  renderStatusBar();
  if (view === "home") renderHome();
  if (view === "network") renderNetwork();
  if (view === "settings") renderSettings();
  renderVm();
  renderTerminals();
  renderBrowser();
  syncLimitDialogs();
}

onChange(render);

const finishedLogins = new Set<string>();

window.cagemate.terminals.subscribe((event) => {
  if (event.type === "data") {
    writeTerminal(event.id, event.data);
    return;
  }
  state.terminals = event.terminals;
  const login = event.terminals.find((t) => t.id === state.terminalId && t.kind === "login" && !t.running);
  if (login && !finishedLogins.has(login.id)) {
    finishedLogins.add(login.id);
    toast(login.exitCode === 0 ? "登录完成" : "登录未完成");
    window.cagemate.terminals.close(login.id);
    if (state.view === "login") showAccounts(login.agent, { terminalId: "", split: false });
    void refresh();
    return;
  }
  render();
  // 会话结束后回收站列表会变化。
  void refresh();
});

window.cagemate.onNavigate((view) => show(view as View));
window.addEventListener(
  "keydown",
  (event) => {
    if (state.view === "workspace") handleWorkspaceKey(event);
  },
  true,
);
// Cmd+W 由主进程转来：先关当前标签，没有标签可关才关窗口。
window.cagemate.onCloseTab(() => {
  if (state.view !== "workspace" || !closeActiveTab()) window.close();
});
syncLoops();
initChatLinks();
initWorkspace();

const initial = new URLSearchParams(location.search).get("view");
if (initial) state.view = initial as View;
void window.cagemate.terminals.list().then((terminals) => {
  state.terminals = terminals;
  render();
});
void refresh();
setInterval(() => void refresh(), 1_500);
