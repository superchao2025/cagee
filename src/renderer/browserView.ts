// 虚拟机浏览器：noVNC 嵌在主窗口里，网络在虚拟机内经检查网关。
import RFB from "@novnc/novnc";
import { $, toast } from "./dom";
import { start, state } from "./store";

let rfb: RFB | undefined;
let connecting = false;
let remoteClipboard = "";
let ensured = false;
let wasVisible = false;
let refreshTimer: number | undefined;
let opening = false;

/** 在虚拟机浏览器里打开链接；打开期间不另外拉起空白窗口。 */
export async function openInBrowser(url: string, accountId: string): Promise<void> {
  opening = true;
  try {
    await window.cagemate.openLink(url, accountId);
  } finally {
    opening = false;
    renderBrowser();
    scheduleFullFrame();
  }
}

const visible = () => state.view === "browser" || (state.view === "workspace" && state.split) || state.view === "login";

/** noVNC 没有公开请求整帧的接口，这里用到它内部的连接状态。 */
interface RfbInternals {
  _rfbConnectionState?: string;
  _sock?: unknown;
  _fbWidth?: number;
  _fbHeight?: number;
}
type RfbMessages = { messages?: { fbUpdateRequest?: (sock: unknown, incremental: boolean, x: number, y: number, w: number, h: number) => void } };

// 进入页面或远端改分辨率后，在原连接上补拉一次整帧，补齐可能漏掉的静态区域。画面保持不动。
function scheduleFullFrame(): void {
  window.clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => {
    if (!rfb || !visible()) return;
    const { _rfbConnectionState: status, _sock: sock, _fbWidth: width, _fbHeight: height } = rfb as unknown as RfbInternals;
    const request = (RFB as unknown as RfbMessages).messages?.fbUpdateRequest;
    if (status === "connected" && sock && width && height && request) request(sock, false, 0, 0, width, height);
  }, 700);
}

async function connect(): Promise<void> {
  if (rfb || connecting) return;
  connecting = true;
  try {
    const screen = $("screen");
    screen.replaceChildren();
    const client = new RFB(screen, await window.cagemate.vncUrl());
    // noVNC 默认用深灰填充画面四周，改为跟随主题。
    client.background = "var(--surface)";
    client.scaleViewport = true;
    client.resizeSession = true;
    client.addEventListener("connect", () => {
      if (rfb === client) scheduleFullFrame();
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
      if (login && /^[A-Za-z0-9._~+/=#-]{16,}$/.test(code)) window.cagemate.terminals.input(login.id, `${code}\r`);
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
  if (nowVisible) void connect();
  if (nowVisible && !wasVisible && rfb) scheduleFullFrame();
  wasVisible = nowVisible;
  // 每次进入浏览器页只尝试一次；登录时的浏览器由 CLI 自己打开。
  if (state.view !== "browser") ensured = false;
  else if (running && !ensured && !opening && state.status?.gate.mode === "open") {
    ensured = true;
    const account = state.status.accounts.find((a) => a.agent === "claude" && a.current);
    void window.cagemate.ensureBrowser(account?.id ?? "").catch((err: Error) => toast(err.message));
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
