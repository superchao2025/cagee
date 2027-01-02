// 输入框上方排队等待发送的消息。
import { ArrowUp, ListOrdered, Pencil, Trash2 } from "lucide";
import type { ChatQueue } from "../main/chats";
import { h, keyed } from "./dom";
import { lucide, lucideButton } from "./lucideIcon";

export interface QueueActions {
  /** id 为空时从队首继续。 */
  send(id: string): void;
  edit(id: string): void;
  remove(id: string): void;
}

export function renderQueue(node: HTMLElement, chat: string, queue: ChatQueue | undefined, busy: boolean, actions: QueueActions): void {
  const items = queue?.items ?? [];
  node.hidden = !items.length;
  keyed(node, [chat, queue, busy], () => {
    if (!queue || !items.length) return [];
    const title = queue.paused ? `${items.length} 条消息已暂停` : `${items.length} 条消息排队中，${busy ? "当前回复结束后" : "稍后"}依次发送`;
    return [
      h(
        "div",
        { class: "chat-queue-head" },
        lucide(ListOrdered),
        h("span", { class: "chat-queue-text", textContent: queue.error ? `${title}：${queue.error}` : title, title: queue.error ?? "" }),
        queue.paused && h("button", { type: "button", textContent: "继续发送", onclick: () => actions.send("") }),
      ),
      h(
        "div",
        { class: "chat-queue-list" },
        ...items.map((item) =>
          h(
            "div",
            { class: "chat-queue-row" },
            h("span", { class: "chat-queue-text", textContent: item.text || "附件", title: item.text }),
            item.attachments > 0 && h("span", { class: "meta", textContent: `${item.attachments} 个附件` }),
            lucideButton(ArrowUp, busy ? "停止当前回复，立即发送" : "立即发送", () => actions.send(item.id)),
            lucideButton(Pencil, "放回输入框修改", () => actions.edit(item.id)),
            lucideButton(Trash2, "删除", () => actions.remove(item.id)),
          ),
        ),
      ),
    ];
  });
}
