// 设置页“外观”：浅色、深色或跟随系统。
import { Check, Monitor, Moon, Sun, type IconNode } from "lucide";
import type { ThemeSource } from "../main/theme";
import { h, toast } from "./dom";
import { lucide } from "./lucideIcon";
import { page, section } from "./settingsUi";

const CHOICES: [ThemeSource, string, IconNode][] = [
  ["system", "跟随系统", Monitor],
  ["light", "浅色", Sun],
  ["dark", "深色", Moon],
];

/** 缩小的窗口示意：侧栏、几行文字和输入框。 */
const preview = (theme: "light" | "dark"): HTMLElement =>
  h(
    "span",
    { class: `set-preview ${theme}` },
    h("span", { class: "set-preview-side" }, h("i"), h("i"), h("i")),
    h("span", { class: "set-preview-main" }, h("i"), h("i"), h("b"), h("em")),
  );

export function appearanceTab(): HTMLElement {
  let current: ThemeSource | undefined;
  const buttons = CHOICES.map(([value, label, glyph]) => {
    const node = h(
      "button",
      { type: "button", class: "set-theme", role: "radio" },
      h("span", { class: `set-theme-shot ${value}` }, ...(value === "system" ? [preview("light"), preview("dark")] : [preview(value)])),
      h("span", { class: "set-theme-label" }, lucide(glyph), h("span", { textContent: label }), h("span", { class: "set-tick" }, lucide(Check))),
    );
    node.onclick = () => {
      const before = current;
      paint(value);
      void window.cagemate.theme.set(value).catch((err: Error) => {
        if (before) paint(before);
        toast(err.message);
      });
    };
    return node;
  });
  const paint = (value: ThemeSource) => {
    current = value;
    buttons.forEach((node, index) => {
      const on = CHOICES[index]![0] === value;
      node.classList.toggle("active", on);
      node.setAttribute("aria-checked", String(on));
    });
  };
  void window.cagemate.theme.get().then(paint);
  return page(
    "外观",
    "选择界面的配色",
    [],
    section("主题", { note: "界面、终端、文件和对话一起切换，虚拟机浏览器里的网页不受影响" }, h("div", { class: "set-themes", role: "radiogroup" }, ...buttons)),
  );
}
