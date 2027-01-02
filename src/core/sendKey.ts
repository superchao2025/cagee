// 对话输入框用什么键发送。
export type SendKey = "enter" | "modifier";

interface Keys {
  ctrlKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

/** 按下 Enter 时是否发送；否则交给输入框换行。 */
export function sendsOnEnter(mode: SendKey, keys: Keys): boolean {
  if (mode === "modifier") return keys.ctrlKey || keys.shiftKey || keys.metaKey;
  return !keys.shiftKey && !keys.altKey;
}

export const sendKeyLabel = (mode: SendKey): string => (mode === "modifier" ? "Ctrl / ⌘ / Shift+Enter" : "Enter");
export const newlineKeyLabel = (mode: SendKey): string => (mode === "modifier" ? "Enter" : "Shift+Enter");
