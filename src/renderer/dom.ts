// DOM 小工具：建元素、图标、弹出菜单、提示条、按键值重绘。
export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

type Child = Node | string | false | null | undefined;
type Props<T> = Partial<Omit<T, "style">> & { class?: string };

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props<HTMLElementTagNameMap[K]> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  const { class: className, ...rest } = props;
  if (className) node.className = className;
  Object.assign(node, rest);
  node.append(...children.filter((child): child is Node | string => !!child));
  return node;
}

const paths = {
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9S14.500 18.300 12 21c-2.500-2.700-3.800-5.700-3.800-9S9.500 5.700 12 3z"/>',
  chrome: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="4"/><path d="M21.17 8H12"/><path d="m3.95 6.06 4.59 7.94"/><path d="M10.88 21.94 15.46 14"/>',
  shield: '<path d="M12 3l8 3v6c0 4.500-3.200 7.800-8 9-4.800-1.200-8-4.500-8-9V6z"/><path d="M8.500 12l2.500 2.500 4.500-5"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-4.200 4.200-6 8-6s7 1.800 8 6"/>',
  folder: '<path d="M3 6a2 2 0 012-2h4l2 3h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
  file: '<path d="M7 3h7l5 5v13a1 1 0 01-1 1H7a1 1 0 01-1-1V4a1 1 0 011-1z"/><path d="M14 3v5h5"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 9l3 3-3 3M13 15h4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  commit: '<circle cx="12" cy="12" r="3.500"/><path d="M5 12h3.500M15.500 12H19"/>',
  play: '<path d="M7 5.500l11 6.500-11 6.500z"/>',
  deploy: '<path d="M12 15V4M7.500 8.500L12 4l4.500 4.500M5 15v3a2 2 0 002 2h10a2 2 0 002-2v-3"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  trash: '<path d="M5 7h14M10 7V5h4v2M8 7l1 12h6l1-12"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.900 4.900L7 7M17 17l2.100 2.100M19.100 4.900L17 7M7 17l-2.100 2.100"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13 7l4 4"/>',
  power: '<path d="M12 3v8M6.300 7a8 8 0 1011.400 0"/>',
  chevron: '<path d="M7 9.500l5 5 5-5"/>',
  branch: '<circle cx="6" cy="5" r="2.500"/><circle cx="6" cy="19" r="2.500"/><circle cx="18" cy="7" r="2.500"/><path d="M6 7.500v9M18 9.500c0 5-7 3.500-11.500 7"/>',
  pull: '<path d="M12 4v11M7.500 10.500L12 15l4.500-4.500M5 20h14"/>',
  warning: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  laptop: '<rect x="4" y="5" width="16" height="11" rx="2"/><path d="M2 19h20"/>',
  phone: '<rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 18h2"/>',
  simulator: '<path d="M10 17H5a2 2 0 01-2-2V6a2 2 0 012-2h12a2 2 0 012 2v1"/><rect x="13" y="10" width="8" height="11" rx="2"/>',
  server: '<rect x="4" y="4" width="16" height="7" rx="2"/><rect x="4" y="13" width="16" height="7" rx="2"/><path d="M8 7.500h.01M8 16.500h.01"/>',
  refresh: '<path d="M20 12a8 8 0 11-2.300-5.600L20 8.500"/><path d="M20 3.500v5h-5"/>',
  up: '<path d="M7 14.500l5-5 5 5"/>',
  down: '<path d="M7 9.500l5 5 5-5"/>',
  bottom: '<path d="M7 4.500l5 5 5-5M7 10.500l5 5 5-5M6 20h12"/>',
  check: '<path d="M5 12.500l4.500 4.500L19 7.500"/>',
  save: '<path d="M5 4h11l3 3v13H5z"/><path d="M8 4v5h8V4"/><path d="M8 20v-6h8v6"/>',
  pin: '<path d="M12 21s-7-6.200-7-11.500a7 7 0 0114 0C19 14.800 12 21 12 21z"/><circle cx="12" cy="9.500" r="2.500"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6"/><path d="M12 8h.01"/>',
  pulse: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  chip: '<rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M9 3v4M12 3v4M15 3v4M9 17v4M12 17v4M15 17v4M3 9h4M3 12h4M3 15h4M17 9h4M17 12h4M17 15h4"/>',
  ports: '<rect x="3" y="8" width="18" height="10" rx="2"/><path d="M7 8V6h10v2M8 13h.01M12 13h.01M16 13h.01"/>',
  cage: '<path d="M5 9a7 7 0 0114 0v11H5zM12 2v18M8.500 3.500V20M15.500 3.500V20M3 20h18"/>',
  group: '<rect x="3" y="4" width="8" height="7" rx="1.5"/><rect x="13" y="4" width="8" height="7" rx="1.5"/><rect x="8" y="13" width="8" height="7" rx="1.5"/>',
} as const;

export type IconName = keyof typeof paths;

export function icon(name: IconName): HTMLElement {
  const node = h("span", { class: "icon" });
  node.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${paths[name]}</svg>`;
  return node;
}

export function iconButton(
  name: IconName,
  title: string,
  onclick: (event: MouseEvent) => void,
  disabled = false,
): HTMLButtonElement {
  return h(
    "button",
    {
      class: "icon-button",
      type: "button",
      title,
      disabled,
      onclick: (event) => {
        event.stopPropagation();
        if (disabled) return;
        onclick(event);
      },
    },
    icon(name),
  );
}

/** 点开后展示说明文字。 */
export function infoButton(title: string, text: string): HTMLButtonElement {
  const button = iconButton("info", "说明", (event) => {
    event.preventDefault();
    const close = dialog(title, h("p", { class: "info-text", textContent: text }), [
      h("button", { type: "button", class: "primary", textContent: "关闭", onclick: () => close() }),
    ]);
  });
  button.setAttribute("aria-label", "说明");
  return button;
}

/** 卡片或字段标题，说明收在右侧 info 按钮里。 */
export function heading(title: string, info?: string): HTMLElement {
  return h("div", { class: "card-title" }, h("strong", { textContent: title }), info ? infoButton(title, info) : undefined);
}

let toastTimer = 0;

export function toast(message: string): void {
  const node = $("toast");
  node.textContent = message.replace(/^Error invoking remote method '[^']+': Error: /, "");
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (node.hidden = true), 6_000);
}

export interface MenuItem {
  label: string;
  action: () => void;
  /** 设置后菜单带勾选列。 */
  checked?: boolean;
  /** 搜索时额外匹配的文本，例如国家代码。 */
  keywords?: string;
  disabled?: boolean;
  title?: string;
  className?: string;
  /** 名称下面的一行说明。 */
  hint?: string;
}

let openedFor: HTMLElement | undefined;
let closeMenu: (() => void) | undefined;

/** 弹出菜单；再次点同一个按钮则收起。方向键移动，Esc 关闭。`at` 用于右键，菜单出现在指针处。 */
export function menu(
  anchor: HTMLElement,
  items: MenuItem[],
  fitAnchor = false,
  searchable = false,
  at?: { x: number; y: number },
): void {
  const toggled = !at && openedFor === anchor;
  closeMenu?.();
  if (toggled) return;

  const buttons = items.map((item) =>
    h(
      "button",
      {
        type: "button",
        class: [item.checked && "checked", item.className].filter(Boolean).join(" "),
        disabled: !!item.disabled,
        title: item.title ?? "",
        onclick: () => {
          if (item.disabled) return;
          close();
          item.action();
        },
      },
      item.checked !== undefined && h("span", { class: "check" }, item.checked && icon("check")),
      item.hint
        ? h("span", { class: "menu-text" }, h("span", { textContent: item.label }), h("small", { textContent: item.hint }))
        : h("span", { textContent: item.label }),
    ),
  );
  const search = searchable ? h("input", { class: "menu-search", placeholder: "输入筛选" }) : undefined;
  const node = h("div", { class: "menu" }, search, ...buttons);
  document.body.append(node);
  const visibleButtons = () => buttons.filter((button) => !button.hidden && !button.disabled);
  const applyFilter = () => {
    const query = search?.value.trim().toLowerCase() ?? "";
    items.forEach((item, index) => {
      const hay = `${item.label} ${item.keywords ?? ""}`.toLowerCase();
      buttons[index]!.hidden = !!query && !hay.includes(query);
    });
  };
  search?.addEventListener("input", applyFilter);

  const rect = anchor.getBoundingClientRect();
  if (fitAnchor) node.style.minWidth = `${rect.width}px`;
  if (at) {
    const left = at.x + node.offsetWidth > window.innerWidth - 8 ? at.x - node.offsetWidth : at.x;
    const top = at.y + node.offsetHeight > window.innerHeight - 8 ? at.y - node.offsetHeight : at.y;
    node.style.left = `${Math.max(8, left)}px`;
    node.style.top = `${Math.max(8, top)}px`;
  } else {
    const below = rect.bottom + 4;
    const top = below + node.offsetHeight > window.innerHeight - 8 ? rect.top - node.offsetHeight - 4 : below;
    node.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - node.offsetWidth - 8))}px`;
    node.style.top = `${Math.max(8, top)}px`;
  }

  const outside = (event: Event) => {
    const target = event.target as Node;
    if (!node.contains(target) && (at || !anchor.contains(target))) close();
  };
  const keydown = (event: KeyboardEvent) => {
    if (event.key === "Escape" || event.key === "Tab") {
      close();
      anchor.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const visible = visibleButtons();
      const current = visible.indexOf(document.activeElement as HTMLButtonElement);
      const step = event.key === "ArrowDown" ? 1 : -1;
      visible[(current + step + visible.length) % visible.length]?.focus();
    } else if (search && event.target === search) {
      // 回车选中过滤后的第一项。
      if (event.key !== "Enter" || event.isComposing) return;
      visibleButtons()[0]?.click();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };
  function close(): void {
    node.remove();
    openedFor = closeMenu = undefined;
    removeEventListener("mousedown", outside, true);
    removeEventListener("wheel", outside, true);
    removeEventListener("keydown", keydown, true);
    removeEventListener("resize", close);
    removeEventListener("contextmenu", outside, true);
  }
  addEventListener("mousedown", outside, true);
  addEventListener("wheel", outside, true);
  addEventListener("keydown", keydown, true);
  addEventListener("resize", close);
  addEventListener("contextmenu", outside, true);
  openedFor = anchor;
  closeMenu = close;
  if (search) search.focus({ preventScroll: true });
  else (buttons[items.findIndex((item) => item.checked)] ?? visibleButtons()[0])?.focus({ preventScroll: true });
}

/** 代替系统下拉框，选中值在 value 上。 */
export function dropdown(value: string, options: [string, string][], onchange?: () => void, searchable = false): HTMLButtonElement {
  const text = h("span");
  const node = h("button", { type: "button", class: "select" }, text, icon("chevron"));
  const pick = (next: string) => {
    node.value = next;
    const label = options.find(([item]) => item === next)?.[1] ?? next;
    text.textContent = label;
    node.title = next && next !== label ? `${label}（${next}）` : label;
  };
  pick(value);
  node.onclick = () =>
    menu(
      node,
      options.map(([item, label]) => ({
        label,
        keywords: item,
        checked: item === node.value,
        action: () => {
          node.focus();
          if (item === node.value) return;
          pick(item);
          onchange?.();
        },
      })),
      true,
      searchable,
    );
  return node;
}

let closeDialog: (() => void) | undefined;

export function dismissDialog(): void {
  closeDialog?.();
}

/** 居中对话框；点遮罩、取消或 Esc 关闭。 */
export function dialog(title: string, body: HTMLElement, actions: HTMLElement[], onDismiss?: () => void): () => void {
  closeDialog?.();
  const panel = h(
    "div",
    { class: "dialog", role: "dialog" },
    h("strong", { class: "dialog-title", textContent: title }),
    body,
    h("div", { class: "dialog-actions" }, ...actions),
  );
  const mask = h("div", { class: "dialog-mask" }, panel);
  const close = () => {
    mask.remove();
    if (closeDialog === close) closeDialog = undefined;
    removeEventListener("keydown", onKey, true);
  };
  const dismiss = () => {
    close();
    onDismiss?.();
  };
  const onKey = (event: KeyboardEvent) => {
    // 下拉菜单开着时 Esc 只收起菜单。
    if (event.key !== "Escape" || closeMenu) return;
    event.preventDefault();
    dismiss();
  };
  mask.addEventListener("mousedown", (event) => {
    if (event.target === mask) dismiss();
  });
  addEventListener("keydown", onKey, true);
  document.body.append(mask);
  closeDialog = close;
  return close;
}

/** 二次确认框；取消返回 false。 */
export function askConfirm(title: string, lines: string[], confirmText: string): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (ok: boolean) => {
      close();
      resolve(ok);
    };
    const close = dialog(
      title,
      h("div", { class: "info-text" }, ...lines.map((textContent) => h("p", { textContent }))),
      [
        h("button", { type: "button", textContent: "取消", onclick: () => finish(false) }),
        h("button", { type: "button", class: "primary", textContent: confirmText, onclick: () => finish(true) }),
      ],
      () => resolve(false),
    );
  });
}

/** 弹出输入框，取消时返回 undefined。allowEmpty 时确定且留空返回空字符串。 */
export function askText(title: string, placeholder: string, value = "", maxLength = 40, allowEmpty = false): Promise<string | undefined> {
  return new Promise((resolve) => {
    const input = h("input", { value, placeholder, maxLength });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      close();
      const text = input.value.trim();
      resolve(ok ? text || (allowEmpty ? "" : undefined) : undefined);
    };
    const form = h(
      "form",
      {
        class: "add-account",
        onsubmit: (event: Event) => {
          event.preventDefault();
          finish(true);
        },
      },
      input,
    );
    const close = dialog(
      title,
      form,
      [
        h("button", { type: "button", textContent: "取消", onclick: () => finish(false) }),
        h("button", { type: "button", class: "primary", textContent: "确定", onclick: () => finish(true) }),
      ],
      () => finish(false),
    );
    input.focus();
    input.select();
  });
}

const keys = new WeakMap<HTMLElement, string>();

/** 数据没变就不重建，避免轮询打断点击和输入。 */
export function keyed(node: HTMLElement, key: unknown, build: () => Child[]): void {
  const next = JSON.stringify(key);
  if (keys.get(node) === next) return;
  keys.set(node, next);
  node.replaceChildren(...build().filter((child): child is Node | string => !!child));
}

/** 任务正在执行的点阵动画。 */
export const busyDots = (title = "正在执行"): HTMLElement => h("span", { class: "busy-dots", title }, ...Array.from({ length: 9 }, () => h("i")));

const LOOPS = new Set(["session-spin", "busy-wave", "chat-shimmer", "set-slide"]);
const LOOPING = ".spinner, .busy-dots, .chat-label.running, .set-progress.busy i, .spinning .icon, .net-spinning .icon, .net-hero-row.busy .net-hero-icon .icon";

function align(node: Element): void {
  for (const animation of node.getAnimations({ subtree: node.classList.contains("busy-dots") })) {
    if (animation instanceof CSSAnimation && LOOPS.has(animation.animationName) && animation.playState === "running" && animation.startTime !== 0) animation.startTime = 0;
  }
}

/** 加载动画都从同一时刻起算，节点重建后接着原来的位置转。 */
export function syncLoops(): void {
  // 赶在第一帧画出来之前对齐。
  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches(LOOPING)) align(node);
        if (node.firstElementChild) node.querySelectorAll(LOOPING).forEach(align);
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
  // 之后才显示出来或换了样式的。
  document.addEventListener("animationstart", (event) => {
    if (LOOPS.has(event.animationName) && event.target instanceof Element) align(event.target);
  });
}
