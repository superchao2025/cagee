// 工作区中间标签的纯逻辑：终端会话、对话与文件混排，顺序、当前项、收起和改名都在这里算。

export type TabKind = "agent" | "chat" | "file";

export interface TabState {
  /** 标签顺序；暂时不在的对话（例如重启后还没恢复）保留位置。 */
  order: string[];
  active: string;
}

export const emptyTabs = (): TabState => ({ order: [], active: "" });

export const tabId = (kind: TabKind, key: string): string => `${kind}:${key}`;

export function parseTabId(id: string): { kind: TabKind; key: string } | undefined {
  const at = id.indexOf(":");
  const kind = id.slice(0, at);
  if (at < 0 || (kind !== "agent" && kind !== "chat" && kind !== "file")) return undefined;
  return { kind, key: id.slice(at + 1) };
}

const isFileTab = (id: string): boolean => parseTabId(id)?.kind === "file";

/** 新出现的对话排到最后。没有新内容时返回原数组。 */
export function mergeOrder(order: string[], live: readonly string[]): string[] {
  const known = new Set(order);
  const added = live.filter((id) => !known.has(id));
  return added.length ? [...order, ...added] : order;
}

/** 当前要显示的标签：对话和文件总是显示；终端会话要存在且没有被收起。 */
export function visibleTabs(order: readonly string[], live: readonly string[], hidden: ReadonlySet<string>): string[] {
  const alive = new Set(live);
  return order.filter((id) => {
    const kind = parseTabId(id)?.kind;
    return kind === "file" || kind === "chat" || (alive.has(id) && !hidden.has(id));
  });
}

export function activeTab(visible: readonly string[], active: string): string {
  return visible.includes(active) ? active : (visible[visible.length - 1] ?? "");
}

/** 关掉当前标签后激活右侧的邻居，没有则左侧；关掉别的标签时当前项不变。 */
export function activeAfterClose(visible: readonly string[], closing: string, active: string): string {
  if (closing !== active) return active;
  const index = visible.indexOf(closing);
  if (index < 0) return activeTab(visible, "");
  return visible[index + 1] ?? visible[index - 1] ?? "";
}

/** 标签换了键（例如会话刚拿到 ID、文件改名），位置和当前项跟着走。 */
export function renameTab(state: TabState, from: string, to: string): TabState {
  if (from === to || (!state.order.includes(from) && state.active !== from)) return state;
  const order = state.order.includes(to)
    ? state.order.filter((id) => id !== from)
    : state.order.map((id) => (id === from ? to : id));
  return { order, active: state.active === from ? to : state.active };
}

/** 文件或目录改名后更新其下的文件标签。 */
export function renameFileTabs(state: TabState, from: string, to: string): TabState {
  const moved = state.order.filter((id) => {
    const tab = parseTabId(id);
    return tab?.kind === "file" && (tab.key === from || tab.key.startsWith(`${from}/`));
  });
  return moved.reduce((next, id) => renameTab(next, id, tabId("file", `${to}${parseTabId(id)!.key.slice(from.length)}`)), state);
}

/** 已删除的会话和对话从顺序里去掉；文件标签不动。 */
export function pruneOrder(order: string[], known: ReadonlySet<string>): string[] {
  const next = order.filter((id) => isFileTab(id) || known.has(id));
  return next.length === order.length ? order : next;
}

/** 把标签挪到另一个标签的前面或后面；夹在中间、暂时不显示的标签留在原处。 */
export function moveTab(order: string[], id: string, anchor: string, after: boolean): string[] {
  if (id === anchor || !order.includes(id) || !order.includes(anchor)) return order;
  const next = order.filter((item) => item !== id);
  next.splice(next.indexOf(anchor) + (after ? 1 : 0), 0, id);
  return next;
}

/** 拖动中的标签该落到第几位：前沿越过邻居的中线就和它换位。left 是拖动后的左边缘，宽度按原来的顺序给出。 */
export function dropIndex(widths: readonly number[], from: number, left: number): number {
  const right = left + (widths[from] ?? 0);
  let index = from;
  let start = 0;
  widths.forEach((width, at) => {
    const middle = start + width / 2;
    if (at < from && left < middle) index--;
    if (at > from && right > middle) index++;
    start += width;
  });
  return index;
}
