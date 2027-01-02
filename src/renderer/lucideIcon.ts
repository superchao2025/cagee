// 图标库 lucide 的图标，样式与 dom.ts 的 icon() 一致。
import { createElement, type IconNode } from "lucide";
import { h } from "./dom";

export function lucide(node: IconNode): HTMLElement {
  const wrap = h("span", { class: "icon" });
  wrap.append(createElement(node, { "stroke-width": 1.7 }));
  return wrap;
}

export function lucideButton(node: IconNode, title: string, onclick: (event: MouseEvent) => void): HTMLButtonElement {
  const button = h(
    "button",
    {
      type: "button",
      class: "icon-button",
      title,
      onclick: (event) => {
        event.stopPropagation();
        onclick(event);
      },
    },
    lucide(node),
  );
  button.setAttribute("aria-label", title);
  return button;
}
