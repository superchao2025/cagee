// 终端视图：每个终端一个 xterm 实例，切换时只改可见性。
import type { Terminal } from "@xterm/xterm";
import type { LimitChoice } from "../core/daemon";
import type { Agent } from "../core/gateway/agents";
import { $, dialog, dismissDialog, dropdown, h, toast } from "./dom";
import { hostUrlForGuestLink } from "../core/hostLink";
import { GENERAL_AGENT_DIR, GENERAL_AGENT_NAME } from "../core/quickActions";
import { agentName, displaySessionTitle, refresh, show, state, terminalVisible } from "./store";
import { createPane, disposePane, loadPane, refreshPane, scrollPaneToBottom, writePane, type Pane } from "./xtermPane";

const views = new Map<string, Pane>();
/** 上次真正展示过的终端；离开终端页后清空，回来时必须重新适配尺寸。 */
let shownTerminalId = "";
let shownSplit = false;
let syncTimer = 0;
let scrollListener: () => void = () => undefined;

/** 某个终端离开或回到底部时通知。 */
export function onTerminalScroll(listener: () => void): void {
  scrollListener = listener;
}

export const terminalAtBottom = (id: string): boolean => views.get(id)?.atBottom ?? true;

function syncView(id: string, view: Pane, focus: boolean): void {
  const box = $("terminals");
  if (box.clientWidth < 2 || box.clientHeight < 2) return;
  view.fit.fit();
  const { cols, rows } = view.term;
  // 先改一行再改回来，确保 CLI 收到窗口变化并按当前尺寸重绘。
  window.cagemate.terminals.resize(id, cols, Math.max(2, rows - 1));
  window.cagemate.terminals.resize(id, cols, rows);
  refreshPane(view);
  if (focus) view.term.focus();
}

function scheduleSync(id: string, view: Pane, focus: boolean): void {
  const ready = () => terminalVisible() && state.terminalId === id && views.has(id);
  // 先按当前可见尺寸刷新，等布局稳定后再通知 CLI 重绘，避免切回来只画出一部分。
  if (ready()) {
    view.fit.fit();
    refreshPane(view);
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
    refreshPane(view);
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
  void window.cagemate.openLink(url, accountId).catch((err: Error) => toast(err.message));
  show("browser");
}

async function openHostLink(url: string): Promise<void> {
  try {
    await refresh();
    const status = state.status;
    const target = hostUrlForGuestLink(url, status?.ports ?? [], status?.config.forwardPorts ?? false);
    await window.cagemate.openHostLink(target);
  } catch (err) {
    toast((err as Error).message);
  }
}

const IMAGE_DROP = /\.(png|jpe?g|gif|webp|bmp)$/i;

async function pasteClipboardImage(term: Terminal): Promise<boolean> {
  const guest = await window.cagemate.pasteImage();
  if (!guest) return false;
  term.paste(`${guest} `);
  term.focus();
  return true;
}

async function droppedPath(file: File): Promise<string> {
  if (!IMAGE_DROP.test(file.name)) return window.cagemate.dropFile(file);
  const ext = file.name.slice(file.name.lastIndexOf("."));
  return window.cagemate.uploadImage(await file.arrayBuffer(), ext);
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

/** 会话里 Ctrl+V 和系统粘贴支持图片，拖入文件贴路径。 */
function bindAttachments(id: string, pane: Pane): void {
  const { element, term } = pane;
  const session = () => state.terminals.find((item) => item.id === id)?.kind === "session";

  element.addEventListener(
    "paste",
    (event) => {
      if (!session()) return;
      event.preventDefault();
      event.stopPropagation();
      void (async () => {
        if (await pasteClipboardImage(term)) return;
        const text = await window.cagemate.clipboardText();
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

function pasteImageKey(id: string, event: KeyboardEvent, term: Terminal): boolean {
  if (state.terminals.find((item) => item.id === id)?.kind !== "session") return true;
  if (!event.ctrlKey || event.metaKey || event.altKey || event.key.toLowerCase() !== "v") return true;
  event.preventDefault();
  void pasteClipboardImage(term)
    .then((pasted) => {
      if (!pasted) window.cagemate.terminals.input(id, "\x16");
    })
    .catch((err: Error) => toast(err.message));
  return false;
}

function create(id: string): Pane {
  const view = createPane({
    host: $("terminals"),
    onInput: (data) => window.cagemate.terminals.input(id, data),
    onResize: (cols, rows) => window.cagemate.terminals.resize(id, cols, rows),
    // 普通点击在虚拟机浏览器打开；按住 Ctrl / Command 在本机打开。
    openLink: (url, event) => openLink(id, url, event),
    onKey: (event, term) => pasteImageKey(id, event, term),
    onAtBottom: () => scrollListener(),
  });
  bindAttachments(id, view);
  views.set(id, view);
  void window.cagemate.terminals.output(id).then((output) => {
    loadPane(view, output);
    if (terminalVisible() && state.terminalId === id) scheduleSync(id, view, true);
  });
  return view;
}

export function writeTerminal(id: string, data: string): void {
  const view = views.get(id);
  if (view) writePane(view, data);
}

/** 顶栏按钮：写出暂存的输出，回到底部并恢复跟随。 */
export function scrollTerminalToBottom(): void {
  const view = views.get(state.terminalId);
  if (view) scrollPaneToBottom(view);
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
    disposePane(view);
    views.delete(id);
  }
  if (!terminalVisible()) {
    shownTerminalId = "";
    return;
  }
  const info = state.terminals.find((t) => t.id === state.terminalId);
  if (!info) {
    // 切到文件标签等处再回来时要重新适配并聚焦。
    shownTerminalId = "";
    return;
  }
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
  if (cwd === GENERAL_AGENT_DIR) return GENERAL_AGENT_NAME;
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
  if (live) window.cagemate.terminals.release(live.id);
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
          window.cagemate.terminals.decide(info.id, { action: "cancel" });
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
          window.cagemate.terminals.decide(info.id, { action: "continue", choice });
        },
      }),
    ],
    () => window.cagemate.terminals.decide(info.id, { action: "cancel" }),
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
  window.cagemate.terminals.reopenLimit(state.terminalId);
};
new ResizeObserver(() => fitTerminal()).observe($("terminals"));
addEventListener("resize", () => fitTerminal());
