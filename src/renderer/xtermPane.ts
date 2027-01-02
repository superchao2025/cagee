// xterm 面板：会话终端和底部命令行共用的创建、跟随底部、复制与链接处理。
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal, type ITheme } from "@xterm/xterm";
import { oscClipboardText } from "../main/oscClipboard";
import { h, toast } from "./dom";
import { atBufferBottom, holdOrWrite, pinAfterWheel, wheelLines } from "./terminalScroll";

export interface Pane {
  element: HTMLElement;
  term: Terminal;
  fit: FitAddon;
  /** 历史输出写入之前的增量已包含在历史里，需要丢弃。 */
  ready: boolean;
  /** 视口停在底部时跟随新输出；用户往上翻时先停住。 */
  pinned: boolean;
  /** 离开底部期间暂存的输出，回到底部再写入。 */
  held: string;
  /** 触控板尚未凑满一行的像素位移。 */
  wheelCarry: number;
  /** 鼠标按住拖选时不自动拉回底部。 */
  selecting: boolean;
  /** 上次通知过的“是否在底部”。 */
  atBottom: boolean;
  onAtBottom?: (atBottom: boolean) => void;
}

export interface PaneOptions {
  host: HTMLElement;
  onInput: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  openLink: (url: string, event?: MouseEvent) => void;
  /** 返回 false 时按键不再交给终端。 */
  onKey?: (event: KeyboardEvent, term: Terminal) => boolean;
  onAtBottom?: (atBottom: boolean) => void;
}

const prefersDark = matchMedia("(prefers-color-scheme: dark)");

const DARK_THEME: ITheme = { background: "#1c1c1e", foreground: "#e6e6e6" };

const LIGHT_THEME: ITheme = {
  background: "#ffffff",
  foreground: "#363636",
  cursor: "#363636",
  cursorAccent: "#ffffff",
  selectionBackground: "#b4d5fe",
  black: "#1f1f1f",
  red: "#c43d3d",
  green: "#1f7a50",
  yellow: "#8a6100",
  blue: "#245bdb",
  magenta: "#8a3fb0",
  cyan: "#0a6f82",
  white: "#6c6e70",
  brightBlack: "#6c6e70",
  brightRed: "#c43d3d",
  brightGreen: "#27835c",
  brightYellow: "#8f6500",
  brightBlue: "#2f62d9",
  brightMagenta: "#9342bd",
  brightCyan: "#0b7890",
  brightWhite: "#3a3a3c",
};

const themed = new Set<Terminal>();

/** CLI 多按深色背景配色，浅色下提高最低对比度，避免浅字看不清。 */
const themeOptions = () => ({ theme: prefersDark.matches ? DARK_THEME : LIGHT_THEME, minimumContrastRatio: prefersDark.matches ? 1 : 4.5 });

prefersDark.addEventListener("change", () => {
  for (const term of themed) Object.assign(term.options, themeOptions());
});

function bufferBottom(term: Terminal): boolean {
  const buffer = term.buffer.active;
  return atBufferBottom(buffer.viewportY, buffer.baseY);
}

function rowHeight(term: Terminal): number {
  const canvas = term.element?.querySelector("canvas");
  const height = canvas instanceof HTMLElement ? canvas.clientHeight : 0;
  if (term.rows > 0 && height > 0) return height / term.rows;
  return (term.options.fontSize ?? 13) * 1.2;
}

function notifyBottom(pane: Pane): void {
  const atBottom = pane.pinned && bufferBottom(pane.term);
  if (atBottom === pane.atBottom) return;
  pane.atBottom = atBottom;
  pane.onAtBottom?.(atBottom);
}

/** CLI 清空回滚区整屏重画时，xterm 可能把视口留在顶部；跟随状态下拉回底部。 */
function follow(pane: Pane): void {
  if (pane.pinned && !pane.selecting && !bufferBottom(pane.term)) pane.term.scrollToBottom();
  notifyBottom(pane);
}

function release(pane: Pane): void {
  if (pane.pinned && !pane.held) return;
  const data = pane.held;
  pane.held = "";
  pane.pinned = true;
  if (!data) {
    pane.term.scrollToBottom();
    notifyBottom(pane);
    return;
  }
  pane.term.write(data, () => {
    if (pane.pinned) pane.term.scrollToBottom();
    notifyBottom(pane);
  });
}

function bindScroll(pane: Pane): void {
  const { term } = pane;
  term.onScroll(() => {
    if (!pane.pinned && bufferBottom(term)) release(pane);
    else notifyBottom(pane);
  });
  term.onRender(() => follow(pane));
  pane.element.addEventListener(
    "mousedown",
    (event) => {
      if (event.button !== 0) return;
      pane.selecting = true;
      addEventListener(
        "mouseup",
        () => {
          pane.selecting = false;
          // 拖选时滚离了底部，停在选中的位置。
          if (term.hasSelection() && !bufferBottom(term)) pane.pinned = false;
          else follow(pane);
        },
        { once: true, capture: true },
      );
    },
    true,
  );
  term.attachCustomWheelEventHandler((event) => {
    if (term.buffer.active.type !== "normal") return true;
    if (term.modes.mouseTrackingMode !== "none") return true;
    if (event.shiftKey || event.deltaY === 0) return true;
    pane.pinned = pinAfterWheel(pane.pinned, bufferBottom(term), event.deltaY, event.shiftKey);
    const moved = wheelLines(event.deltaY, event.deltaMode, rowHeight(term), term.rows, pane.wheelCarry);
    pane.wheelCarry = moved.carry;
    if (moved.lines) term.scrollLines(moved.lines);
    // 向上滚但视口仍停在底部时，继续跟随，避免画面停住却看不到新输出。
    if (event.deltaY < 0 && bufferBottom(term)) pane.pinned = true;
    if (event.deltaY > 0 && bufferBottom(term)) release(pane);
    notifyBottom(pane);
    event.preventDefault();
    return false;
  });
}

function copyHost(text: string): void {
  if (!text) return;
  void window.cagemate.files.copyText(text).catch((err: Error) => toast(err.message));
}

function bindKeys(pane: Pane, onKey: PaneOptions["onKey"]): void {
  const { term } = pane;
  term.parser.registerOscHandler(52, (data) => {
    const text = oscClipboardText(data);
    if (text === undefined) return false;
    copyHost(text);
    return true;
  });
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    const key = event.key.toLowerCase();
    if (event.metaKey && !event.ctrlKey && !event.altKey && key === "c" && term.hasSelection()) {
      event.preventDefault();
      copyHost(term.getSelection());
      return false;
    }
    if (event.shiftKey && (event.key === "PageUp" || event.key === "Home")) pane.pinned = false;
    return onKey?.(event, term) ?? true;
  });
}

export function createPane(options: PaneOptions): Pane {
  const element = h("div", { class: "term-pane" });
  options.host.append(element);
  const term = new Terminal({
    fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
    fontSize: 13,
    scrollback: 5000,
    cursorBlink: true,
    macOptionIsMeta: true,
    ...themeOptions(),
    linkHandler: { activate: (event, url) => options.openLink(url, event) },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon((event, url) => options.openLink(url, event)));
  term.open(element);
  themed.add(term);
  // 隐藏滚动条后 xterm 测得宽度为 0，会回退预留 15px，这里把这块宽度还给终端。
  const viewport = (term as Terminal & { _core?: { viewport?: { scrollBarWidth: number } } })._core?.viewport;
  if (viewport) viewport.scrollBarWidth = 0;
  const pane: Pane = {
    element,
    term,
    fit,
    ready: false,
    pinned: true,
    held: "",
    wheelCarry: 0,
    selecting: false,
    atBottom: true,
    onAtBottom: options.onAtBottom,
  };
  term.onData((data) => {
    if (!pane.pinned && !data.startsWith("\x1b")) release(pane);
    options.onInput(data);
  });
  term.onResize(({ cols, rows }) => options.onResize(cols, rows));
  bindKeys(pane, options.onKey);
  bindScroll(pane);
  return pane;
}

/** 写入历史输出，之后才接收增量。 */
export function loadPane(pane: Pane, output: string): void {
  pane.term.write(output, () => follow(pane));
  pane.ready = true;
}

export function writePane(pane: Pane, data: string): void {
  if (!pane.ready) return;
  const next = holdOrWrite(pane.pinned, pane.held, data);
  pane.held = next.held;
  if (next.write) pane.term.write(next.write, () => follow(pane));
}

/** 写出暂存的输出，回到底部并恢复跟随。 */
export function scrollPaneToBottom(pane: Pane): void {
  release(pane);
  follow(pane);
  pane.term.focus();
}

export function refreshPane(pane: Pane): void {
  pane.term.refresh(0, Math.max(0, pane.term.rows - 1));
}

export function disposePane(pane: Pane): void {
  themed.delete(pane.term);
  pane.term.dispose();
  pane.element.remove();
}
