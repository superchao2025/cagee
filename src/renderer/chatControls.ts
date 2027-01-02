// 对话输入框里的设置按钮、上下文和余额的环形指示，以及它们点开的浮层。
import { RotateCw, Shrink, SlidersHorizontal } from "lucide";
import { CONTEXT_HIGH, contextPercent, tokenLabel, type ContextUsage } from "../core/chatContext";
import type { Status } from "../core/daemon";
import { quotaLeft, windowLeft } from "../core/quota";
import { refreshAccountUsage, resetLabel, usageAgo, usageRefreshing, windowLabel } from "./accountUsage";
import type { OptionLabel } from "./chatLabels";
import { dropdown, h, keyed } from "./dom";
import { lucide, lucideButton } from "./lucideIcon";
import { agentInstalled, isOpen, state } from "./store";

export interface Setting {
  label: OptionLabel;
  value: string;
  choices: [string, string][];
  pick: (value: string) => void;
}

type Account = Status["accounts"][number];
type Panel = "settings" | "quota" | "context";

export interface ContextControl {
  usage?: ContextUsage;
  /** 工具支持手动压缩时才有。 */
  compact?: () => void;
  compacting: boolean;
  /** 现在不能压缩的原因。 */
  blocked?: string;
  /** 没有用量时的说明。 */
  unknown?: string;
}

export interface Controls {
  /** 浮层挂在这里，跟着对话视图一起显示和隐藏。 */
  host: HTMLElement;
  /** 换了对话时收起浮层。 */
  chat: string;
  settings: Setting[];
  account?: Account;
  context?: ContextControl;
}

let latest: Controls | undefined;
let open: { panel: Panel; chat: string; node: HTMLElement } | undefined;

const STALE_MS = 10 * 60_000;
const asked = new Map<string, number>();

function ring(percent: number, tone: string): HTMLElement {
  const node = h("span", { class: `chat-ring ${tone}` });
  node.style.setProperty("--percent", String(percent));
  return node;
}

const leftTone = (left: number): string => (left <= 5 ? "danger" : left <= 20 ? "warn" : "");

function panelButton(panel: Panel, title: string, ...children: HTMLElement[]): HTMLButtonElement {
  const button = h("button", { type: "button", class: `chat-meter ${panel}`, title, onclick: () => togglePanel(panel) }, ...children);
  button.dataset.panel = panel;
  button.setAttribute("aria-label", title);
  return button;
}

/** 模型以外的配置收在一个图标按钮里，当前值放在悬停提示中。 */
export function settingsButton(settings: Setting[]): HTMLButtonElement | undefined {
  if (!settings.length) return undefined;
  const title = settings
    .map((item) => `${item.label.label}：${item.choices.find(([value]) => value === item.value)?.[1] ?? item.value}`)
    .join("\n");
  return panelButton("settings", title, lucide(SlidersHorizontal));
}

const usedTone = (used: number): string => (used >= 90 ? "danger" : used >= CONTEXT_HIGH ? "warn" : "");

const usageLabel = (usage: ContextUsage): string => `${tokenLabel(usage.used)} / ${tokenLabel(usage.size)}`;

function compactNow(): void {
  const context = latest?.context;
  closePanel();
  if (context?.compact && !context.blocked && !context.compacting) context.compact();
}

// 两个环形指示不带文字，含义和数值放在悬停提示中。上下文快满时旁边直接给出压缩按钮。
export function contextMeter(context: ContextControl | undefined): HTMLElement[] {
  if (!context) return [];
  const { usage } = context;
  const used = usage ? contextPercent(usage) : 0;
  const title = `${usage ? `上下文已用 ${used}%（${usageLabel(usage)}）` : "上下文"}${context.compact ? "，点击可压缩" : ""}`;
  const meter = panelButton("context", title, ring(used, usedTone(used)));
  if (!context.compact || context.blocked || context.compacting || used < CONTEXT_HIGH) return [meter];
  const quick = h("button", { type: "button", class: `chat-compact ${usedTone(used)}`, title: "把之前的对话压缩成摘要，腾出上下文", onclick: compactNow }, lucide(Shrink), "压缩");
  return [quick, meter];
}

function contextPanel(context: ContextControl): HTMLElement[] {
  const { usage } = context;
  const used = usage ? contextPercent(usage) : 0;
  const head = h(
    "div",
    { class: "chat-popover-head" },
    h("strong", { textContent: "上下文" }),
    h("span", { class: "meta", textContent: usage ? `${usageLabel(usage)} · ${used}%` : "暂无数据" }),
  );
  const fill = h("span", { class: usedTone(used) });
  fill.style.width = `${used}%`;
  const hint = !context.compact
    ? "当前工具不支持手动压缩，上下文快满时会自动处理。"
    : context.compacting
      ? "正在压缩上下文…"
      : `${!usage && context.unknown ? context.unknown : ""}${context.blocked ?? "把之前的对话压缩成摘要，腾出空间。页面上的记录会保留，但工具可能记不清较早的细节。"}`;
  return [
    head,
    ...(usage ? [h("div", { class: "chat-context-bar" }, fill)] : []),
    h("p", { class: "meta", textContent: hint }),
    ...(context.compact
      ? [
          h(
            "button",
            { type: "button", class: `chat-compact-action${used >= CONTEXT_HIGH ? " primary" : ""}`, disabled: !!context.blocked || context.compacting, onclick: compactNow },
            lucide(Shrink),
            context.compacting ? "正在压缩…" : "压缩上下文",
          ),
        ]
      : []),
  ];
}

export function quotaMeter(account: Account | undefined): HTMLElement | undefined {
  if (!account?.loggedIn) return undefined;
  const left = quotaLeft(account.windows ?? [], Date.now());
  const title = `账号余额 ${left === undefined ? "未知" : `${Math.round(left)}%`} · ${account.name}`;
  return panelButton("quota", title, ring(left ?? 0, left === undefined ? "" : leftTone(left)));
}

function settingsPanel(settings: Setting[]): HTMLElement[] {
  return settings.map((item) => {
    const select: HTMLButtonElement = dropdown(item.value, item.choices, () => item.pick(select.value), item.choices.length > 8);
    select.setAttribute("aria-label", `${item.label.label}：${select.textContent}`);
    return h(
      "section",
      { class: "chat-setting" },
      h("div", { class: "chat-popover-title" }, h("strong", { textContent: item.label.label }), h("span", { class: "meta", textContent: item.label.hint })),
      select,
    );
  });
}

function quotaPanel(account: Account): HTMLElement[] {
  const refreshing = usageRefreshing.has(account.id);
  const windows = account.windows ?? [];
  const reload = lucideButton(RotateCw, "刷新额度", () => refreshAccountUsage(account.id, true));
  reload.disabled = refreshing || !isOpen();
  return [
    h("div", { class: "chat-popover-head" }, h("strong", { textContent: `账号额度 · ${account.name}` }), reload),
    ...windows.map((window) => {
      const left = windowLeft(window, Date.now());
      const reset = resetLabel(window.resetsAt);
      return h(
        "div",
        { class: window.name === "auto" || window.name === "api" ? "chat-quota-row wide" : "chat-quota-row" },
        ring(left, leftTone(left)),
        h("span", { textContent: windowLabel[window.name] ?? window.name }),
        h("span", { textContent: `剩余 ${Math.round(left)}%` }),
        h("span", { class: "meta", textContent: reset && `${reset}重置` }),
      );
    }),
    ...(account.usageError ? [h("p", { class: "error", textContent: `额度查询失败：${account.usageError}` })] : []),
    h("p", {
      class: "meta",
      textContent: refreshing ? "正在刷新额度…" : account.usageAt ? usageAgo(account.usageAt) : "还没有额度数据",
    }),
  ];
}

export function closePanel(): void {
  if (!open) return;
  open.node.remove();
  open = undefined;
  removeEventListener("mousedown", outside, true);
  removeEventListener("keydown", escape, true);
}

function outside(event: Event): void {
  const target = event.target as Element;
  // 浮层里的下拉菜单开在浮层外；按钮自己负责开关。
  if (!open || open.node.contains(target) || target.closest?.(".menu, [data-panel]")) return;
  closePanel();
}

function escape(event: KeyboardEvent): void {
  if (event.key !== "Escape" || document.querySelector(".menu")) return;
  event.preventDefault();
  event.stopPropagation();
  closePanel();
}

function drawPanel(): void {
  if (!open || !latest) return;
  const { settings, account, context, chat, host } = latest;
  const { panel } = open;
  const empty = panel === "settings" ? !settings.length : panel === "context" ? !context : !account?.loggedIn;
  if (open.chat !== chat || empty) {
    closePanel();
    return;
  }
  if (panel === "settings") {
    keyed(open.node, [panel, chat, settings.map((item) => [item.label.label, item.value, item.choices])], () => settingsPanel(settings));
  } else if (panel === "context") {
    keyed(open.node, [panel, chat, context!.usage, !!context!.compact, context!.compacting, context!.blocked], () => contextPanel(context!));
  } else {
    keyed(open.node, [panel, chat, account!.id, account!.windows, account!.usageAt, account!.usageError, usageRefreshing.has(account!.id)], () => quotaPanel(account!));
  }
  const anchor = host.querySelector<HTMLElement>(`[data-panel="${open.panel}"]`);
  if (!anchor) return;
  const box = host.getBoundingClientRect();
  const rect = (anchor.closest(".chat-agent") ?? anchor).getBoundingClientRect();
  // 紧贴按钮上方；靠右的上下文圆环右边对齐，其余左边对齐，不超出输入框。
  open.node.style.bottom = `${box.bottom - rect.top + 6}px`;
  open.node.style.maxHeight = `min(60vh, ${Math.max(160, rect.top - 60)}px)`;
  const left = panel === "context" ? rect.right - box.left - open.node.offsetWidth : rect.left - box.left;
  open.node.style.left = `${Math.max(0, Math.min(left, box.width - open.node.offsetWidth))}px`;
}

function togglePanel(panel: Panel): void {
  const same = open?.panel === panel;
  closePanel();
  if (same || !latest) return;
  const node = h("div", { class: `chat-popover ${panel}` });
  latest.host.append(node);
  open = { panel, chat: latest.chat, node };
  addEventListener("mousedown", outside, true);
  addEventListener("keydown", escape, true);
  drawPanel();
}

/** 额度超过十分钟没更新时自动查一次。 */
function keepFresh(account: Account | undefined): void {
  if (!account?.loggedIn || !isOpen() || state.status?.blocked?.[account.agent] || !agentInstalled(account.agent)) return;
  const now = Date.now();
  if (now - (account.usageAt ?? 0) < STALE_MS || now - (asked.get(account.id) ?? 0) < STALE_MS) return;
  asked.set(account.id, now);
  // 刷新会触发重绘，等这次绘制结束再发起。
  queueMicrotask(() => refreshAccountUsage(account.id));
}

/** 每次绘制工具栏后调用，让打开着的浮层跟上最新状态。 */
export function syncControls(next: Controls): void {
  latest = next;
  keepFresh(next.account);
  drawPanel();
}
