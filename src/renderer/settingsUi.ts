// 设置页共用的版式和控件：页头、分组卡片、设置行、开关、分段选择、保存条。
import { Check, ChevronDown, ChevronRight, CodeXml, Ellipsis, Info, MousePointer2, RotateCw, Search, Sparkles, TriangleAlert, type IconNode } from "lucide";
import type { Agent } from "../core/gateway/agents";
import { dropdown, h, infoButton, keyed, menu, toast, type MenuItem } from "./dom";
import { lucide, lucideButton } from "./lucideIcon";
import { loadModels, modelChoices, modelsError, modelsLoading } from "./models";
import { agentName, changed, refresh } from "./store";

export type Child = Node | string | false | null | undefined;

export const errorText = (err: unknown): string => ((err as Error)?.message ?? String(err)).replace(/^Error invoking remote method '[^']+': Error: /, "");

export const toolIcon: Record<Agent, IconNode> = { claude: Sparkles, cursor: MousePointer2, codex: CodeXml };

export const toolGlyph = (agent: Agent): HTMLElement => h("span", { class: `set-glyph ${agent}` }, lucide(toolIcon[agent]));
export const glyph = (icon: IconNode, tone = ""): HTMLElement => h("span", { class: `set-glyph ${tone}` }, lucide(icon));

export const chip = (textContent: string, tone = ""): HTMLElement => h("span", { class: `chip ${tone}`, textContent });

export function button(text: string, onclick: () => void, options: { primary?: boolean; small?: boolean; icon?: IconNode; disabled?: boolean; title?: string } = {}): HTMLButtonElement {
  return h(
    "button",
    {
      type: "button",
      class: ["set-button", options.primary && "primary", options.small && "small"].filter(Boolean).join(" "),
      disabled: !!options.disabled,
      title: options.title ?? "",
      onclick: (event) => {
        event.stopPropagation();
        onclick();
      },
    },
    options.icon && lucide(options.icon),
    h("span", { textContent: text }),
  );
}

export function moreButton(items: () => MenuItem[], title = "更多操作"): HTMLButtonElement {
  const node = lucideButton(Ellipsis, title, () => menu(node, items()));
  return node;
}

export const danger = (label: string, action: () => void): MenuItem => ({ label, action, className: "acct-danger" });

/** 右键弹出与“更多”相同的菜单。 */
export function withContextMenu<T extends HTMLElement>(node: T, items: () => MenuItem[]): T {
  node.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    menu(node, items(), false, false, { x: event.clientX, y: event.clientY });
  });
  return node;
}

export function page(title: string, subtitle: string, actions: Child[], ...body: Child[]): HTMLElement {
  return h(
    "div",
    { class: "set-page" },
    h(
      "header",
      { class: "set-head" },
      h("div", { class: "set-head-text" }, h("h2", { textContent: title }), h("p", { textContent: subtitle })),
      h("div", { class: "set-head-actions" }, ...actions),
    ),
    ...body,
  );
}

/** 页面骨架只建一次，各分区按自己的数据刷新，轮询不会打断别处的输入。 */
export function frame(body: HTMLElement, key: string, build: () => HTMLElement): (name: string) => HTMLElement {
  keyed(body, key, () => [build()]);
  return (name) => body.querySelector<HTMLElement>(`[data-slot="${name}"]`)!;
}

export function slot(name: string, ...body: Node[]): HTMLElement {
  const node = h("div", { class: "set-slot" }, ...body);
  node.dataset.slot = name;
  return node;
}

/** 给分区标上名字，供搜索和跳转定位。 */
export function anchor<T extends HTMLElement>(name: string, node: T): T {
  node.dataset.slot = name;
  return node;
}

export function section(title: string, options: { info?: string; note?: string; actions?: Child[] }, ...body: Child[]): HTMLElement {
  return h(
    "section",
    { class: "set-section" },
    h(
      "div",
      { class: "set-section-head" },
      h("h3", { textContent: title }),
      options.info && infoButton(title, options.info),
      options.note && h("span", { class: "set-note", textContent: options.note }),
      h("span", { class: "spacer" }),
      ...(options.actions ?? []),
    ),
    ...body,
  );
}

export const card = (...body: Child[]): HTMLElement => h("div", { class: "set-card" }, ...body);

export interface RowOptions {
  icon?: Node;
  title: string | Node;
  badges?: Child[];
  info?: string;
  desc?: string | Node;
  /** 说明只占一行，超出省略。 */
  clip?: boolean;
  controls?: Child[];
  /** 控件较宽，窄屏时换到下一行。 */
  wide?: boolean;
  /** 从属于上一行。 */
  sub?: boolean;
  class?: string;
}

export function row(options: RowOptions): HTMLElement {
  const title = typeof options.title === "string" ? h("span", { class: "set-title-text", textContent: options.title, title: options.title }) : options.title;
  const desc =
    typeof options.desc === "string"
      ? options.desc && h("div", { class: options.clip ? "set-desc clip" : "set-desc", textContent: options.desc, title: options.clip ? options.desc : "" })
      : options.desc;
  return h(
    "div",
    { class: ["set-row", options.wide && "wide", options.sub && "sub", options.class].filter(Boolean).join(" ") },
    options.icon,
    h(
      "div",
      { class: "set-text" },
      h("div", { class: "set-title" }, title, options.info && typeof options.title === "string" && infoButton(options.title, options.info), ...(options.badges ?? [])),
      desc,
    ),
    options.controls?.some(Boolean) && h("div", { class: "set-controls" }, ...options.controls),
  );
}

export function notice(tone: "warn" | "error" | "info", title: string, lines: string[] = [], ...actions: Child[]): HTMLElement {
  return h(
    "div",
    { class: `set-notice ${tone}` },
    lucide(tone === "info" ? Info : TriangleAlert),
    h(
      "div",
      { class: "set-notice-text" },
      title && h("strong", { textContent: title }),
      ...lines.filter(Boolean).map((textContent) => h("div", { textContent })),
    ),
    actions.some(Boolean) && h("div", { class: "set-controls" }, ...actions),
  );
}

export function empty(icon: IconNode, title: string, text: string, action?: Child): HTMLElement {
  return h("div", { class: "set-empty" }, glyph(icon), h("strong", { textContent: title }), text && h("p", { textContent: text }), action);
}

export const emptyLine = (textContent: string): HTMLElement => h("div", { class: "set-empty-line", textContent });

/** 立即生效的修改：失败时提示，结束后刷新。 */
export async function apply(action: () => unknown): Promise<boolean> {
  let ok = true;
  try {
    await action();
  } catch (err) {
    ok = false;
    toast(errorText(err));
  }
  await refresh();
  return ok;
}

/**
 * 开关。onchange 返回 false 或抛错时拨回原位。
 * 先在界面上拨过去，保存期间不能重复点。
 */
export function toggle(label: string, checked: boolean, onchange: (next: boolean) => unknown, disabled = false): HTMLButtonElement {
  const node = h("button", { type: "button", class: "set-switch", role: "switch", disabled }, h("i"));
  node.setAttribute("aria-label", label);
  const paint = (on: boolean) => node.setAttribute("aria-checked", String(on));
  paint(checked);
  node.onclick = async (event) => {
    event.stopPropagation();
    const before = node.getAttribute("aria-checked") === "true";
    paint(!before);
    node.disabled = true;
    let ok = false;
    try {
      ok = (await onchange(!before)) !== false;
    } catch (err) {
      toast(errorText(err));
    }
    if (!ok) paint(before);
    node.disabled = false;
  };
  return node;
}

export interface Choice<T extends string> {
  value: T;
  label: string;
  icon?: Node;
  title?: string;
  disabled?: boolean;
}

export interface Picker<T extends string> {
  node: HTMLElement;
  readonly value: T;
  set(value: T): void;
}

function picker<T extends string>(
  className: string,
  value: T,
  choices: Choice<T>[],
  build: (choice: Choice<T>) => HTMLButtonElement,
  onchange?: (value: T) => unknown,
): Picker<T> {
  let current = value;
  const buttons = choices.map((choice) => {
    const item = build(choice);
    item.setAttribute("role", "radio");
    item.title = choice.title ?? "";
    item.disabled = !!choice.disabled;
    item.onclick = async () => {
      if (choice.value === current) return;
      const before = current;
      set(choice.value);
      try {
        if ((await onchange?.(choice.value)) === false) set(before);
      } catch (err) {
        set(before);
        toast(errorText(err));
      }
    };
    return item;
  });
  const set = (next: T) => {
    current = next;
    buttons.forEach((item, index) => {
      const on = choices[index]!.value === next;
      item.classList.toggle("active", on);
      item.setAttribute("aria-checked", String(on));
    });
  };
  set(value);
  return {
    node: h("div", { class: className, role: "radiogroup" }, ...buttons),
    get value() {
      return current;
    },
    set,
  };
}

export function segmented<T extends string>(value: T, choices: Choice<T>[], onchange?: (value: T) => unknown): Picker<T> {
  return picker("set-seg", value, choices, (choice) => h("button", { type: "button" }, choice.icon, h("span", { textContent: choice.label })), onchange);
}

export function agentPicker(value: Agent, agents: readonly Agent[], onchange: (value: Agent) => unknown): Picker<Agent> {
  const list = agents.includes(value) ? agents : [value, ...agents];
  return segmented(
    value,
    list.map((agent) => ({ value: agent, label: agentName[agent], icon: h("span", { class: `set-tool-icon ${agent}` }, lucide(toolIcon[agent])) })),
    onchange,
  );
}

export interface CardChoice<T extends string> extends Choice<T> {
  glyph: IconNode;
  desc: string;
}

export function choiceCards<T extends string>(value: T, choices: CardChoice<T>[], onchange?: (value: T) => unknown): Picker<T> {
  return picker(
    "set-choices",
    value,
    choices,
    (choice) => {
      const item = choice as CardChoice<T>;
      return h(
        "button",
        { type: "button", class: "set-choice" },
        h("span", { class: "set-choice-head" }, lucide(item.glyph), h("strong", { textContent: item.label }), h("span", { class: "set-tick" }, lucide(Check))),
        h("span", { class: "set-choice-desc", textContent: item.desc }),
      );
    },
    onchange,
  );
}

export function searchBox(placeholder: string, value: string, oninput: (value: string) => void): HTMLElement {
  const input = h("input", { type: "search", placeholder, value, spellcheck: false });
  input.addEventListener("input", () => oninput(input.value.trim().toLowerCase()));
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !input.value) return;
    event.stopPropagation();
    input.value = "";
    oninput("");
  });
  return h("label", { class: "set-search" }, lucide(Search), input);
}

const opened = new Map<string, boolean>();

/** 展开某个折叠块，已经画出来的立即打开。 */
export function openFold(root: HTMLElement, key: string): void {
  opened.set(key, true);
  root.querySelector<HTMLElement>(`[data-fold="${key}"] > .set-fold-head[aria-expanded="false"]`)?.click();
}

/** 可折叠的一块，开合状态在重绘后保留。 */
export function fold(key: string, label: string, body: () => Child[], initial = false): HTMLElement {
  const content = h("div", { class: "set-fold-body" });
  const head = h("button", { type: "button", class: "set-fold-head" });
  const paint = () => {
    const open = opened.get(key) ?? initial;
    head.setAttribute("aria-expanded", String(open));
    head.replaceChildren(lucide(open ? ChevronDown : ChevronRight), h("span", { textContent: label }));
    content.hidden = !open;
    content.replaceChildren(...(open ? body().filter((child): child is Node | string => !!child) : []));
  };
  head.onclick = () => {
    opened.set(key, !(opened.get(key) ?? initial));
    paint();
  };
  paint();
  const node = h("div", { class: "set-fold" }, head, content);
  node.dataset.fold = key;
  return node;
}

export function progress(percent: number | null | undefined): HTMLElement {
  const bar = h("i");
  if (percent != null) bar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  return h("div", { class: percent == null ? "set-progress busy" : "set-progress" }, bar);
}

export const spinner = (): HTMLElement => h("span", { class: "spinner" });

export const shortPath = (path: string): string => path.replace(/^\/Users\/[^/]+(?=\/|$)/, "~");

/** 对话框里上下排列的字段。 */
export function formField(label: string, control: Node, hint?: string): HTMLElement {
  return h("div", { class: "set-field" }, h("span", { class: "set-field-label", textContent: label }), control, hint && h("span", { class: "set-desc", textContent: hint }));
}

export interface SaveBar {
  node: HTMLElement;
  sync(): void;
  submit(): void;
}

/** 有未保存的修改时浮在底部。 */
export function saveBar(options: { dirty: () => boolean; save: () => Promise<void>; reset: () => void; hint?: string; label?: string }): SaveBar {
  const text = h("span", { class: "set-savebar-text" });
  const idle = options.hint ? `有未保存的修改 · ${options.hint}` : "有未保存的修改";
  let saving = false;
  const reset = button("放弃", () => {
    text.textContent = idle;
    text.classList.remove("error");
    options.reset();
    sync();
  });
  const save = button(options.label ?? "保存", () => void submit(), { primary: true, title: "⌘S" });
  const node = h("div", { class: "set-savebar", hidden: true }, h("span", { class: "dot warn" }), text, reset, save);
  const sync = () => {
    node.hidden = !saving && !options.dirty();
    if (node.hidden) {
      text.textContent = idle;
      text.classList.remove("error");
    }
  };
  const submit = async () => {
    if (saving || !options.dirty()) return;
    saving = true;
    save.disabled = reset.disabled = true;
    save.lastElementChild!.textContent = "保存中…";
    text.textContent = idle;
    text.classList.remove("error");
    try {
      await options.save();
      await refresh();
    } catch (err) {
      text.textContent = errorText(err);
      text.classList.add("error");
    } finally {
      saving = false;
      save.disabled = reset.disabled = false;
      save.lastElementChild!.textContent = options.label ?? "保存";
      sync();
    }
  };
  text.textContent = idle;
  savers.set(node, () => void submit());
  sync();
  return { node, sync, submit: () => void submit() };
}

/** 带字数和保存按钮的多行编辑框。 */
export function editor(options: {
  saved: string;
  draft?: string;
  placeholder?: string;
  max: number;
  rows?: number;
  mono?: boolean;
  validate?: (value: string) => string;
  ondraft: (value: string | undefined) => void;
  save: (value: string) => Promise<void>;
  extra?: Child[];
  normalize?: (value: string) => string;
}): HTMLElement {
  const normalize = options.normalize ?? ((value: string) => value);
  let saved = options.saved;
  const input = h("textarea", {
    class: options.mono ? "set-editor-input mono" : "set-editor-input",
    rows: options.rows ?? 8,
    value: options.draft ?? saved,
    placeholder: options.placeholder ?? "",
    spellcheck: false,
  });
  const status = h("span", { class: "set-editor-status" });
  let saving = false;
  const dirty = () => normalize(input.value) !== normalize(saved);
  const discard = button("放弃", () => {
    input.value = saved;
    sync();
  }, { small: true });
  const save = button("保存", () => void submit(), { small: true, primary: true, title: "⌘S" });
  const sync = () => {
    const changed = dirty();
    options.ondraft(changed ? input.value : undefined);
    const error = changed ? (options.validate?.(input.value) ?? (input.value.length > options.max ? `最多 ${options.max} 个字符` : "")) : "";
    status.textContent = error || `${changed ? "未保存 · " : ""}${input.value.length} / ${options.max}`;
    status.classList.toggle("error", !!error);
    discard.hidden = save.hidden = !changed;
    save.disabled = saving || !!error;
    box.classList.toggle("dirty", changed);
  };
  const submit = async () => {
    if (saving || !dirty() || save.disabled) return;
    saving = true;
    save.disabled = true;
    const value = normalize(input.value);
    try {
      await options.save(value);
      saved = value;
      options.ondraft(undefined);
      toast("已保存");
      await refresh();
    } catch (err) {
      toast(errorText(err));
    } finally {
      saving = false;
      sync();
    }
  };
  input.addEventListener("input", sync);
  const box = h("div", { class: "set-editor" }, input, h("div", { class: "set-editor-foot" }, status, h("span", { class: "spacer" }), ...(options.extra ?? []), discard, save));
  savers.set(box, () => void submit());
  sync();
  return box;
}

const savers = new WeakMap<Element, () => void>();

/** ⌘S 保存当前页上未保存的修改。 */
export function saveVisible(root: HTMLElement): boolean {
  for (const node of root.querySelectorAll(".set-editor, .set-savebar")) {
    const save = savers.get(node);
    if (save && !(node as HTMLElement).hidden && (node.classList.contains("dirty") || node.classList.contains("set-savebar"))) {
      save();
      return true;
    }
  }
  return false;
}

/** 模型下拉框；读取中或读取失败时在旁边说明。 */
export function modelPicker(agent: Agent, current: string, onchange: (model: string) => unknown): { node: HTMLElement; desc: string } {
  const select = dropdown(current, modelChoices(agent, current), () => void onchange(select.value), true);
  const error = modelsError(agent);
  const retry = error ? lucideButton(RotateCw, "重新读取模型列表", () => {
    loadModels(agent, true);
    changed();
  }) : undefined;
  return {
    node: h("div", { class: "set-select" }, modelsLoading(agent) && spinner(), retry, select),
    desc: modelsLoading(agent) ? "正在读取可用模型…" : error ? `读取模型列表失败：${error}` : "",
  };
}

/** 定位到某个分区并短暂标出；分区当前不显示时退回 fallback。 */
export function revealSlot(body: HTMLElement, name: string, fallback = ""): void {
  const find = (key: string): HTMLElement | null => {
    const node = key ? body.querySelector<HTMLElement>(`[data-slot="${key}"]`) : null;
    return node?.classList.contains("set-slot") ? (node.firstElementChild as HTMLElement | null) : node;
  };
  const target = find(name) ?? find(fallback);
  if (!target) return;
  target.scrollIntoView({ block: "start", behavior: "smooth" });
  const mark = target.querySelector<HTMLElement>(".set-card") ?? target;
  mark.classList.remove("set-flash");
  void mark.offsetWidth;
  mark.classList.add("set-flash");
  setTimeout(() => mark.classList.remove("set-flash"), 1600);
}
