// 设置页“外观”：浅色、深色或跟随系统。
import { Monitor, Moon, Sun, type IconNode } from "lucide";
import type { ThemeSource } from "../main/theme";
import { h, heading, toast } from "./dom";
import { lucide } from "./lucideIcon";

const CHOICES: [ThemeSource, string, IconNode][] = [
  ["system", "跟随系统", Monitor],
  ["light", "浅色", Sun],
  ["dark", "深色", Moon],
];

export function appearanceTab(): HTMLElement {
  const box = h("div", { class: "theme-choices" });
  const paint = (current: ThemeSource) =>
    box.replaceChildren(
      ...CHOICES.map(([value, label, glyph]) =>
        h(
          "button",
          {
            type: "button",
            class: value === current ? "theme-choice active" : "theme-choice",
            onclick: () => {
              paint(value);
              void window.cage.theme.set(value).catch((err: Error) => toast(err.message));
            },
          },
          lucide(glyph),
          h("span", { textContent: label }),
        ),
      ),
    );
  void window.cage.theme.get().then(paint);
  return h(
    "div",
    { class: "settings-form settings-section" },
    heading("主题", "界面、终端、文件和对话使用同一套配色。虚拟机浏览器里的网页不受影响。"),
    box,
  );
}
