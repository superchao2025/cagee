// 修改已发出的消息：气泡换成一个就地编辑的输入框。状态和发送由对话页管。
import { ArrowUp, Pencil, Plus } from "lucide";
import type { ChatItem } from "../core/chats";
import { sendKeyLabel, sendsOnEnter, type SendKey } from "../core/sendKey";
import type { ChatAttachment } from "../main/chatFiles";
import { h, keyed } from "./dom";
import { lucideButton } from "./lucideIcon";

export interface ChatEdit {
  chainId: string;
  seq: number;
  original: Extract<ChatItem, { type: "user" }>;
  text: string;
  attachments: ChatAttachment[];
  /** 还在处理的附件。 */
  preparing: string[];
  sending: boolean;
  view?: EditorView;
}

export interface EditorView {
  root: HTMLElement;
  input: HTMLTextAreaElement;
  images: HTMLElement;
  toolbar: HTMLElement;
  picker: HTMLInputElement;
  resize(): void;
}

export interface EditorActions {
  sendKey(): SendKey;
  changed(): void;
  submit(): void;
  cancel(): void;
  addFiles(files: File[]): void;
  pasteFiles(files: File[]): void;
}

export const editAttachments = (item: ChatEdit["original"]): ChatAttachment[] => [
  ...(item.images ?? []).map((image): ChatAttachment => ({ type: "image", ...image })),
  ...(item.files ?? []).map(({ id, name, size, folder }): ChatAttachment => ({ type: "file", id, name, size, folder })),
];

/** 点气泡或旁边的按钮进入修改；拖选文字时不触发。 */
export function editable(node: HTMLElement, open: () => void): void {
  const user = node.querySelector<HTMLElement>(".chat-user");
  if (!user) return;
  user.classList.add("editable");
  const button = lucideButton(Pencil, "修改这条消息", open);
  button.classList.add("chat-edit-open");
  const bubble = user.querySelector<HTMLElement>(".chat-bubble");
  const row = h("div", { class: "chat-user-row" }, button);
  if (bubble) {
    bubble.replaceWith(row);
    row.append(bubble);
    bubble.onclick = () => {
      if (window.getSelection()?.isCollapsed !== false) open();
    };
  } else user.append(row);
}

export function editorView(edit: ChatEdit, actions: EditorActions): EditorView {
  const images = h("div", { class: "chat-attachments" });
  const input = h("textarea", { rows: 1, value: edit.text, placeholder: "修改这条消息" });
  input.setAttribute("aria-label", "修改消息");
  const toolbar = h("div", { class: "chat-toolbar" });
  const picker = h("input", { type: "file", multiple: true, hidden: true });
  picker.onchange = () => {
    actions.addFiles([...(picker.files ?? [])]);
    picker.value = "";
  };
  const resize = () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 320)}px`;
  };
  input.oninput = () => {
    edit.text = input.value;
    resize();
    actions.changed();
  };
  input.onkeydown = (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      actions.cancel();
    } else if (event.key === "Enter" && sendsOnEnter(actions.sendKey(), event)) {
      event.preventDefault();
      if (!event.repeat) actions.submit();
    }
  };
  input.onpaste = (event) => {
    if (!event.clipboardData?.types.includes("Files")) return;
    event.preventDefault();
    actions.pasteFiles([...event.clipboardData.files]);
  };
  const box = h("div", { class: "chat-box" }, images, input, picker, toolbar);
  const root = h("div", { class: "chat-editor" }, box, h("div", { class: "chat-edit-hint", textContent: "重新发送后，这条消息之后的对话会被移除，已经改动的文件保持不变。" }));
  root.ondrop = (event) => {
    const files = [...(event.dataTransfer?.files ?? [])];
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    actions.addFiles(files);
  };
  return { root, input, images, toolbar, picker, resize };
}

export interface EditorControls {
  /** 模型选择等控件，key 变了才重画。 */
  key: unknown;
  fields(): (HTMLElement | false | undefined)[];
  sendKey: SendKey;
  /** 现在不能发送的原因。 */
  blocked?: string;
}

export function paintEditor(edit: ChatEdit, controls: EditorControls, actions: Pick<EditorActions, "submit" | "cancel">, card: (item: ChatAttachment) => HTMLElement): void {
  const view = edit.view;
  if (!view) return;
  view.input.readOnly = edit.sending;
  keyed(view.images, [edit.attachments.map((item) => (item.type === "file" ? item.id : item.data.length)), edit.preparing, edit.sending], () => [
    ...edit.attachments.map((item) => {
      const node = card(item);
      const remove = node.querySelector("button.icon-button") as HTMLButtonElement | null;
      if (remove) remove.disabled = edit.sending;
      return node;
    }),
    ...edit.preparing.map((name) => h("div", { class: "chat-attachment file" }, h("span", { class: "spinner" }), h("span", { class: "chat-file-name", textContent: name }))),
  ]);
  const empty = !edit.text.trim() && !edit.attachments.length;
  const shortcut = sendKeyLabel(controls.sendKey);
  keyed(view.toolbar, [controls.key, edit.sending, empty, shortcut, controls.blocked], () => {
    const attach = lucideButton(Plus, "添加图片或文件", () => view.picker.click());
    attach.classList.add("chat-round", "chat-attach");
    attach.disabled = edit.sending;
    const cancel = h("button", { type: "button", class: "chat-edit-cancel", textContent: "取消", title: "取消修改（Esc）", disabled: edit.sending, onclick: () => actions.cancel() });
    const send = lucideButton(ArrowUp, controls.blocked ?? `重新发送（${shortcut}）`, () => actions.submit());
    send.classList.add("primary", "chat-round", "chat-send");
    send.disabled = edit.sending || empty || !!controls.blocked;
    return [
      attach,
      ...controls.fields(),
      h("span", { class: "spacer" }),
      edit.sending && h("span", { class: "chat-setup-loading" }, h("span", { class: "spinner" }), "正在回退对话…"),
      cancel,
      send,
    ];
  });
}
