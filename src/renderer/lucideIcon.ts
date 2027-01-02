// 图标库 lucide 的图标，样式与 dom.ts 的 icon() 一致。
import { createElement, type IconNode } from "lucide";
import { h } from "./dom";

// 带轮子的环卫桶（侧视），用于回收站入口；图标库里没有，按 lucide 的画法补一个。
export const WheelieBin: IconNode = [
  ["path", { d: "M4 4h13a1 1 0 0 1 1 1v2H3V5a1 1 0 0 1 1-1Z" }],
  ["path", { d: "M18 5h1.5A1.5 1.5 0 0 1 21 6.5V9" }],
  ["path", { d: "m4.5 7 1.7 12.2a2 2 0 0 0 2 1.8H13" }],
  ["path", { d: "M16.5 7 16 14.5" }],
  ["circle", { cx: "16.5", cy: "18", r: "3" }],
];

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
