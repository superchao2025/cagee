// 对话里图片的放大查看，以及按文件发送的图片的预览。
import type { ChatImage } from "../core/chats";
import { imageSource } from "./chatItems";
import { h } from "./dom";

const IMAGE_NAME = /\.(png|jpe?g|gif|webp|heic|heif|avif|bmp|tiff?)$/i;
const CACHE_LIMIT = 30;
const previews = new Map<string, Promise<ChatImage | null>>();

export function zoomImage(src: string): void {
  const close = () => {
    mask.remove();
    removeEventListener("keydown", onKey, true);
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  const mask = h("div", { class: "chat-zoom", title: "点击关闭", onclick: close }, h("img", { src, alt: "图片" }));
  addEventListener("keydown", onKey, true);
  document.body.append(mask);
}

export function zoomable(src: string, alt: string): HTMLImageElement {
  return h("img", { src, alt, title: "点击放大", onclick: () => zoomImage(src) });
}

/** 把消息里按文件发送的图片链接换成预览；读不到时保留链接。 */
export function previewFiles(node: Element, chainId: string, scroll: HTMLElement): void {
  for (const link of node.querySelectorAll<HTMLElement>(".chat-file[data-file]")) {
    const name = link.textContent ?? "";
    if (!IMAGE_NAME.test(name)) continue;
    const id = link.dataset.file!;
    let preview = previews.get(id);
    if (!preview) {
      preview = window.cagemate.chats.filePreview(chainId, id).catch(() => null);
      previews.set(id, preview);
      if (previews.size > CACHE_LIMIT) previews.delete(previews.keys().next().value!);
    }
    void preview.then((image) => {
      if (!image) return;
      const picture = zoomable(imageSource(image), name);
      // 原本停在底部时，图片撑开后仍停在底部。
      const stick = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 80;
      if (stick) picture.onload = () => (scroll.scrollTop = scroll.scrollHeight);
      link.replaceWith(picture);
    });
  }
}
