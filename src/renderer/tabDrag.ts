// 标签栏拖动排序：被拖的标签跟着指针走，邻居让位，松手才提交。
import { dropIndex } from "../core/workspaceTabs";

/** 移动超过这个距离才算拖动，之前仍按点击处理。 */
const THRESHOLD = 5;
/** 靠近两端这么近时自动滚动。 */
const EDGE = 36;
const MAX_SPEED = 14;

export interface TabDragHandlers {
  /** 把 id 挪到 anchor 的前面或后面。 */
  drop: (id: string, anchor: string, after: boolean) => void;
  /** 拖动结束后重绘。 */
  done: () => void;
}

let cancelCurrent: (() => void) | undefined;
let active = false;
let deferred = false;

/** 拖动期间不重绘，否则节点被换掉，拖动会中断。 */
export function holdTabRender(): boolean {
  if (!active) return false;
  deferred = true;
  return true;
}

export const cancelTabDrag = (): void => cancelCurrent?.();

/** 每个标签用 data-tab 标出自己的键。 */
export function bindTabDrag(box: HTMLElement, handlers: TabDragHandlers): void {
  box.addEventListener("pointerdown", (down) => {
    // 上一次没收到松手时先收尾。
    cancelTabDrag();
    if (down.button !== 0 || down.ctrlKey) return;
    const target = down.target as Element;
    const id = target.closest<HTMLElement>("[data-tab]")?.dataset.tab;
    if (!id || target.closest("button, input")) return;

    const listening = new AbortController();
    const { signal } = listening;
    let nodes: HTMLElement[] = [];
    let node: HTMLElement | undefined;
    let from = -1;
    let startScroll = 0;
    let title = "";
    let widths: number[] = [];
    let start = 0;
    let total = 0;
    let to = from;
    let dragging = false;
    let x = down.clientX;
    let frame = 0;

    const place = () => {
      if (!node) return;
      const width = widths[from]!;
      const left = Math.min(total - width, Math.max(0, start + x - down.clientX + box.scrollLeft - startScroll));
      node.style.transform = `translateX(${left - start}px)`;
      to = dropIndex(widths, from, left);
      nodes.forEach((other, at) => {
        if (at === from) return;
        const shift = at > from && at <= to ? -width : at < from && at >= to ? width : 0;
        other.style.transform = shift ? `translateX(${shift}px)` : "";
      });
    };

    const autoScroll = () => {
      frame = requestAnimationFrame(autoScroll);
      const rect = box.getBoundingClientRect();
      const moved = x - down.clientX;
      const speed = (depth: number) => Math.min(1, Math.max(0, depth / EDGE)) * MAX_SPEED;
      const step = moved < 0 ? -speed(rect.left + EDGE - x) : moved > 0 ? speed(x - (rect.right - EDGE)) : 0;
      if (!step) return;
      const before = box.scrollLeft;
      box.scrollLeft = before + Math.sign(step) * Math.max(1, Math.abs(step));
      if (box.scrollLeft !== before) place();
    };

    const begin = (): boolean => {
      // 按下之后可能重绘过，按键重新找节点。
      nodes = [...box.children] as HTMLElement[];
      from = nodes.findIndex((item) => item.dataset.tab === id);
      node = nodes[from];
      if (!node || nodes.length < 2) return false;
      try {
        box.setPointerCapture(down.pointerId);
      } catch {
        return false;
      }
      to = from;
      startScroll = box.scrollLeft;
      title = node.title;
      dragging = active = true;
      widths = nodes.map((item) => item.getBoundingClientRect().width);
      start = widths.slice(0, from).reduce((sum, width) => sum + width, 0);
      total = widths.reduce((sum, width) => sum + width, 0);
      box.classList.add("dragging");
      node.classList.add("dragged");
      node.removeAttribute("title");
      frame = requestAnimationFrame(autoScroll);
      return true;
    };

    const finish = (commit: boolean) => {
      listening.abort();
      cancelCurrent = undefined;
      cancelAnimationFrame(frame);
      if (!dragging || !node) return;
      active = false;
      box.classList.remove("dragging");
      node.classList.remove("dragged");
      node.title = title;
      for (const item of nodes) item.style.transform = "";
      if (box.hasPointerCapture(down.pointerId)) box.releasePointerCapture(down.pointerId);
      swallowClick(commit);
      // 取消可能发生在重绘过程中，稍后再补。
      if (!commit) return void setTimeout(handlers.done);
      const anchor = nodes[to]?.dataset.tab;
      if (to !== from && anchor) handlers.drop(id, anchor, to > from);
      handlers.done();
    };
    cancelCurrent = () => finish(false);

    window.addEventListener(
      "pointermove",
      (event) => {
        if (event.pointerId !== down.pointerId) return;
        if (!(event.buttons & 1)) return finish(false);
        x = event.clientX;
        if (!dragging) {
          if (Math.abs(x - down.clientX) < THRESHOLD) return;
          if (!begin()) return finish(false);
        }
        place();
      },
      { signal },
    );
    window.addEventListener("pointerup", (event) => event.pointerId === down.pointerId && finish(true), { signal });
    window.addEventListener("pointercancel", (event) => event.pointerId === down.pointerId && finish(false), { signal });
    box.addEventListener("lostpointercapture", (event) => event.target === box && finish(false), { signal });
    window.addEventListener("blur", () => finish(false), { signal });
    window.addEventListener("contextmenu", () => finish(false), { signal, capture: true });
    window.addEventListener(
      "keydown",
      (event) => {
        if (!dragging || event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        finish(false);
      },
      { signal, capture: true },
    );
  });
}

/** 拖完松手不算点击。中途取消时要等到松手之后。 */
function swallowClick(released: boolean): void {
  const listening = new AbortController();
  const { signal } = listening;
  const stop = () => listening.abort();
  window.addEventListener(
    "click",
    (event) => {
      event.preventDefault();
      event.stopPropagation();
      stop();
    },
    { signal, capture: true },
  );
  window.addEventListener("pointerdown", stop, { signal, capture: true });
  if (released) setTimeout(stop);
  else window.addEventListener("pointerup", () => setTimeout(stop), { signal, capture: true });
}
