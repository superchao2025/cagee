// 从工具调用里汇总改过的文件和增删行数。主进程和界面共用，只依赖类型和 diff 库。
import type { ToolKind } from "@agentclientprotocol/sdk";
import { diffLines } from "diff";
import type { ChatChange, ChatItem } from "./chats";

export const CHANGE_KINDS: ToolKind[] = ["edit", "delete", "move"];

const wholeLines = (text: string) => (text && !text.endsWith("\n") ? `${text}\n` : text);

function countLines(oldText: string, newText: string): { added: number; removed: number } {
  const result = { added: 0, removed: 0 };
  for (const part of diffLines(wholeLines(oldText), wholeLines(newText))) {
    if (part.added) result.added += part.count;
    else if (part.removed) result.removed += part.count;
  }
  return result;
}

/** 从这一轮成功的工具调用里汇总改过的文件。 */
export function toolChanges(items: ChatItem[]): ChatChange[] {
  const files = new Map<string, { oldText: string; newText: string }[]>();
  const edits = (file: string) => files.get(file) ?? files.set(file, []).get(file)!;
  for (const item of items) {
    if (item.type !== "tool" || item.status !== "completed") continue;
    const diffs = item.content.flatMap((part) => (part.type === "diff" ? [part] : []));
    for (const diff of diffs) {
      const list = edits(diff.path);
      const last = list.at(-1);
      // 前后接得上的两次整文件改动合起来算，避免行数重复累计。
      if (last && last.newText === diff.oldText) last.newText = diff.newText;
      else list.push({ oldText: diff.oldText, newText: diff.newText });
    }
    if (!diffs.length && CHANGE_KINDS.includes(item.kind)) item.locations.forEach(edits);
  }
  return [...files].map(([path, list]) => {
    if (!list.length) return { path };
    const counts = list.map((edit) => countLines(edit.oldText, edit.newText));
    return { path, added: counts.reduce((sum, item) => sum + item.added, 0), removed: counts.reduce((sum, item) => sum + item.removed, 0) };
  });
}
