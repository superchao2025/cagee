// 对话标签：消息流、权限批准和输入框。agent 由主进程经 ACP 驱动。
import { ArrowUp, FileText, Folder, Plus, ShieldQuestion, Square, X } from "lucide";
import { defaultCompact } from "../core/chatContext";
import { chatBlocks, chatViews, isRunning, runningTasks, startsTurn, type ChatView } from "../core/chatGroups";
import { hasProposal, modeSwitch, nextMode, openPlan, type ModeSwitch, type OpenPlan } from "../core/chatPlan";
import { rewindSupport, sameTool } from "../core/chatRewind";
import type { ChatEntry, ChatItem } from "../core/chats";
import type { Agent } from "../core/gateway/agents";
import { newlineKeyLabel, sendKeyLabel, sendsOnEnter, type SendKey } from "../core/sendKey";
import type { SessionCli, SessionRecord } from "../core/sessions";
import type { ChatAttachment } from "../main/chatFiles";
import type { ChatSetup } from "../main/chatOptions";
import type { ChatActivity, ChatEvent, ChatLive, ChatOption, ChatPermission, ChatQueue } from "../main/chats";
import { activityView, busyIcon, steady, type ActivityContext } from "./chatActivity";
import { contextMeter, quotaMeter, settingsButton, syncControls, type ContextControl, type Setting } from "./chatControls";
import { editAttachments, editable, editorView, paintEditor, type ChatEdit } from "./chatEditor";
import { previewFiles, zoomable, zoomImage } from "./chatImages";
import { imageSource, itemShell, outputBlock, renderItem, toolParts, type ChatDiff } from "./chatItems";
import { attachmentMenu, openFile, previewAttachment, setLinkContext } from "./chatLinks";
import { choiceCategory, choiceName, modeLabel, optionLabel, type OptionLabel } from "./chatLabels";
import { renderQueue } from "./chatQueue";
import { dropForm, executeBar, formCard, modeButton, reviewView, type ReviewState } from "./chatReview";
import { closeTaskPanel, openedTasks, placeTaskPanel, renderTaskStrip, subagentView, teamView, tickTaskPanel, tickTasks, workflowView } from "./chatTasks";
import { $, askText, dropdown, h, keyed, toast } from "./dom";
import { lucide, lucideButton } from "./lucideIcon";
import { agentInstalled, agentName, changed, isOpen, post, refresh, sessionKinds, show, state, toolName } from "./store";
import { bytes } from "./vmPage";
import { CHAT_DRAFT, closeTab, renameChatDraft, revealTab, scopeOf } from "./workspaceState";
import { tabId } from "../core/workspaceTabs";

interface Kind {
  agent: Agent;
  cli?: SessionCli;
}

export interface Conversation {
  chainId: string;
  cwd: string;
  title: string;
  updatedAt: number;
  open: boolean;
  latest: SessionRecord;
}

const IMAGE_COUNT = 8;
const FILE_COUNT = 20;
const FILE_BYTES = 100_000_000;

const kindKey = (kind: Kind) => `${kind.agent}:${kind.cli ?? ""}`;
const kindOf = (value: { agent: Agent; cli?: SessionCli }): Kind => ({ agent: value.agent, cli: value.agent === "cursor" ? "grok" : undefined });

/** 当前打开的对话；空字符串是还没发出第一条消息的新对话。 */
let selected = "";
/** 输入框当前对应的对话或新对话草稿。 */
let shownKey = "";
let draftCwd = "";
let items = new Map<number, ChatItem>();
let live: ChatLive | null = null;
let loading = "";
let buffered: ChatEntry[] = [];
/** 载入期间被截掉的历史从哪一条开始。 */
let bufferedCut = Infinity;
/** 各对话里正在修改的消息，切走再回来还在。 */
const edits = new Map<string, ChatEdit>();
let attachments: ChatAttachment[] = [];
/** 正在读取或复制、还没就绪的附件。 */
const preparing: { key: string; name: string }[] = [];
let sending = false;
const chosen = new Map<string, Kind>();
const drafts = new Map<string, { text: string; attachments: ChatAttachment[] }>();
const activity = new Map<string, ChatActivity>();
const queues = new Map<string, ChatQueue>();
const limited = new Map<string, { agent: Agent; accountId: string }>();
/** 已画好的块；parts 是画它用到的数据。 */
const views = new Map<string, { node: Element; parts: unknown[] }>();
/** 用户亲手展开或收起的部分。 */
const toggles = new Map<string, boolean>();
let ticker: number | undefined;

interface Frame {
  scroll: HTMLElement;
  messages: HTMLElement;
  /** 消息末尾的提问表单和执行入口。 */
  asks: HTMLElement;
  pending: HTMLElement;
  banner: HTMLElement;
  permissions: HTMLElement;
  queue: HTMLElement;
  tasks: HTMLElement;
  slash: HTMLElement;
  images: HTMLElement;
  input: HTMLTextAreaElement;
  toolbar: HTMLElement;
}

let frame: Frame | undefined;

export function conversations(): Conversation[] {
  const chains = new Map<string, SessionRecord[]>();
  for (const record of state.status?.chatSessions ?? []) {
    const key = record.chainId || record.id;
    chains.set(key, [...(chains.get(key) ?? []), record]);
  }
  return [...chains]
    .map(([chainId, records]) => {
      const latest = records.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));
      return {
        chainId,
        cwd: latest.cwd,
        title: latest.title,
        updatedAt: latest.updatedAt,
        open: records.some((item) => item.open !== false),
        latest,
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

const current = () => conversations().find((item) => item.chainId === selected);

export const scopeConversations = (scope: string): Conversation[] => conversations().filter((item) => scopeOf(item.cwd) === scope);

/** 回复中或等待确认；没有运行中的工具时返回 undefined。 */
export const chatStatus = (chainId: string): ChatActivity | undefined => activity.get(chainId);

function lastUsed(): Kind | undefined {
  const last = [...items.keys()].sort((a, b) => b - a)[0];
  if (last !== undefined) return kindOf(items.get(last)!);
  const conversation = current();
  return conversation && kindOf(conversation.latest);
}

function currentKind(): Kind | undefined {
  const picked = chosen.get(shownKey);
  if (picked) return picked;
  if (selected) return live ? kindOf(live) : lastUsed();
  const kinds = sessionKinds().map(kindOf);
  const preferred = localStorage.getItem("chatAgent")?.replace(/^cursor:.*/, "cursor:grok");
  return kinds.find((item) => kindKey(item) === preferred) ?? kinds[0];
}

// ---- 消息 ----

function nearBottom(node: HTMLElement): boolean {
  return node.scrollHeight - node.scrollTop - node.clientHeight < 80;
}

/** seq 这一轮里改过的内容，给末尾的改动清单展开用。 */
function turnDiffs(seq: number): ChatDiff[] {
  const found: ChatDiff[] = [];
  for (let i = seq - 1; i >= 0; i--) {
    const item = items.get(i);
    if (!item || startsTurn(item)) break;
    if (item.type === "tool" && item.status === "completed") found.unshift(...item.content.filter((part): part is ChatDiff => part.type === "diff"));
  }
  return found;
}

function blockView(block: Exclude<ChatView, { type: "item" }>, active: boolean, context: ActivityContext): HTMLElement {
  if (block.type === "activity") return activityView(block, active, context);
  if (block.type === "review") {
    const chat = context.chat ?? "";
    return reviewView(block, reviewState(block.seq), context, {
      decide: (id, optionId) => void window.cagemate.chats.permission(chat, id, optionId).catch(report),
      execute: () => void executePlan({ seq: block.seq, at: block.item.at }),
      revise: revisePlan,
    });
  }
  if (block.type === "team") return teamView(block, context);
  return block.type === "workflow" ? workflowView(block, context) : subagentView(block, context);
}

/** 按当前条目和回合状态更新消息区，数据没变的块保留原节点。 */
function sync(): void {
  if (!frame) return;
  const stick = nearBottom(frame.scroll);
  const cwd = current()?.cwd ?? draftCwd;
  const entries = [...items].sort(([a], [b]) => a - b).map(([seq, item]) => ({ seq, item }));
  const grouped = chatBlocks(entries);
  const blocks = chatViews(grouped);
  const turnStart = entries.reduce((seq, entry) => (startsTurn(entry.item) ? entry.seq : seq), 0);
  const running = !!live && live.status !== "ready";
  const tasks = live?.tasks ?? [];
  const stale = new Set(views.keys());
  let edit = edits.get(selected);
  if (edit && !edit.sending && !loading && items.get(edit.seq)?.at !== edit.original.at) {
    edits.delete(selected);
    edit = undefined;
  }
  const canEdit = !!selected && !editBlocked();
  plan = planNow(entries, running || !!edit);
  let previous: ChatItem | undefined;
  let next = frame.messages.firstChild;
  for (const block of blocks) {
    const key = `${block.type}:${block.seq}`;
    const item = block.type === "activity" ? block.entries[0]!.item : block.item;
    const before = previous;
    const speaker = !before || before.type === "user" || before.agent !== item.agent;
    const turnLive = running && block.seq >= turnStart;
    // 回合里的最后一组一直算进行中，步骤之间不来回切换。
    const active = block.type === "activity" && turnLive && (block === blocks.at(-1) || block.entries.some((entry) => isRunning(entry.item)));
    const parts: unknown[] = [cwd, speaker, turnLive, active];
    const editing = block.type === "item" && edit?.seq === block.seq ? edit : undefined;
    const mayEdit = canEdit && !editing && block.type === "item" && block.item.type === "user" && !block.item.executed && !!rewindSupport(block.item);
    if (editing) parts.push(editing);
    else if (block.type !== "activity") parts.push(block.item, mayEdit);
    if (block.type === "workflow") parts.push(!!block.continued);
    if (block.type === "review") parts.push(JSON.stringify(reviewState(block.seq)));
    if (block.type === "team") parts.push(...block.members.flatMap((member) => [member.seq, member.item]));
    if (block.type !== "item") parts.push(...block.entries.map((entry) => entry.item));
    if (block.type !== "item" && block.type !== "activity") {
      const inside = parts.flatMap((part) => {
        const tool = part as ChatItem | undefined;
        return tool?.type === "tool" && tasks.includes(tool.toolCallId) ? [tool.toolCallId] : [];
      });
      parts.push(inside.join());
    }
    const view = views.get(key);
    let node = view?.node;
    if (!node || parts.length !== view!.parts.length || parts.some((part, index) => part !== view!.parts[index])) {
      const old = node;
      const context: ActivityContext = {
        cwd,
        chat: selected,
        turnLive,
        tasks,
        isOpen: (id, fallback = false) => toggles.get(id) ?? fallback,
        toggled: (id, open) => void toggles.set(id, open),
      };
      if (editing) {
        editing.view ??= buildEditor(editing);
        node = itemShell(editing.original, before, editing.view.root);
      } else if (block.type === "item") {
        node = renderItem(block.item, cwd, before, block.item.type === "changes" ? turnDiffs(block.seq) : []);
        if (block.item.type === "user" && block.item.files?.length) previewFiles(node, selected, frame.scroll);
        if (mayEdit) editable(node as HTMLElement, () => openEdit(block.seq));
      }
      else node = itemShell(item, before, blockView(block, active, context));
      if (old) {
        if (next === old) next = node;
        const scrolled = [...old.querySelectorAll<HTMLElement>(".task-result, .task-prompt, pre")].map((part) => part.scrollTop);
        old.replaceWith(node);
        // 进度刷新时，正在看的内容留在原处。
        if (scrolled.some(Boolean)) node.querySelectorAll<HTMLElement>(".task-result, .task-prompt, pre").forEach((part, index) => (part.scrollTop = scrolled[index] ?? 0));
      }
      views.set(key, { node, parts });
    }
    if (node === next) next = node.nextSibling;
    else frame.messages.insertBefore(node, next);
    node.classList.toggle("chat-dropped", !!edit && block.seq > edit.seq);
    if (editing && node !== view?.node) editing.view?.resize();
    stale.delete(key);
    previous = item;
  }
  for (const key of stale) {
    views.get(key)!.node.remove();
    views.delete(key);
  }
  const liveness = (seq: number) => ({ turnLive: running && seq >= turnStart, tasks });
  const working = runningTasks(grouped, liveness, openedTasks(selected));
  renderTaskStrip(frame.tasks, {
    chat: selected,
    tasks: working,
    above: frame.permissions,
    find: (seq) => {
      const block = grouped.find((item) => item.seq === seq);
      if (block?.type !== "subagent" && block?.type !== "workflow") return undefined;
      return { block, context: { cwd, chat: selected, ...liveness(seq), isOpen: () => false } };
    },
  });
  if (working.length && ticker === undefined) {
    ticker = window.setInterval(() => {
      if (frame) tickTasks(frame.messages);
      tickTaskPanel();
    }, 1_000);
  } else if (!working.length && ticker !== undefined) {
    clearInterval(ticker);
    ticker = undefined;
  }
  if (edit) refreshEditor(edit);
  renderAsks(frame.asks, cwd);
  if (stick) frame.scroll.scrollTop = frame.scroll.scrollHeight;
}

function paintAll(): void {
  if (!frame) return;
  views.clear();
  frame.messages.replaceChildren();
  sync();
  frame.scroll.scrollTop = frame.scroll.scrollHeight;
}

// ---- 操作 ----

function saveDraft(): void {
  if (frame && shownKey) drafts.set(shownKey, { text: frame.input.value, attachments });
}

async function load(chainId: string): Promise<void> {
  try {
    const snapshot = await window.cagemate.chats.open(chainId);
    if (selected !== chainId) return;
    items = new Map([...snapshot.entries.filter((entry) => entry.seq < bufferedCut), ...buffered].map((entry) => [entry.seq, entry.item]));
    live = snapshot.live;
    queues.set(chainId, snapshot.queue);
  } catch (err) {
    toast((err as Error).message);
  }
  loading = "";
  buffered = [];
  bufferedCut = Infinity;
  paintAll();
  redraw();
}

function switchTo(chainId: string, scope: string, key: string): void {
  saveDraft();
  shownKey = key;
  selected = chainId;
  draftCwd = scope;
  items = new Map();
  live = null;
  toggles.clear();
  closeTaskPanel();
  buffered = [];
  bufferedCut = Infinity;
  loading = chainId;
  attachments = drafts.get(key)?.attachments ?? [];
  // 离开期间对话可能在后台用过，回来时重新取一次配置。
  for (const [name, entry] of setups) if (chainId && name.startsWith(`${chainId}|`)) entry.at = 0;
  if (frame) {
    frame.input.value = drafts.get(key)?.text ?? "";
    resizeInput();
    hideSlash();
  }
  paintAll();
  requestAnimationFrame(() => (edits.get(chainId)?.view?.input ?? frame?.input)?.focus());
  if (chainId) void load(chainId);
}

/** 在工作区里打开对话标签；不传对话时是新对话。 */
export function openChat(scope: string, chainId = CHAT_DRAFT): void {
  revealTab(scope, tabId("chat", chainId));
  show("workspace");
  // 新对话标签已经在前台时不会重新切换，这里补一次聚焦。
  if (chainId === CHAT_DRAFT) requestAnimationFrame(() => frame?.input.focus());
}

async function submit(): Promise<void> {
  if (!frame || sending) return;
  const text = frame.input.value.trim();
  if (preparing.some((item) => item.key === shownKey)) {
    toast("附件还在处理，请稍候");
    return;
  }
  const images = attachments.flatMap((item) => (item.type === "image" ? [{ mimeType: item.mimeType, data: item.data }] : []));
  const files = attachments.flatMap((item) => (item.type === "file" ? [item.id] : []));
  if (!text && !attachments.length) return;
  const kind = currentKind();
  if (!kind) {
    toast("请先在账号与设置里添加并登录账号");
    return;
  }
  const conversation = current();
  const chainId = selected;
  const key = shownKey;
  const cwd = conversation?.cwd ?? draftCwd;
  const submitted = attachments;
  sending = true;
  redraw();
  try {
    const sent = await window.cagemate.chats.send({ chainId: chainId || undefined, agent: kind.agent, cli: kind.cli, cwd, text, images, files });
    localStorage.setItem("chatAgent", kindKey(kind));
    // 新对话里选好的配置跟着这条消息交给对话。
    const draft = setups.get(`draft:${cwd}|${kindKey(kind)}`);
    if (!chainId && draft) {
      setups.delete(`draft:${cwd}|${kindKey(kind)}`);
      setups.set(`${sent}|${kindKey(kind)}`, draft);
    }
    chosen.delete(key);
    limited.delete(sent);
    drafts.delete(key);
    // 发送期间用户可能已经切到别的对话。
    if (shownKey === key) {
      frame.input.value = "";
      // 发送期间新添加的附件留给下一条。
      attachments = attachments.filter((item) => !submitted.includes(item));
      resizeInput();
    }
    await refresh();
    if (!chainId) {
      renameChatDraft(cwd, sent);
      changed();
    }
  } catch (err) {
    toast((err as Error).message);
  } finally {
    sending = false;
    redraw();
  }
}

// ---- Agent / Plan 模式 ----

interface PlanNow {
  /** 回合结束后可以执行的计划。 */
  open?: OpenPlan;
  /** 最近一张计划卡片。 */
  latest?: number;
  resume?: string;
}

let plan: PlanNow = {};

function modeNow(): { mode?: ModeSwitch; configure?: Configure } {
  const kind = currentKind();
  const config = setupFor(kind, live && kind && kindKey(kindOf(live)) === kindKey(kind) ? live : null);
  return config ? { mode: modeSwitch(config.setup), configure: config.configure } : {};
}

function planNow(entries: ChatEntry[], held: boolean): PlanNow {
  const latest = entries.findLast(({ item }) => item.type === "tool" && !item.parent && hasProposal(item.proposal))?.seq;
  const found = held || !selected ? undefined : openPlan(entries);
  const source = found && items.get(found.seq);
  const kind = currentKind();
  if (!found || !source || !kind || !sameTool(source, kind)) return { latest };
  const { mode, configure } = modeNow();
  // 只写在回复里的方案，用户自己离开 Plan 后就不再提示。
  if (!mode || (!found.proposal && mode.current !== "plan")) return { latest };
  const resume = mode.permissions.find((item) => item.value === mode.agent);
  return { open: found, latest, resume: resume && choiceName(resume.name, "mode", resume.value) };
}

function reviewState(seq: number): ReviewState {
  const review = live?.permissions.find((item) => item.plan?.seq === seq);
  if (review?.plan) return { review: { id: review.id, choices: review.plan.choices } };
  if (plan.open?.proposal && plan.open.seq === seq) return { open: true, resume: plan.resume, busy: sending };
  return plan.latest !== undefined && seq < plan.latest ? { replaced: true } : {};
}

/** 交给给出这份计划的工具执行；输入框里没发出的内容留着。 */
async function executePlan(target: { seq: number; at: number }): Promise<void> {
  const conversation = current();
  const kind = currentKind();
  if (!conversation || !kind || sending) return;
  const key = shownKey;
  sending = true;
  redraw();
  try {
    await window.cagemate.chats.send({ chainId: conversation.chainId, agent: kind.agent, cli: kind.cli, cwd: conversation.cwd, text: "", execute: target });
    chosen.delete(key);
    limited.delete(conversation.chainId);
    if (frame && shownKey === key) frame.scroll.scrollTop = frame.scroll.scrollHeight;
    await refresh();
  } catch (err) {
    toast((err as Error).message);
  } finally {
    sending = false;
    redraw();
  }
}

function revisePlan(): void {
  if (!frame) return;
  if (!live?.permissions.some((item) => item.plan)) {
    const { mode, configure } = modeNow();
    if (mode && mode.current !== "plan") configure?.(mode.id, "plan");
  }
  frame.input.focus();
  frame.input.setSelectionRange(frame.input.value.length, frame.input.value.length);
}

function renderAsks(node: HTMLElement, cwd: string): void {
  const chat = selected;
  const forms = (live?.permissions ?? []).filter((item) => item.form);
  const bar = plan.open && !plan.open.proposal ? plan.open : undefined;
  keyed(node, [chat, forms.map((item) => item.id), bar && [bar.seq, bar.at, sending, plan.resume]], () => [
    ...forms.map((item) =>
      formCard(item.id, item.form!, item.from, cwd, (answers) => {
        dropForm(item.id);
        void window.cagemate.chats.answer(chat, item.id, answers).catch(report);
      }),
    ),
    bar && executeBar(sending, plan.resume, { execute: () => void executePlan({ seq: bar.seq, at: bar.at }) }),
  ]);
}

/** 回复中途换模式，各工具的表现不一，等这一轮结束再换。 */
const modeBlocked = (): string | undefined => (live && live.status !== "ready" ? "回复结束后可以切换模式" : undefined);

function modeField(config: { setup: ChatSetup; configure: Configure } | undefined, blocked: string | undefined, input: () => HTMLElement | undefined, shortcut: boolean): HTMLElement | undefined {
  const mode = config && modeSwitch(config.setup);
  if (!config || !mode) return undefined;
  return modeButton(
    mode,
    (value) => {
      config.configure(mode.id, value);
      input()?.focus({ preventScroll: true });
    },
    blocked,
    shortcut,
  );
}

// ---- 修改已发出的消息 ----

/** 现在不能修改消息的原因。 */
function editBlocked(): string | undefined {
  if (live && live.status !== "ready") return "回复结束后才能修改消息";
  if (live?.tasks?.length) return "还有子代理或工作流在运行，结束后才能修改消息";
  return undefined;
}

function openEdit(seq: number): void {
  const item = items.get(seq);
  if (item?.type !== "user" || !selected) return;
  const blocked = editBlocked();
  if (blocked) return toast(blocked);
  const opened = edits.get(selected);
  if (opened?.sending) return;
  if (opened && opened.text.trim() !== opened.original.text.trim() && !confirm("放弃另一条消息上还没发送的修改？")) return;
  const edit: ChatEdit = { chainId: selected, seq, original: item, text: item.text, attachments: editAttachments(item), preparing: [], sending: false };
  edits.set(selected, edit);
  sync();
  const input = edit.view?.input;
  if (!input) return;
  input.focus({ preventScroll: true });
  input.setSelectionRange(input.value.length, input.value.length);
  edit.view!.root.scrollIntoView({ block: "nearest" });
}

function closeEdit(edit: ChatEdit): void {
  if (edit.sending || edits.get(edit.chainId) !== edit) return;
  edits.delete(edit.chainId);
  sync();
  frame?.input.focus({ preventScroll: true });
}

async function prepareEdit(edit: ChatEdit, name: string, load: () => Promise<ChatAttachment[]>): Promise<void> {
  if (edit.sending) return;
  edit.preparing = [...edit.preparing, name];
  refreshEditor(edit);
  try {
    for (const item of await load()) {
      const limit = item.type === "image" ? IMAGE_COUNT : FILE_COUNT;
      if (edit.attachments.filter((other) => other.type === item.type).length >= limit) toast(item.type === "image" ? `一次最多发送 ${limit} 张图片` : `一次最多发送 ${limit} 个文件`);
      else edit.attachments = [...edit.attachments, item];
    }
  } catch (err) {
    toast((err as Error).message);
  } finally {
    const rest = [...edit.preparing];
    rest.splice(rest.indexOf(name), 1);
    edit.preparing = rest;
    refreshEditor(edit);
  }
}

function buildEditor(edit: ChatEdit) {
  return editorView(edit, {
    sendKey,
    changed: () => refreshEditor(edit),
    submit: () => void submitEdit(edit),
    cancel: () => closeEdit(edit),
    addFiles: (files) => {
      for (const file of files) void prepareEdit(edit, file.name, async () => [await attachFile(file)]);
    },
    pasteFiles: (files) => void prepareEdit(edit, "剪贴板内容", () => clipboardAttachments(files)),
  });
}

/** 修改后仍交给原来处理这条消息的工具。 */
function refreshEditor(edit: ChatEdit): void {
  if (edit.chainId !== selected || edits.get(selected) !== edit) return;
  const kind = kindOf(edit.original);
  const view = live && kindKey(kindOf(live)) === kindKey(kind) ? live : null;
  const config = setupFor(kind, view);
  paintEditor(
    edit,
    {
      key: [config?.setup.options, config?.setup.modes, config?.setup.resume, config?.loading, !!view],
      fields: () => [
        h("span", { class: "chat-edit-tool", textContent: toolName(kind.agent, kind.cli) }),
        modeField(config, undefined, () => edit.view?.input, false),
        ...(config ? modelFields(config.setup, config.configure) : []),
        config?.loading && h("span", { class: "chat-setup-loading", title: "正在读取模型和配置" }, h("span", { class: "spinner" }), "读取模型…"),
      ],
      sendKey: sendKey(),
      blocked: edit.sending ? undefined : editBlocked(),
    },
    { submit: () => void submitEdit(edit), cancel: () => closeEdit(edit) },
    (item) =>
      attachmentCard(item, () => {
        edit.attachments = edit.attachments.filter((other) => other !== item);
        refreshEditor(edit);
      }),
  );
}

async function submitEdit(edit: ChatEdit): Promise<void> {
  const conversation = current();
  if (edit.sending || sending || conversation?.chainId !== edit.chainId) return;
  const blocked = editBlocked() ?? (edit.preparing.length ? "附件还在处理，请稍候" : undefined);
  if (blocked) return toast(blocked);
  const text = edit.text.trim();
  if (!text && !edit.attachments.length) return;
  const kind = kindOf(edit.original);
  edit.sending = true;
  refreshEditor(edit);
  try {
    await window.cagemate.chats.send({
      chainId: edit.chainId,
      agent: kind.agent,
      cli: kind.cli,
      cwd: conversation.cwd,
      text,
      images: edit.attachments.flatMap((item) => (item.type === "image" ? [{ mimeType: item.mimeType, data: item.data }] : [])),
      files: edit.attachments.flatMap((item) => (item.type === "file" ? [item.id] : [])),
      edit: { seq: edit.seq, at: edit.original.at },
    });
    if (edits.get(edit.chainId) === edit) edits.delete(edit.chainId);
    chosen.delete(edit.chainId);
    limited.delete(edit.chainId);
    if (selected === edit.chainId) frame?.input.focus({ preventScroll: true });
    await refresh();
  } catch (err) {
    toast((err as Error).message);
  } finally {
    edit.sending = false;
    redraw();
  }
}

function pickKind(next: Kind): void {
  const previous = selected && !loading ? lastUsed() : undefined;
  chosen.set(shownKey, next);
  redraw();
  // 输入框里有没发出的内容时不自动开始，发送时连同上文一起交过去。
  if (previous && kindKey(previous) !== kindKey(next) && !frame?.input.value.trim() && !attachments.length && !preparing.some((item) => item.key === shownKey)) void takeOver(next);
}

/** 换了工具：让它立即读上文接着做。 */
async function takeOver(kind: Kind): Promise<void> {
  const conversation = current();
  if (!conversation || sending) return;
  const key = shownKey;
  sending = true;
  redraw();
  try {
    await window.cagemate.chats.send({ chainId: conversation.chainId, agent: kind.agent, cli: kind.cli, cwd: conversation.cwd, text: "", takeover: true });
    localStorage.setItem("chatAgent", kindKey(kind));
    chosen.delete(key);
    limited.delete(conversation.chainId);
    await refresh();
  } catch (err) {
    toast((err as Error).message);
  } finally {
    sending = false;
    redraw();
  }
}

/** 压缩上下文；输入框里没发出的内容留着。 */
async function compactContext(kind: Kind): Promise<void> {
  const conversation = current();
  if (!conversation || sending) return;
  sending = true;
  redraw();
  try {
    await window.cagemate.chats.send({ chainId: conversation.chainId, agent: kind.agent, cli: kind.cli, cwd: conversation.cwd, text: "", compact: true });
    limited.delete(conversation.chainId);
    await refresh();
  } catch (err) {
    toast((err as Error).message);
  } finally {
    sending = false;
    redraw();
  }
}

/** 工具在运行时用实时数据，否则用上一轮记下的。 */
function contextControl(kind: Kind | undefined, view: ChatLive | null, busy: boolean): ContextControl | undefined {
  if (!kind || !selected) return undefined;
  const record = view ? undefined : state.status?.chatSessions.find((item) => (item.chainId || item.id) === selected && `${item.agent}:${item.cli ?? ""}` === kindKey(kind));
  if (!view && !record?.nativeId) return undefined;
  const usage = view ? view.usage : record?.context?.usage;
  const command = view ? view.compact : record?.context ? record.context.compact : defaultCompact(kind.agent);
  const known = usage?.size ? usage : undefined;
  if (!known && !command) return undefined;
  const previous = lastUsed();
  const blocked = busy || sending ? "回复结束后可以压缩。" : !view && previous && kindKey(previous) !== kindKey(kind) ? "先发一条消息让这个工具接手，再压缩。" : undefined;
  return { usage: known, compact: command ? () => void compactContext(kind) : undefined, compacting: !!view?.compacting, blocked };
}

export async function renameConversation(chainId: string, title: string): Promise<void> {
  await post("/chats/title", { chainId, title }).catch((err: Error) => toast(err.message));
  await refresh();
}

export async function askRenameConversation(conversation: Conversation): Promise<void> {
  const title = await askText("重命名对话", "名称", conversation.title, 80);
  if (title && title !== conversation.title) await renameConversation(conversation.chainId, title);
}

export async function removeConversation(conversation: Conversation): Promise<void> {
  if (!confirm("删除这个对话？之后可以在回收站里恢复。")) return;
  try {
    await window.cagemate.chats.release(conversation.chainId);
    await post("/chats/close", { chainId: conversation.chainId });
    const scope = scopeOf(conversation.cwd);
    if (scope) closeTab(scope, tabId("chat", conversation.chainId));
  } catch (err) {
    toast((err as Error).message);
  }
  await refresh();
}

export async function restoreConversation(conversation: Conversation): Promise<void> {
  await post("/chats/restore", { chainId: conversation.chainId }).catch((err: Error) => toast(err.message));
  await refresh();
}

/** 彻底删除；调用方负责确认。 */
export async function purgeConversations(chainIds: string[]): Promise<void> {
  for (const chainId of chainIds) {
    try {
      const result = await post<{ warnings: string[] }>("/chats/purge", { chainId });
      if (result.warnings.length) toast(result.warnings[0]!);
    } catch (err) {
      toast((err as Error).message);
    }
  }
  await refresh();
}

// ---- 附件与输入 ----

/** 有本机路径的交给主进程；剪贴板里没有路径的把内容交过去，大图由主进程压缩。 */
async function attachFile(file: File): Promise<ChatAttachment> {
  const attached = await window.cagemate.chats.attach(file);
  if (attached) return attached;
  if (file.size > FILE_BYTES) throw new Error(`${file.name} 超过 100MB，无法复制到虚拟机`);
  const ext = /^image\/(png|jpeg|gif|webp|bmp|tiff)$/.exec(file.type)?.[1];
  const name = ext && !/\.(png|jpe?g|gif|webp|bmp|tiff?)$/i.test(file.name) ? `${file.name || "image"}.${ext}` : file.name;
  return window.cagemate.chats.attachData(name, await file.arrayBuffer());
}

/** 附件放进发起添加时所在的对话，处理期间用户可能已经切走。 */
function keep(key: string, item: ChatAttachment): void {
  const draft = drafts.get(key) ?? { text: "", attachments: [] };
  const list = key === shownKey ? attachments : draft.attachments;
  const limit = item.type === "image" ? IMAGE_COUNT : FILE_COUNT;
  if (list.filter((other) => other.type === item.type).length >= limit) {
    toast(item.type === "image" ? `一次最多发送 ${limit} 张图片` : `一次最多发送 ${limit} 个文件`);
    return;
  }
  if (key === shownKey) attachments = [...list, item];
  else drafts.set(key, { ...draft, attachments: [...list, item] });
}

async function prepare(name: string, load: () => Promise<ChatAttachment[]>): Promise<void> {
  const pending = { key: shownKey, name };
  preparing.push(pending);
  renderAttachments();
  try {
    for (const item of await load()) keep(pending.key, item);
  } catch (err) {
    toast((err as Error).message);
  } finally {
    preparing.splice(preparing.indexOf(pending), 1);
    renderAttachments();
  }
}

function addFiles(files: File[]): void {
  for (const file of files) void prepare(file.name, async () => [await attachFile(file)]);
}

async function clipboardAttachments(files: File[]): Promise<ChatAttachment[]> {
  // 从访达复制的文件要读系统剪贴板，粘贴事件里可能只有它的图标。
  const copied = await window.cagemate.chats.attachClipboard();
  return copied.length ? copied : Promise.all(files.map(attachFile));
}

function pasteFiles(files: File[]): void {
  void prepare("剪贴板内容", () => clipboardAttachments(files));
}

function attachmentCard(attachment: ChatAttachment, drop?: () => void): HTMLElement {
  const remove = lucideButton(
    X,
    "移除",
    drop ??
      (() => {
        attachments = attachments.filter((item) => item !== attachment);
        renderAttachments();
      }),
  );
  if (attachment.type === "image") {
    return h("div", { class: "chat-attachment" }, zoomable(imageSource(attachment), "待发送的图片"), remove);
  }
  if (attachment.preview) {
    return h("div", { class: "chat-attachment" }, zoomable(imageSource(attachment.preview), attachment.name), remove);
  }
  return h(
    "div",
    {
      class: "chat-attachment file previewable",
      title: `点击预览\n${attachment.name}`,
      onclick: (event: MouseEvent) => {
        if (!(event.target as Element).closest("button")) void previewAttachment(attachment.id, attachment.name);
      },
      oncontextmenu: (event: MouseEvent) => attachmentMenu(event, event.currentTarget as HTMLElement, attachment.id, attachment.name),
    },
    lucide(attachment.folder ? Folder : FileText),
    h("span", { class: "chat-file-name", textContent: attachment.name }),
    !attachment.folder && h("span", { class: "meta", textContent: bytes(attachment.size) }),
    remove,
  );
}

function renderAttachments(): void {
  if (!frame) return;
  const loadingNames = preparing.filter((item) => item.key === shownKey).map((item) => item.name);
  // 图片数据很大，重画判断只看长度。
  const key = [shownKey, attachments.map((item) => (item.type === "file" ? item.id : item.data.length)), loadingNames];
  keyed(frame.images, key, () => [
    ...attachments.map((item) => attachmentCard(item)),
    ...loadingNames.map((name) =>
      h("div", { class: "chat-attachment file" }, h("span", { class: "spinner" }), h("span", { class: "chat-file-name", textContent: name })),
    ),
  ]);
  renderToolbar(frame);
}

function resizeInput(): void {
  if (!frame) return;
  frame.input.style.height = "auto";
  frame.input.style.height = `${Math.min(frame.input.scrollHeight, 220)}px`;
}

let slashIndex = 0;

const slashMatches = () => {
  const value = frame?.input.value ?? "";
  if (!live || !/^\/\S*$/.test(value)) return [];
  const query = value.slice(1).toLowerCase();
  return live.commands.filter((command) => command.name.toLowerCase().includes(query)).slice(0, 12);
};

function hideSlash(): void {
  if (frame) frame.slash.hidden = true;
}

function pickCommand(name: string): void {
  if (!frame) return;
  frame.input.value = `/${name} `;
  hideSlash();
  resizeInput();
  frame.input.focus();
}

function renderSlash(): void {
  if (!frame) return;
  const matches = slashMatches();
  frame.slash.hidden = !matches.length;
  slashIndex = Math.min(slashIndex, Math.max(0, matches.length - 1));
  frame.slash.replaceChildren(
    ...matches.map((command, index) =>
      h(
        "button",
        {
          type: "button",
          class: index === slashIndex ? "active" : "",
          onmousedown: (event: MouseEvent) => {
            event.preventDefault();
            pickCommand(command.name);
          },
        },
        h("strong", { textContent: `/${command.name}` }),
        h("span", { textContent: command.hint ? `${command.hint}　${command.description}` : command.description }),
      ),
    ),
  );
}

const sendKey = (): SendKey => state.status?.config.sendKey ?? "enter";

function sendByKey(event: KeyboardEvent): void {
  event.preventDefault();
  if (event.repeat) return;
  hideSlash();
  void submit();
}

function onKey(event: KeyboardEvent): void {
  if (!frame || event.isComposing) return;
  const send = event.key === "Enter" && sendsOnEnter(sendKey(), event);
  // 功能键组合直接发送；单按 Enter 在命令列表打开时先选命令。
  if (send && sendKey() === "modifier") return sendByKey(event);
  if (!frame.slash.hidden) {
    const matches = slashMatches();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      slashIndex = (slashIndex + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length;
      renderSlash();
      return;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      if (matches[slashIndex]) pickCommand(matches[slashIndex].name);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      hideSlash();
      return;
    }
  }
  if (event.key === "Tab" && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const { mode, configure } = modeNow();
    if (mode && configure) {
      event.preventDefault();
      if (event.repeat) return;
      const blocked = modeBlocked();
      if (blocked) toast(blocked);
      else configure(mode.id, nextMode(mode));
      return;
    }
  }
  if (send) sendByKey(event);
}

// ---- 页面结构 ----

function build(): Frame {
  const messages = h("div", { class: "chat-messages" });
  const pending = h("div", { class: "chat-pending" });
  const asks = h("div", { class: "chat-asks" });
  const scroll = h("div", { class: "chat-scroll" }, messages, pending, asks);
  const banner = h("div", { class: "chat-banner", hidden: true });
  const permissions = h("div", { class: "chat-permissions" });
  const slash = h("div", { class: "chat-slash", hidden: true });
  const images = h("div", { class: "chat-attachments" });
  const input = h("textarea", { rows: 2 });
  const toolbar = h("div", { class: "chat-toolbar" });
  const root = $("chat-root");
  const queue = h("div", { class: "chat-queue", hidden: true });
  const tasks = h("div", { class: "task-strip", hidden: true });
  const composer = h("div", { class: "chat-composer" }, slash, tasks, queue, h("div", { class: "chat-box" }, images, input, toolbar));
  input.oninput = () => {
    resizeInput();
    if (frame) renderToolbar(frame);
    slashIndex = 0;
    renderSlash();
  };
  input.onkeydown = onKey;
  input.onblur = () => setTimeout(hideSlash, 100);
  input.onpaste = (event) => {
    if (!event.clipboardData?.types.includes("Files")) return;
    event.preventDefault();
    pasteFiles([...event.clipboardData.files]);
  };
  // 拖到对话区任意位置都算添加附件。
  root.ondragover = (event) => {
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  };
  root.ondrop = (event) => {
    const files = [...(event.dataTransfer?.files ?? [])];
    if (!files.length) return;
    event.preventDefault();
    addFiles(files);
  };
  const openLink = (event: MouseEvent) => {
    const target = event.target as HTMLElement;
    if (target instanceof HTMLImageElement && target.closest(".chat-images")) zoomImage(target.src);
    const file = target.closest<HTMLElement>("[data-file]");
    if (file) void previewAttachment(file.dataset.file!, file.dataset.name ?? "");
    const opener = target.closest<HTMLElement>("[data-open]");
    if (opener) {
      // 按钮在 summary 里，打开文件时不顺带展开对比。
      event.preventDefault();
      openFile(opener.dataset.open!, current()?.cwd ?? draftCwd);
    }
  };
  setLinkContext(() => {
    const conversation = current();
    const agent = conversation?.latest.agent ?? currentKind()?.agent;
    const account = conversation?.latest.accountId || state.status?.accounts.find((item) => item.agent === agent && item.current)?.id || "";
    return { chat: selected, cwd: conversation?.cwd ?? draftCwd, scope: draftCwd, accountId: account };
  });
  messages.addEventListener("click", openLink);
  messages.addEventListener("contextmenu", (event) => {
    const file = (event.target as Element).closest<HTMLElement>("[data-file]");
    if (file) attachmentMenu(event, file, file.dataset.file!, file.dataset.name ?? "");
  });
  composer.addEventListener("click", (event) => {
    if ((event.target as Element).closest(".task-panel")) openLink(event);
  });
  root.replaceChildren(scroll, banner, permissions, composer);
  return { scroll, messages, asks, pending, banner, permissions, queue, tasks, slash, images, input, toolbar };
}

/** 带名称的下拉：名称说明这一项管什么，悬停看解释。 */
function field(
  label: OptionLabel,
  value: string,
  choices: [string, string][],
  pick: (value: string) => void,
): HTMLButtonElement {
  const node: HTMLButtonElement = dropdown(value, choices, () => pick(node.value), choices.length > 8);
  node.classList.add("chat-field");
  // 只显示当前值，点击仍弹出选择。
  node.querySelector(".icon")?.remove();
  node.setAttribute("aria-label", `${label.label}：${node.textContent}`);
  node.title = label.hint;
  return node;
}

const isModel = (option: ChatOption): boolean => option.category === "model";

type Configure = (id: string, value: string) => void;

/** 模型以外的配置。 */
function settings(view: ChatSetup, configure: Configure): Setting[] {
  const byMode = view.options.some((option: ChatOption) => option.category === "mode");
  const choices = (option: ChatOption): [string, string][] =>
    option.choices.map((item): [string, string] => [item.value, choiceName(item.name, choiceCategory(option), item.value)]);
  // 工作模式单独放在工具栏上；和权限合在一项里时，这里只留权限。
  const mode = modeSwitch(view);
  const permission: Setting[] =
    mode && !mode.exclusive
      ? [
          {
            label: mode.current === "plan" ? { label: modeLabel.label, hint: "退出 Plan 模式后，改文件、执行命令前是否需要你确认" } : modeLabel,
            value: mode.agent,
            choices: mode.permissions.map((item): [string, string] => [item.value, choiceName(item.name, "mode", item.value)]),
            pick: (value: string) => configure(mode.current === "plan" ? RESUME : mode.id, value),
          },
        ]
      : [];
  return [
    ...permission,
    ...view.options
      .filter((option) => !isModel(option) && option.id !== mode?.id)
      .map((option) => ({
        label: optionLabel(option),
        value: option.value,
        choices: choices(option),
        pick: (value: string) => configure(option.id, value),
      })),
    ...(view.modes && !byMode && mode?.id !== MODE
      ? [
          {
            label: modeLabel,
            value: view.modes.current,
            choices: view.modes.available.map((item): [string, string] => [item.value, choiceName(item.name)]),
            pick: (value: string) => configure(MODE, value),
          },
        ]
      : []),
  ];
}

function modelFields(view: ChatSetup, configure: Configure): HTMLElement[] {
  return view.options.filter(isModel).map((option) =>
    field(
      optionLabel(option),
      option.value,
      option.choices.map((item): [string, string] => [item.value, choiceName(item.name, "model", item.value)]),
      (value) => configure(option.id, value),
    ),
  );
}

const MODE = "__mode";
const RESUME = "__resume";
const SETUP_RETRY_MS = 60_000;
/** 工具没启动时显示的配置，按对话和工具分开。 */
const setups = new Map<string, { setup?: ChatSetup; loading: boolean; at: number }>();

const emptySetup = (setup: ChatSetup | undefined) => !setup || (!setup.options.length && !setup.modes);

/** 当前对话里这个工具的配置：运行中用实时的，否则用记下的。 */
function setupFor(kind: Kind | undefined, view: ChatLive | null): { setup: ChatSetup; configure: Configure; loading: boolean } | undefined {
  if (!kind) return undefined;
  const cwd = current()?.cwd ?? draftCwd;
  const target = { chainId: selected || undefined, agent: kind.agent, cli: kind.cli, cwd };
  const key = `${selected || `draft:${cwd}`}|${kindKey(kind)}`;
  if (view && view.status !== "starting") {
    // 记下最新的，进程释放后接着显示。
    if (!emptySetup(view)) setups.set(key, { setup: { modes: view.modes, options: view.options, resume: view.resume }, loading: false, at: Date.now() });
    const { chainId } = view;
    return {
      setup: view,
      loading: false,
      configure: (id, value) => void (id === MODE ? window.cagemate.chats.setMode(chainId, value) : window.cagemate.chats.setOption(chainId, id, value)).catch(report),
    };
  }
  let entry = setups.get(key);
  const reachable = isOpen() && agentInstalled(kind.agent) && !state.status?.blocked?.[kind.agent];
  if (!view && reachable && (!entry || (!entry.loading && (!entry.at || (emptySetup(entry.setup) && Date.now() - entry.at > SETUP_RETRY_MS))))) {
    const next: { setup?: ChatSetup; loading: boolean; at: number } = { setup: entry?.setup, loading: emptySetup(entry?.setup), at: Date.now() };
    entry = next;
    setups.set(key, next);
    void window.cagemate.chats
      .setup(target)
      .then((setup) => (next.setup = setup), () => undefined)
      .finally(() => {
        next.loading = false;
        next.at = Date.now();
        redraw();
      });
  }
  if (!entry) return undefined;
  const shown = entry;
  return {
    setup: shown.setup ?? { options: [] },
    loading: shown.loading,
    configure: (id, value) =>
      void window.cagemate.chats.preset(target, id, value).then((setup) => {
        setups.set(key, { setup, loading: false, at: Date.now() });
        redraw();
      }, report),
  };
}

const report = (err: Error) => toast(err.message);

const queueActions = {
  send(id: string): void {
    const kind = currentKind();
    if (!kind) return;
    chosen.delete(shownKey);
    limited.delete(selected);
    void window.cagemate.chats.resumeQueue(selected, id, kind).catch(report);
  },
  edit(id: string): void {
    const key = shownKey;
    void window.cagemate.chats.unqueue(key, id).then((taken) => {
      if (!taken || !frame) return;
      const join = (draft: string) => [taken.text, draft].filter(Boolean).join("\n");
      if (key === shownKey) {
        frame.input.value = join(frame.input.value);
        attachments = [...taken.attachments, ...attachments];
        resizeInput();
        renderAttachments();
        frame.input.focus();
      } else {
        const draft = drafts.get(key) ?? { text: "", attachments: [] };
        drafts.set(key, { text: join(draft.text), attachments: [...taken.attachments, ...draft.attachments] });
      }
    }, report);
  },
  remove(id: string): void {
    void window.cagemate.chats.unqueue(selected, id).catch(report);
  },
};

function renderToolbar(target: Frame): void {
  const kind = currentKind();
  const kinds = sessionKinds().map(kindOf);
  const busy = !!live && live.status !== "ready";
  const view = live && kind && kindKey(kindOf(live)) === kindKey(kind) ? live : null;
  const account = kind && state.status?.accounts.find((item) => item.agent === kind.agent && item.current);
  const config = setupFor(kind, view);
  const options = config ? settings(config.setup, config.configure) : [];
  const context = contextControl(kind, view, busy);
  const queueing = busy && (!!target.input.value.trim() || attachments.length > 0);
  const shortcut = sendKeyLabel(sendKey());
  const reviewing = !!view?.permissions.some((item) => item.plan);
  const mode = config && modeSwitch(config.setup)?.current;
  const lead = reviewing || (plan.open?.proposal && mode === "plan") ? "写下对计划的修改意见" : mode === "plan" ? "说说要规划什么" : mode === "ask" ? "提个问题" : "给 Agent 发消息";
  target.input.placeholder = `${lead}，${shortcut} 发送，${newlineKeyLabel(sendKey())} 换行，可粘贴图片和文件`;
  target.input.closest(".chat-box")?.classList.toggle("planning", mode === "plan");
  keyed(
    target.toolbar,
    [selected, kind && kindKey(kind), kinds.map(kindKey), busy, queueing, reviewing, shortcut, sending, config && [config.setup.modes, config.setup.options, config.setup.resume, config.loading, view?.status === "starting", !!view], context && [context.usage, !!context.compact, context.compacting, context.blocked], account?.id, account?.loggedIn, account?.windows],
    () => {
      const agent = kind
        ? field(
            { label: "工具", hint: busy ? "回复结束后可以换工具" : "换一个工具会让它立即接手，对话记录发送给它的服务商" },
            kindKey(kind),
            kinds.map((item): [string, string] => [kindKey(item), toolName(item.agent, item.cli)]),
            (value) => {
              const next = kinds.find((item) => kindKey(item) === value);
              if (next) pickKind(next);
            },
          )
        : h("button", { type: "button", textContent: "添加账号", onclick: () => show("settings", { settingsTab: "accounts" }) });
      if (kind) agent.disabled = busy || sending;
      const picker = h("input", { type: "file", multiple: true, hidden: true });
      picker.onchange = () => {
        addFiles([...(picker.files ?? [])]);
        picker.value = "";
      };
      const attachButton = lucideButton(Plus, "添加图片或文件", () => picker.click());
      attachButton.classList.add("chat-round", "chat-attach");
      const action = busy
        ? lucideButton(Square, "停止回复", () => void window.cagemate.chats.cancel(selected).catch((err: Error) => toast(err.message)))
        : lucideButton(ArrowUp, `发送（${shortcut}）`, () => void submit());
      action.classList.add("primary", "chat-round", "chat-send");
      if (busy) action.classList.add("stop");
      else action.disabled = sending;
      const enqueue = queueing ? lucideButton(ArrowUp, `${reviewing ? "发送修改意见" : "加入队列"}（${shortcut}）`, () => void submit()) : undefined;
      if (enqueue) {
        enqueue.classList.add("primary", "chat-round", "chat-send");
        enqueue.disabled = sending;
      }
      return [
        picker,
        attachButton,
        // 额度圆环和工具名并排成两个按钮，回复中不能换工具时仍可查看额度。
        kind ? h("span", { class: "chat-agent" }, agent, quotaMeter(account)) : agent,
        modeField(config, modeBlocked(), () => target.input, true),
        ...(config ? modelFields(config.setup, config.configure) : []),
        config?.loading && h("span", { class: "chat-setup-loading", title: "正在读取模型和配置" }, h("span", { class: "spinner" }), "读取模型…"),
        settingsButton(options),
        h("span", { class: "spacer" }),
        ...contextMeter(context),
        action,
        enqueue,
      ];
    },
  );
  syncControls({ host: target.toolbar.closest<HTMLElement>(".chat-composer")!, chat: selected, settings: options, account, context });
}

function permissionCard(permission: ChatPermission): HTMLElement {
  const cwd = current()?.cwd ?? "";
  const answer = (optionId: string) => void window.cagemate.chats.permission(selected, permission.id, optionId).catch((err: Error) => toast(err.message));
  return h(
    "div",
    { class: "chat-permission" },
    h(
      "div",
      { class: "chat-permission-head" },
      lucide(ShieldQuestion),
      h("strong", { textContent: permission.workflow ? `运行工作流 ${permission.workflow.name}` : permission.title }),
      permission.from && h("span", { class: "task-tag", textContent: `来自子代理 ${permission.from}` }),
    ),
    permission.workflow?.description && h("div", { textContent: permission.workflow.description }),
    !!permission.workflow?.phases.length && h("div", { class: "task-facts", textContent: `阶段：${permission.workflow.phases.join(" → ")}` }),
    permission.input && outputBlock("chat-input", permission.input, cwd),
    ...toolParts(permission.content, cwd),
    h(
      "div",
      { class: "chat-permission-actions" },
      ...permission.options.map((option) =>
        h("button", {
          type: "button",
          class: option.kind === "allow_once" ? "primary" : "",
          textContent: option.name,
          onclick: () => answer(option.optionId),
        }),
      ),
    ),
  );
}

function renderBanner(banner: HTMLElement): void {
  const limit = limited.get(selected);
  const accounts = state.status?.accounts ?? [];
  const others = limit ? accounts.filter((item) => item.agent === limit.agent && item.loggedIn && item.id !== limit.accountId && !item.cooling) : [];
  banner.hidden = !limit;
  keyed(banner, [selected, limit, others.map((item) => item.id)], () => {
    if (!limit) return [];
    return [
      h("span", { textContent: `${agentName[limit.agent]} 当前账号的额度已用完。可以换一个账号，或在下方换用其他工具接手。` }),
      h("span", { class: "spacer" }),
      ...others.map((account) =>
        h("button", {
          type: "button",
          textContent: `改用 ${account.name}`,
          onclick: () => void switchAccount(limit.agent, account.id),
        }),
      ),
      lucideButton(X, "关闭", () => {
        limited.delete(selected);
        redraw();
      }),
    ];
  });
}

async function switchAccount(agent: Agent, accountId: string): Promise<void> {
  try {
    await post("/accounts/use", { id: accountId });
    await window.cagemate.terminals.rebindAgent(agent, accountId);
    limited.delete(selected);
    const last = [...items.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([, item]) => item)
      .find(startsTurn);
    // 失败的是自动接手时用新账号重来；是用户的消息时放回输入框，确认后重新发送。
    if (last?.type === "notice" && last.compact) await compactContext(kindOf(last));
    else if (last?.type === "notice") await takeOver(kindOf(last));
    else if (frame && last?.type === "user" && !frame.input.value) {
      frame.input.value = last.text;
      attachments = [
        ...(last.images ?? []).map((image): ChatAttachment => ({ type: "image", ...image })),
        ...(last.files ?? []).map(({ id, name, size, folder }): ChatAttachment => ({ type: "file", id, name, size, folder })),
      ];
      renderAttachments();
      resizeInput();
    }
  } catch (err) {
    toast((err as Error).message);
  }
  await refresh();
}

function redraw(): void {
  const target = frame;
  if (!target) return;
  // 回合开始和结束会改变活动行的时态。
  sync();
  renderToolbar(target);
  renderBanner(target.banner);
  renderQueue(target.queue, selected, queues.get(selected), !!live && live.status !== "ready", queueActions);
  // 计划确认和提问都在消息区里。
  const permissions = (live?.permissions ?? []).filter((item) => !item.plan && !item.form);
  keyed(target.permissions, [selected, permissions.map((item) => item.id)], () => permissions.map(permissionCard));
  placeTaskPanel();
  keyed(target.pending, [live?.status, live?.compacting, live?.permissions.length, !items.size, selected, loading], () => {
    if (live && live.status !== "ready" && !live.permissions.length) {
      const replying = live.status !== "starting" && !live.compacting;
      const text = live.status === "starting" ? `正在启动 ${toolName(live.agent, live.cli)}` : live.compacting ? "正在压缩上下文" : "正在回复";
      return [steady(h("span", { class: replying ? "chat-waiting replying" : "chat-waiting" }, busyIcon(), h("span", { class: "chat-label running", textContent: text })))];
    }
    if (loading) return [h("span", { textContent: "载入中…" })];
    if (!items.size) return [h("span", { textContent: "Agent 在虚拟机里运行，读写文件和执行命令都在隔离环境中。" })];
    return [];
  });
  renderAttachments();
}

/** 画当前对话标签；key 是对话 ID，或表示新对话的 CHAT_DRAFT。 */
export function renderChat(key: string, scope: string): void {
  frame ??= build();
  const chainId = key === CHAT_DRAFT ? "" : key;
  const next = chainId || `${CHAT_DRAFT}:${scope}`;
  if (next !== shownKey) switchTo(chainId, scope, next);
  redraw();
}

function onEvent(event: ChatEvent): void {
  if (event.type === "queue") {
    queues.set(event.chainId, event.queue);
    if (event.chainId === selected) redraw();
    return;
  }
  if (event.type === "items") {
    if (event.chainId !== selected) return;
    if (loading) {
      buffered.push(...event.entries);
      return;
    }
    for (const entry of event.entries) items.set(entry.seq, entry.item);
    sync();
    return;
  }
  if (event.type === "truncate") {
    edits.delete(event.chainId);
    if (event.chainId !== selected) return;
    closeTaskPanel();
    toggles.clear();
    if (loading) {
      bufferedCut = Math.min(bufferedCut, event.from);
      buffered = buffered.filter((entry) => entry.seq < event.from);
      return;
    }
    for (const seq of [...items.keys()]) if (seq >= event.from) items.delete(seq);
    sync();
    return;
  }
  if (event.type === "limited") {
    limited.set(event.chainId, { agent: event.agent, accountId: event.accountId });
    void refresh();
    return;
  }
  const before = activity.get(event.chainId);
  if (event.live) {
    activity.set(event.chainId, { chainId: event.chainId, busy: event.live.status !== "ready", waiting: !!event.live.permissions.length });
  } else activity.delete(event.chainId);
  if (event.chainId === selected) live = event.live;
  const after = activity.get(event.chainId);
  // 侧栏只在状态变化时重画。
  if (before?.waiting !== after?.waiting || before?.busy !== after?.busy) {
    changed();
    // 回合结束后标题和时间可能变了。
    if (!after?.busy) void refresh();
  } else if (event.chainId === selected) redraw();
}

window.cagemate.chats.subscribe(onEvent);
void window.cagemate.chats.activity().then((list) => {
  for (const item of list) activity.set(item.chainId, item);
  changed();
});
