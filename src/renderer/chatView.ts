// 对话标签：消息流、权限批准和输入框。agent 由主进程经 ACP 驱动。
import { FileText, Folder, Paperclip, Send, ShieldQuestion, Square, X } from "lucide";
import type { ChatEntry, ChatItem } from "../core/chats";
import type { Agent } from "../core/gateway/agents";
import type { SessionCli, SessionRecord } from "../core/sessions";
import type { ChatAttachment } from "../main/chatFiles";
import type { ChatActivity, ChatEvent, ChatLive, ChatOption, ChatPermission } from "../main/chats";
import { imageSource, renderItem, toolParts } from "./chatItems";
import { choiceName, modeLabel, optionLabel, type OptionLabel } from "./chatLabels";
import { $, askText, dropdown, h, keyed, toast } from "./dom";
import { lucide, lucideButton } from "./lucideIcon";
import { agentName, changed, post, refresh, sessionKinds, show, state, toolName } from "./store";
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

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const IMAGE_BYTES = 5_000_000;
const IMAGE_COUNT = 8;
const FILE_COUNT = 20;
const FILE_BYTES = 100_000_000;

const kindKey = (kind: Kind) => `${kind.agent}:${kind.cli ?? ""}`;
const kindOf = (value: { agent: Agent; cli?: SessionCli }): Kind => ({ agent: value.agent, cli: value.agent === "cursor" ? (value.cli ?? "cursor") : undefined });

/** 当前打开的对话；空字符串是还没发出第一条消息的新对话。 */
let selected = "";
/** 输入框当前对应的对话或新对话草稿。 */
let shownKey = "";
let draftCwd = "";
let items = new Map<number, ChatItem>();
let live: ChatLive | null = null;
let loading = "";
let buffered: ChatEntry[] = [];
let attachments: ChatAttachment[] = [];
/** 正在读取或复制、还没就绪的附件。 */
const preparing: { key: string; name: string }[] = [];
let sending = false;
const chosen = new Map<string, Kind>();
const drafts = new Map<string, { text: string; attachments: ChatAttachment[] }>();
const activity = new Map<string, ChatActivity>();
const limited = new Map<string, { agent: Agent; accountId: string }>();
const nodes = new Map<number, HTMLElement>();

interface Frame {
  scroll: HTMLElement;
  messages: HTMLElement;
  pending: HTMLElement;
  banner: HTMLElement;
  permissions: HTMLElement;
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
  const preferred = localStorage.getItem("chatAgent");
  return kinds.find((item) => kindKey(item) === preferred) ?? kinds[0];
}

// ---- 消息 ----

function nearBottom(node: HTMLElement): boolean {
  return node.scrollHeight - node.scrollTop - node.clientHeight < 80;
}

function buildNode(seq: number): HTMLElement {
  return renderItem(items.get(seq)!, current()?.cwd ?? draftCwd, items.get(seq - 1));
}

function paint(seqs: number[]): void {
  if (!frame) return;
  const stick = nearBottom(frame.scroll);
  for (const seq of seqs) {
    const node = buildNode(seq);
    const old = nodes.get(seq);
    if (old) {
      // 用户展开或收起过的卡片保持原样。
      const before = old.querySelector("details");
      const after = node.querySelector("details");
      if (before && after && before.open !== after.open && before.dataset.touched) {
        after.open = before.open;
        after.dataset.touched = "1";
      }
      old.replaceWith(node);
    } else frame.messages.append(node);
    nodes.set(seq, node);
  }
  if (stick) frame.scroll.scrollTop = frame.scroll.scrollHeight;
}

function paintAll(): void {
  if (!frame) return;
  nodes.clear();
  frame.messages.replaceChildren();
  paint([...items.keys()].sort((a, b) => a - b));
  frame.scroll.scrollTop = frame.scroll.scrollHeight;
}

// ---- 操作 ----

function saveDraft(): void {
  if (frame && shownKey) drafts.set(shownKey, { text: frame.input.value, attachments });
}

async function load(chainId: string): Promise<void> {
  try {
    const snapshot = await window.cage.chats.open(chainId);
    if (selected !== chainId) return;
    items = new Map([...snapshot.entries, ...buffered].map((entry) => [entry.seq, entry.item]));
    live = snapshot.live;
  } catch (err) {
    toast((err as Error).message);
  }
  loading = "";
  buffered = [];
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
  buffered = [];
  loading = chainId;
  attachments = drafts.get(key)?.attachments ?? [];
  if (frame) {
    frame.input.value = drafts.get(key)?.text ?? "";
    resizeInput();
    hideSlash();
  }
  paintAll();
  requestAnimationFrame(() => frame?.input.focus());
  if (chainId) void load(chainId);
}

/** 在工作区里打开对话标签；不传对话时是新对话。 */
export function openChat(scope: string, chainId = CHAT_DRAFT): void {
  revealTab(scope, tabId("chat", chainId));
  show("workspace");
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
    const sent = await window.cage.chats.send({ chainId: chainId || undefined, agent: kind.agent, cli: kind.cli, cwd, text, images, files });
    localStorage.setItem("chatAgent", kindKey(kind));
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
    await window.cage.chats.send({ chainId: conversation.chainId, agent: kind.agent, cli: kind.cli, cwd: conversation.cwd, text: "", takeover: true });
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
    await window.cage.chats.release(conversation.chainId);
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

const base64 = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(new Error(`无法读取 ${file.name}`));
    reader.readAsDataURL(file);
  });

/** 有本机路径的交给主进程；剪贴板里没有路径的小图直接内联，其余落盘。 */
async function attachFile(file: File): Promise<ChatAttachment> {
  const attached = await window.cage.chats.attach(file);
  if (attached) return attached;
  if (IMAGE_TYPES.includes(file.type) && file.size > 0 && file.size <= IMAGE_BYTES) {
    return { type: "image", mimeType: file.type, data: await base64(file) };
  }
  if (file.size > FILE_BYTES) throw new Error(`${file.name} 超过 100MB，无法复制到虚拟机`);
  return window.cage.chats.attachData(file.name, await file.arrayBuffer());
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

function pasteFiles(files: File[]): void {
  void prepare("剪贴板内容", async () => {
    // 从访达复制的文件要读系统剪贴板，粘贴事件里可能只有它的图标。
    const copied = await window.cage.chats.attachClipboard();
    return copied.length ? copied : Promise.all(files.map(attachFile));
  });
}

function attachmentCard(attachment: ChatAttachment): HTMLElement {
  const remove = lucideButton(X, "移除", () => {
    attachments = attachments.filter((item) => item !== attachment);
    renderAttachments();
  });
  if (attachment.type === "image") {
    return h("div", { class: "chat-attachment" }, h("img", { src: imageSource(attachment), alt: "待发送的图片" }), remove);
  }
  return h(
    "div",
    { class: "chat-attachment file", title: attachment.name },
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
    ...attachments.map(attachmentCard),
    ...loadingNames.map((name) =>
      h("div", { class: "chat-attachment file" }, h("span", { class: "spinner" }), h("span", { class: "chat-file-name", textContent: name })),
    ),
  ]);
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

function onKey(event: KeyboardEvent): void {
  if (!frame || event.isComposing) return;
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
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    void submit();
  }
}

// ---- 页面结构 ----

function build(): Frame {
  const messages = h("div", { class: "chat-messages" });
  const pending = h("div", { class: "chat-pending" });
  const scroll = h("div", { class: "chat-scroll" }, messages, pending);
  const banner = h("div", { class: "chat-banner", hidden: true });
  const permissions = h("div", { class: "chat-permissions" });
  const slash = h("div", { class: "chat-slash", hidden: true });
  const images = h("div", { class: "chat-attachments" });
  const input = h("textarea", { rows: 2, placeholder: "给 Agent 发消息，Enter 发送，Shift+Enter 换行，可粘贴图片和文件" });
  const toolbar = h("div", { class: "chat-toolbar" });
  const root = $("chat-root");
  const composer = h("div", { class: "chat-composer" }, slash, h("div", { class: "chat-box" }, images, input, toolbar));
  input.oninput = () => {
    resizeInput();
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
  messages.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const file = target.closest<HTMLElement>("[data-file]");
    if (file) void window.cage.chats.revealFile(selected, file.dataset.file!).catch((err: Error) => toast(err.message));
    // 记住用户手动开合过的卡片。
    const summary = target.closest("summary");
    if (summary) (summary.parentElement as HTMLElement).dataset.touched = "1";
  });
  root.replaceChildren(scroll, banner, permissions, composer);
  return { scroll, messages, pending, banner, permissions, slash, images, input, toolbar };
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
  node.prepend(h("span", { class: "chat-field-label", textContent: label.label }));
  node.title = label.hint;
  return node;
}

function settings(view: ChatLive): HTMLElement[] {
  const byMode = view.options.some((option: ChatOption) => option.category === "mode");
  const report = (err: Error) => toast(err.message);
  return [
    ...(view.modes && !byMode
      ? [
          field(
            modeLabel,
            view.modes.current,
            view.modes.available.map((item): [string, string] => [item.value, choiceName(item.name)]),
            (value) => void window.cage.chats.setMode(view.chainId, value).catch(report),
          ),
        ]
      : []),
    ...view.options.map((option) =>
      field(
        optionLabel(option),
        option.value,
        option.choices.map((item): [string, string] => [item.value, choiceName(item.name, option.category)]),
        (value) => void window.cage.chats.setOption(view.chainId, option.id, value).catch(report),
      ),
    ),
  ];
}

function renderToolbar(target: Frame): void {
  const kind = currentKind();
  const kinds = sessionKinds().map(kindOf);
  const busy = !!live && live.status !== "ready";
  const view = live && kind && kindKey(kindOf(live)) === kindKey(kind) ? live : null;
  keyed(
    target.toolbar,
    [selected, kind && kindKey(kind), kinds.map(kindKey), busy, sending, view?.modes, view?.options, view?.usage],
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
        : h("button", { type: "button", textContent: "添加账号", onclick: () => show("settings", { settingsTab: "claude" }) });
      if (kind) agent.disabled = busy || sending;
      const picker = h("input", { type: "file", multiple: true, hidden: true });
      picker.onchange = () => {
        addFiles([...(picker.files ?? [])]);
        picker.value = "";
      };
      const usage = view?.usage?.size ? Math.min(100, Math.round((view.usage.used / view.usage.size) * 100)) : undefined;
      const attachButton = lucideButton(Paperclip, "添加图片或文件", () => picker.click());
      attachButton.classList.add("chat-attach");
      attachButton.append(h("span", { textContent: "附件" }));
      return [
        agent,
        ...(view ? settings(view) : []),
        h("span", { class: "spacer" }),
        usage !== undefined &&
          h("span", { class: "meta", textContent: `上下文 ${usage}%`, title: `这段对话占用了模型上下文的 ${usage}%（${view!.usage!.used} / ${view!.usage!.size}）` }),
        picker,
        attachButton,
        busy
          ? h(
              "button",
              { type: "button", class: "chat-send stop", title: "停止回复", onclick: () => void window.cage.chats.cancel(selected).catch((err: Error) => toast(err.message)) },
              lucide(Square),
              h("span", { textContent: "停止" }),
            )
          : h(
              "button",
              { type: "button", class: "primary chat-send", title: "发送（Enter）", disabled: sending, onclick: () => void submit() },
              lucide(Send),
              h("span", { textContent: "发送" }),
            ),
      ];
    },
  );
}

function permissionCard(permission: ChatPermission): HTMLElement {
  const cwd = current()?.cwd ?? "";
  const answer = (optionId: string) => void window.cage.chats.permission(selected, permission.id, optionId).catch((err: Error) => toast(err.message));
  return h(
    "div",
    { class: "chat-permission" },
    h("div", { class: "chat-permission-head" }, lucide(ShieldQuestion), h("strong", { textContent: permission.title })),
    permission.input && h("pre", { class: "chat-input", textContent: permission.input }),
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
    await window.cage.terminals.rebindAgent(agent, accountId);
    limited.delete(selected);
    const last = [...items.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([, item]) => item)
      .find((item) => item.type === "user" || (item.type === "notice" && item.takeover));
    // 失败的是自动接手时用新账号重来；是用户的消息时放回输入框，确认后重新发送。
    if (last?.type === "notice") await takeOver(kindOf(last));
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
  renderToolbar(target);
  renderBanner(target.banner);
  keyed(target.permissions, [selected, live?.permissions.map((item) => item.id)], () => (live?.permissions ?? []).map(permissionCard));
  keyed(target.pending, [live?.status, live?.permissions.length, !items.size, selected, loading], () => {
    if (live && live.status !== "ready" && !live.permissions.length) {
      return [h("span", { class: "spinner" }), h("span", { textContent: live.status === "starting" ? `正在启动 ${toolName(live.agent, live.cli)}…` : "正在回复…" })];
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
  if (event.type === "items") {
    if (event.chainId !== selected) return;
    if (loading) {
      buffered.push(...event.entries);
      return;
    }
    for (const entry of event.entries) items.set(entry.seq, entry.item);
    paint(event.entries.map((entry) => entry.seq));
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

window.cage.chats.subscribe(onEvent);
void window.cage.chats.activity().then((list) => {
  for (const item of list) activity.set(item.chainId, item);
  changed();
});
