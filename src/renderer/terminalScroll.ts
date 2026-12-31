// 会话终端的滚动：用户离开底部后先停住画面，避免 CLI 重绘把位置拉回去。

export const HELD_OUTPUT_LIMIT = 2_000_000;

export function atBufferBottom(viewportY: number, baseY: number): boolean {
  return viewportY >= baseY;
}

/** 向上滚，或当前已经不在底部时，停止跟随新输出。 */
export function pinAfterWheel(pinned: boolean, atBottom: boolean, deltaY: number, shiftKey: boolean): boolean {
  if (shiftKey || deltaY === 0) return pinned;
  if (deltaY < 0 || !atBottom) return false;
  return pinned;
}

/** 跟随底部时把积压输出一并写出；否则先攒着，回到底部再写。 */
export function holdOrWrite(
  pinned: boolean,
  held: string,
  data: string,
  limit = HELD_OUTPUT_LIMIT,
): { held: string; write: string } {
  if (pinned) return { held: "", write: held + data };
  const next = held + data;
  return { held: next.length > limit ? next.slice(-limit) : next, write: "" };
}

/** 把滚轮位移换成行数，触控板的像素位移会累计到满一行再滚动。 */
export function wheelLines(
  deltaY: number,
  deltaMode: number,
  rowHeight: number,
  rows: number,
  carry: number,
): { lines: number; carry: number } {
  if (deltaMode === 1) return { lines: deltaY, carry };
  if (deltaMode === 2) return { lines: deltaY * Math.max(1, rows), carry };
  const next = carry + deltaY / Math.max(1, rowHeight);
  const lines = Math.trunc(next);
  return { lines, carry: next - lines };
}
