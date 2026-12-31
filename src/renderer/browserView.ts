// 虚拟机浏览器：noVNC 嵌在主窗口里，网络在虚拟机内经检查网关。
import RFB from "@novnc/novnc";
import { $, toast } from "./dom";
import { start, state } from "./store";

let rfb: RFB | undefined;
let connecting = false;
let refreshing = false;
let remoteClipboard = "";
let ensured = false;
let wasVisible = false;
let awaitFullFrame = false;
let refreshTimer: number | undefined;

const loginBrowser = () => {
  if (state.view !== "terminal") return false;
  const info = state.terminals.find((t) => t.id === state.terminalId);
  return info?.kind === "login" && !info.mcpServer;
};

const visible = () => state.view === "browser" || (state.view === "terminal" && state.split) || loginBrowser();

// 进入页面或远端改分辨率后，Chromium 静态界面可能还没进 VNC 画面；重连一次拉全帧。
function scheduleFullFrame(): void {
  window.clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => {
    if (!rfb || connecting || refreshing || !visible()) return;
    refreshing = true;
    const client = rfb;
    rfb = undefined;
    client.addEventListener(
      "disconnect",
      () => {
        refreshing = false;
        if (visible()) void connect();
      },
      { once: true },
    );
    client.disconnect();
  }, 700);
}

async function connect(): Promise<void> {
  if (rfb || connecting) return;
  connecting = true;
  try {
    const screen = $("screen");
    screen.replaceChildren();
    const client = new RFB(screen, await window.cage.vncUrl());
    client.scaleViewport = true;
    client.resizeSession = true;
    client.addEventListener("connect", () => {
      if (rfb !== client || !awaitFullFrame) return;
      awaitFullFrame = false;
      scheduleFullFrame();
    });
    client.addEventListener("disconnect", () => {
      // 断开后由下一次状态轮询重连。
      if (rfb === client) rfb = undefined;
    });
    client.addEventListener("clipboard", (event) => {
      remoteClipboard = (event as CustomEvent<{ text: string }>).detail.text;
      $<HTMLButtonElement>("copy").disabled = !remoteClipboard;
      const login = state.terminals.find((t) => t.kind === "login" && t.running && t.waitingForCode);
      const code = remoteClipboard.trim();
      if (login && /^[A-Za-z0-9._~+/=#-]{16,}$/.test(code)) window.cage.terminals.input(login.id, `${code}\r`);
    });
    rfb = client;
  } finally {
    connecting = false;
  }
}

export function renderBrowser(): void {
  const running = !!state.status?.vm.running && !["starting", "installing"].includes(state.status.phase);
  $("vnc-placeholder").hidden = running;
  const nowVisible = running && visible();
  if (nowVisible && !wasVisible) awaitFullFrame = true;
  if (nowVisible) void connect();
  if (nowVisible && !wasVisible && rfb) {
    awaitFullFrame = false;
    scheduleFullFrame();
  }
  wasVisible = nowVisible;
  // 每次进入浏览器页只尝试一次；登录时的浏览器由 CLI 自己打开。
  if (state.view !== "browser") ensured = false;
  else if (running && !ensured && state.status?.gate.mode === "open") {
    ensured = true;
    const account = state.status.accounts.find((a) => a.agent === "claude" && a.current);
    void window.cage.ensureBrowser(account?.id ?? "").catch((err: Error) => toast(err.message));
  }
}

window.addEventListener("resize", () => {
  if (visible() && rfb) scheduleFullFrame();
});

// 剪贴板只在点击按钮时传递，虚拟机拿不到本机剪贴板的其他内容。
$("paste").onclick = async () => {
  rfb?.clipboardPasteFrom(await navigator.clipboard.readText());
  rfb?.focus();
};
$("copy").onclick = () => void navigator.clipboard.writeText(remoteClipboard);
$("vnc-start").onclick = () => start("/up");
