// 设置页“通用”：外观、输入习惯和日志。外观和日志不依赖守护进程。
import { Check, Keyboard, Monitor, Moon, ScrollText, Sun, type IconNode } from "lucide";
import type { Status } from "../core/daemon";
import { newlineKeyLabel, sendKeyLabel, type SendKey } from "../core/sendKey";
import type { ThemeSource } from "../main/theme";
import { h, keyed, toast } from "./dom";
import { lucide } from "./lucideIcon";
import { apply, button, card, frame, glyph, page, row, section, segmented, slot } from "./settingsUi";
import { putConfig } from "./store";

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

function themeCard(): HTMLElement {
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
  return section("外观", { note: "界面、终端、文件和对话一起切换，虚拟机浏览器里的网页不受影响" }, h("div", { class: "set-themes", role: "radiogroup" }, ...buttons));
}

function sendKeyCard(status: Status): HTMLElement {
  const current = status.config.sendKey ?? "enter";
  const choice = segmented<SendKey>(
    current,
    [
      { value: "enter", label: "Enter" },
      { value: "modifier", label: "功能键+Enter" },
    ],
    (value) => apply(() => putConfig({ sendKey: value })),
  );
  return section(
    "输入",
    {},
    card(
      row({
        icon: glyph(Keyboard),
        title: "对话发送快捷键",
        desc: `${sendKeyLabel(current)} 发送，${newlineKeyLabel(current)} 换行`,
        controls: [choice.node],
        wide: true,
      }),
    ),
  );
}

function logsCard(): HTMLElement {
  return section(
    "诊断",
    {},
    card(
      row({
        icon: glyph(ScrollText),
        title: "运行日志",
        desc: "排查问题时可以查看守护进程和应用的日志",
        controls: [button("打开日志目录", () => void window.cagemate.showLogs(), { small: true })],
      }),
    ),
  );
}

export function renderGeneralTab(body: HTMLElement, status: Status | undefined): void {
  const at = frame(body, "general", () => page("通用", "界面外观、输入习惯和运行日志", [], slot("theme", themeCard()), slot("input"), slot("logs", logsCard())));
  keyed(at("input"), status ? (status.config.sendKey ?? "enter") : null, () => (status ? [sendKeyCard(status)] : []));
}
