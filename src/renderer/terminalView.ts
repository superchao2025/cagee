// 终端视图：每个终端一个 xterm 实例，切换时只改可见性。
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import { oscClipboardText } from "../main/oscClipboard";
import type { LimitChoice } from "../core/daemon";
import type { Agent } from "../core/gateway/agents";
import { $, dialog, dismissDialog, dropdown, h, toast } from "./dom";
import { hostUrlForGuestLink } from "../core/hostLink";
import { agentName, displaySessionTitle, refresh, show, state } from "./store";
import { atBufferBottom, holdOrWrite, pinAfterWheel, wheelLines } from "./terminalScroll";

interface View {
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
}

const views = new Map<string, View>();
/** 上次真正展示过的终端；离开终端页后清空，回来时必须重新适配尺寸。 */
let shownTerminalId = "";
let shownSplit = false;
let syncTimer = 0;

function refreshView(view: View): void {
  view.term.refresh(0, Math.max(0, view.term.rows - 1));
}

function syncView(id: string, view: View, focus: boolean): void {
  const box = $("terminals");
  if (box.clientWidth < 2 || box.clientHeight < 2) return;
  view.fit.fit();
  const { cols, rows } = view.term;
  // 先改一行再改回来，确保 CLI 收到窗口变化并按当前尺寸重绘。
  window.cage.terminals.resize(id, cols, Math.max(2, rows - 1));
  window.cage.terminals.resize(id, cols, rows);
  refreshView(view);
  if (focus) view.term.focus();
}

function scheduleSync(id: string, view: View, focus: boolean): void {
  const ready = () => state.view === "terminal" && state.terminalId === id && views.has(id);
  // 先按当前可见尺寸刷新，等布局稳定后再通知 CLI 重绘，避免切回来只画出一部分。
  if (ready()) {
    view.fit.fit();
    refreshView(view);
  }
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (!ready()) return;
      syncView(id, view, focus);
    });
  });
  window.clearTimeout(syncTimer);
  syncTimer = window.setTimeout(() => {
    if (!ready()) return;
    view.fit.fit();
    refreshView(view);
    if (focus) view.term.focus();
  }, 120);
}

function openLink(id: string, url: string, event?: MouseEvent): void {
  if (!/^https?:\/\//i.test(url)) return;
  if (event && (event.ctrlKey || event.metaKey)) {
    void openHostLink(url);
    return;
  }
  const accountId = state.terminals.find((t) => t.id === id)?.accountId ?? "";
  void window.cage.openLink(url, accountId).catch((err: Error) => toast(err.message));
  show("browser");
}

async function openHostLink(url: string): Promise<void> {
  try {
    await refresh();
    const status = state.status;
    const target = hostUrlForGuestLink(url, status?.ports ?? [], status?.config.forwardPorts ?? false);
    await window.cage.openHostLink(target);
  } catch (err) {
    toast((err as Error).message);
  }
}

const IMAGE_DROP = /\.(png|jpe?g|gif|webp|bmp)$/i;

async function pasteClipboardImage(term: Terminal): Promise<boolean> {
  const guest = await window.cage.pasteImage();
  if (!guest) return false;
  term.paste(`${guest} `);
  term.focus();
  return true;
}

async function droppedPath(file: File): Promise<string> {
  if (!IMAGE_DROP.test(file.name)) return window.cage.dropFile(file);
  const ext = file.name.slice(file.name.lastIndexOf("."));
  return window.cage.uploadImage(await file.arrayBuffer(), ext);
}

/** 按拖入顺序贴路径；单个文件失败不影响其他文件。 */
async function pasteDroppedFiles(term: Terminal, files: File[]): Promise<void> {
  const paths: string[] = [];
  const failures: string[] = [];
  for (const file of files) {
    try {
      paths.push(await droppedPath(file));
    } catch (err) {
      const reason = (err as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, "");
      failures.push(`${file.name}：${reason}`);
    }
  }
  if (paths.length) {
    term.paste(`${paths.join(" ")} `);
    term.focus();
  }
  if (failures.length) toast(failures.join("；"));
}

function copyHost(text: string): void {
  if (!text) return;
  void window.cage.files.copyText(text).catch((err: Error) => toast(err.message));
}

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

/** CLI 清空回滚区整屏重画时，xterm 可能把视口留在顶部；跟随状态下拉回底部。 */
function follow(view: View): void {
  if (view.pinned && !view.selecting && !bufferBottom(view.term)) view.term.scrollToBottom();
}

function release(view: View): void {
  if (view.pinned && !view.held) return;
  const data = view.held;
  view.held = "";
  view.pinned = true;
  if (!data) {
    view.term.scrollToBottom();
    return;
  }
  view.term.write(data, () => {
    if (view.pinned) view.term.scrollToBottom();
  });
}

function bindScroll(view: View): void {
  const { term } = view;
  term.onScroll(() => {
    if (!view.pinned && bufferBottom(term)) release(view);
  });
  term.onRender(() => follow(view));
  view.element.addEventListener(
    "mousedown",
    (event) => {
      if (event.button !== 0) return;
      view.selecting = true;
      addEventListener(
        "mouseup",
        () => {
          view.selecting = false;
          // 拖选时滚离了底部，停在选中的位置。
          if (term.hasSelection() && !bufferBottom(term)) view.pinned = false;
          else follow(view);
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
    view.pinned = pinAfterWheel(view.pinned, bufferBottom(term), event.deltaY, event.shiftKey);
    const moved = wheelLines(event.deltaY, event.deltaMode, rowHeight(term), term.rows, view.wheelCarry);
    view.wheelCarry = moved.carry;
    if (moved.lines) term.scrollLines(moved.lines);
    // 向上滚但视口仍停在底部时，继续跟随，避免画面停住却看不到新输出。
    if (event.deltaY < 0 && bufferBottom(term)) view.pinned = true;
    if (event.deltaY > 0 && bufferBottom(term)) release(view);
    event.preventDefault();
    return false;
  });
}

function bindImagePaste(id: string, element: HTMLElement, term: Terminal): void {
  const session = () => state.terminals.find((item) => item.id === id)?.kind === "session";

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
    const view = views.get(id);
    if (view && event.shiftKey && (event.key === "PageUp" || event.key === "Home")) view.pinned = false;
    if (!session()) return true;
    if (!event.ctrlKey || event.metaKey || event.altKey || key !== "v") return true;
    event.preventDefault();
    void pasteClipboardImage(term)
      .then((pasted) => {
        if (!pasted) window.cage.terminals.input(id, "\x16");
      })
      .catch((err: Error) => toast(err.message));
    return false;
  });

  element.addEventListener(
    "paste",
    (event) => {
      if (!session()) return;
      event.preventDefault();
      event.stopPropagation();
      void (async () => {
        if (await pasteClipboardImage(term)) return;
        const text = await window.cage.clipboardText();
        if (text) term.paste(text);
      })().catch((err: Error) => toast(err.message));
    },
    true,
  );

  element.addEventListener("dragover", (event) => {
    if ([...(event.dataTransfer?.items ?? [])].some((item) => item.kind === "file")) event.preventDefault();
  });
  element.addEventListener("drop", (event) => {
    if (!session()) return;
    const files = [...(event.dataTransfer?.files ?? [])];
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    void pasteDroppedFiles(term, files).catch((err: Error) => toast(err.message));
  });
}

function create(id: string): View {
  const element = h("div", { class: "term-pane" });
  $("terminals").append(element);
  const term = new Terminal({
    fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
    fontSize: 13,
    scrollback: 5000,
    cursorBlink: true,
    macOptionIsMeta: true,
    theme: { background: "#1c1c1e", foreground: "#e6e6e6" },
    // 普通点击在虚拟机浏览器打开；按住 Ctrl / Command 在本机打开。
    linkHandler: { activate: (event, url) => openLink(id, url, event) },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon((event, url) => openLink(id, url, event)));
  term.open(element);
  // 隐藏滚动条后 xterm 测得宽度为 0，会回退预留 15px，这里把这块宽度还给终端。
  const viewport = (term as Terminal & { _core?: { viewport?: { scrollBarWidth: number } } })._core?.viewport;
  if (viewport) viewport.scrollBarWidth = 0;
  term.onData((data) => {
    const current = views.get(id);
    if (current && !current.pinned && !data.startsWith("\x1b")) release(current);
    window.cage.terminals.input(id, data);
  });
  term.onResize(({ cols, rows }) => window.cage.terminals.resize(id, cols, rows));
  bindImagePaste(id, element, term);
  const view: View = { element, term, fit, ready: false, pinned: true, held: "", wheelCarry: 0, selecting: false };
  bindScroll(view);
  views.set(id, view);
  void window.cage.terminals.output(id).then((output) => {
    term.write(output, () => follow(view));
    view.ready = true;
    if (state.view === "terminal" && state.terminalId === id) scheduleSync(id, view, true);
  });
  return view;
}

export function writeTerminal(id: string, data: string): void {
  const view = views.get(id);
  if (!view?.ready) return;
  const next = holdOrWrite(view.pinned, view.held, data);
  view.held = next.held;
  if (next.write) view.term.write(next.write, () => follow(view));
}

/** 顶栏按钮：写出暂存的输出，回到底部并恢复跟随。 */
export function scrollTerminalToBottom(): void {
  const view = views.get(state.terminalId);
  if (!view) return;
  release(view);
  follow(view);
  view.term.focus();
}

export function fitTerminal(): void {
  const box = $("terminals");
  if (box.clientWidth < 2 || box.clientHeight < 2) return;
  // 隐藏中的会话也要跟上窗口尺寸，否则后台 CLI 仍按旧列数重绘，切回来就会叠字。
  for (const view of views.values()) view.fit.fit();
}

export function renderTerminals(): void {
  for (const [id, view] of views) {
    if (state.terminals.some((t) => t.id === id)) continue;
    view.term.dispose();
    view.element.remove();
    views.delete(id);
  }
  if (state.view !== "terminal") {
    shownTerminalId = "";
    return;
  }
  const info = state.terminals.find((t) => t.id === state.terminalId);
  if (!info) return;
  const view = views.get(info.id) ?? create(info.id);
  const switched = shownTerminalId !== info.id || shownSplit !== state.split;
  shownTerminalId = info.id;
  shownSplit = state.split;
  for (const other of views.values()) other.element.classList.toggle("current", other === view);
  if (switched) scheduleSync(info.id, view, true);
  const banner = $("question");
  const waiting = !!info.limitWait && !!info.limit;
  banner.hidden = !waiting;
  if (waiting) {
    const reset = info.limit?.resetAt ? `，预计 ${new Date(info.limit.resetAt).toLocaleString()} 恢复` : "";
    $("question-text").textContent = `原账号额度已用完，停留在当前会话${reset}`;
    $("question-reopen").hidden = info.limit?.action !== "choose";
  }
}

const shownLimits = new Set<string>();
let limitDialogFor = "";

function sessionLabel(info: TerminalInfo): string {
  return displaySessionTitle(info.sessionId, info.title) || "当前会话";
}

function projectName(cwd: string): string {
  return cwd.split("/").filter(Boolean).pop() ?? cwd;
}

function choiceForm(
  proposal: NonNullable<TerminalInfo["limit"]>,
  intro: string,
): { body: HTMLElement; read: () => LimitChoice | null } {
  const suggested = proposal.suggested;
  let agent: Agent = suggested?.agent ?? proposal.agent;
  let accountId = suggested?.accountId ?? "";
  let target = suggested?.target ?? "current";
  let carry = suggested?.carry ?? true;

  const agentOptions = proposal.agents.map((item) => [
    item.agent,
    item.available ? agentName[item.agent] : `${agentName[item.agent]}（${item.reason ?? "不可用"}）`,
  ]) as [string, string][];
  const agentPick = dropdown(agent, agentOptions, () => {
    agent = agentPick.value as Agent;
    const accounts = proposal.agents.find((item) => item.agent === agent)?.accounts ?? [];
    accountId = accounts.find((item) => item.available)?.id ?? accounts[0]?.id ?? "";
    target = "current";
    carry = true;
    redraw();
  });

  const body = h("div", { class: "limit-form" });
  const carryBox = h("input", { type: "checkbox", checked: true }) as HTMLInputElement;
  const redraw = () => {
    const group = proposal.agents.find((item) => item.agent === agent);
    const accountPick = dropdown(
      accountId,
      (group?.accounts ?? []).map((item) => [item.id, item.available ? item.name : `${item.name}（${item.reason ?? "不可用"}）`]),
      () => {
        accountId = accountPick.value;
      },
    );
    const sessions = proposal.sessions.filter((item) => item.agent === agent);
    const targetPick = dropdown(
      target,
      [
        ["current", agent === proposal.agent ? "接续当前会话" : "用该工具接手当前会话"],
        ["new", "新建会话"],
        ...sessions.map((item): [string, string] => [item.id, `${item.title || "未命名会话"}${item.open ? "" : "（回收站）"}`]),
      ],
      () => {
        target = targetPick.value;
        carryBox.disabled = target === "current";
        if (target === "current") carryBox.checked = true;
        carry = carryBox.checked;
      },
    );
    carryBox.disabled = target === "current";
    carryBox.checked = target === "current" ? true : carry;
    body.replaceChildren(
      h("p", { textContent: intro }),
      h("label", {}, "工具", agentPick),
      h("label", {}, "账号", accountPick),
      h("label", {}, "目标会话", targetPick),
      h("label", { class: "check" }, carryBox, "带上当前记录"),
    );
  };
  carryBox.onchange = () => {
    carry = carryBox.checked;
  };
  redraw();

  return {
    body,
    read: () => {
      const group = proposal.agents.find((item) => item.agent === agent);
      const account = group?.accounts.find((item) => item.id === accountId);
      if (!group?.available || !account?.available) {
        toast(account?.reason || group?.reason || "请选择可用的工具和账号");
        return null;
      }
      return { agent, accountId, target, carry: target === "current" ? true : carry };
    },
  };
}

function releaseTarget(choice: LimitChoice, exceptId = ""): void {
  if (choice.target === "current" || choice.target === "new") return;
  const live = state.terminals.find((item) => item.kind === "session" && item.sessionId === choice.target && item.id !== exceptId);
  if (live) window.cage.terminals.release(live.id);
}

function openLimitDialog(info: TerminalInfo): void {
  const proposal = info.limit;
  if (!proposal || proposal.action !== "choose") return;
  const form = choiceForm(proposal, `${projectName(info.cwd)} · ${sessionLabel(info)} 的账号额度已用完。确认后才会继续。`);

  const close = dialog(
    "额度已用完",
    form.body,
    [
      h("button", {
        type: "button",
        textContent: "取消，等额度恢复",
        onclick: () => {
          close();
          window.cage.terminals.decide(info.id, { action: "cancel" });
        },
      }),
      h("button", {
        type: "button",
        class: "primary",
        textContent: "确认",
        onclick: () => {
          const choice = form.read();
          if (!choice) return;
          releaseTarget(choice, info.id);
          close();
          window.cage.terminals.decide(info.id, { action: "continue", choice });
        },
      }),
    ],
    () => window.cage.terminals.decide(info.id, { action: "cancel" }),
  );
  document.querySelector(".dialog")?.classList.add("limit-dialog");
  limitDialogFor = info.id;
}

/** 右键“用 … 继续”：与额度耗尽相同的选择框；取消时原会话不动。 */
export function openContinueDialog(
  proposal: NonNullable<TerminalInfo["limit"]>,
  session: { id: string; cwd: string; title?: string },
  onConfirm: (choice: LimitChoice) => void,
): void {
  const record = state.status?.sessions.find((item) => item.id === session.id);
  const title = session.title || record?.title || "当前会话";
  const history = record?.open === false;
  const form = choiceForm(
    proposal,
    history
      ? `${projectName(session.cwd)} · ${title}。确认后接手，原会话仍留在回收站中。`
      : `${projectName(session.cwd)} · ${title}。确认后原会话停止，仍保留在列表中。`,
  );
  const close = dialog(`用 ${agentName[proposal.suggested?.agent ?? proposal.agent]} 继续`, form.body, [
    h("button", {
      type: "button",
      textContent: "取消",
      onclick: () => close(),
    }),
    h("button", {
      type: "button",
      class: "primary",
      textContent: "确认",
      onclick: () => {
        const choice = form.read();
        if (!choice) return;
        releaseTarget(choice);
        close();
        onConfirm(choice);
      },
    }),
  ]);
  document.querySelector(".dialog")?.classList.add("limit-dialog");
}

export function syncLimitDialogs(): void {
  const asking = state.terminals.filter((item) => item.limit && item.limit.action === "choose" && !item.limitWait);
  if (limitDialogFor && !asking.some((item) => item.id === limitDialogFor)) {
    dismissDialog();
    shownLimits.delete(limitDialogFor);
    limitDialogFor = "";
  }
  for (const item of asking) {
    if (shownLimits.has(item.id) || limitDialogFor) continue;
    shownLimits.add(item.id);
    openLimitDialog(item);
    break;
  }
  for (const item of state.terminals) {
    if (!item.limit) shownLimits.delete(item.id);
  }
}

$("question-reopen").onclick = () => {
  shownLimits.delete(state.terminalId);
  window.cage.terminals.reopenLimit(state.terminalId);
};
new ResizeObserver(() => fitTerminal()).observe($("terminals"));
addEventListener("resize", () => fitTerminal());
