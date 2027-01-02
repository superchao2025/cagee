// 对话页怎么展示工具调用：一段连续活动并成一行汇总，子代理单独成行。界面和测试共用，不碰 DOM。
import type { ChatEntry, ChatItem } from "./chats";
import { CHANGE_KINDS, toolChanges } from "./chatChanges";

export type ChatTool = Extract<ChatItem, { type: "tool" }>;

export type ChatBlock =
  | { type: "item"; seq: number; item: Exclude<ChatItem, ChatTool> }
  /** 工具调用和思考过程。 */
  | { type: "activity"; seq: number; entries: ChatEntry[] }
  /** entries 是这个子代理（含它再派出的子代理）的步骤。 */
  | { type: "subagent"; seq: number; item: ChatTool; entries: ChatEntry[] };

type SubagentBlock = Extract<ChatBlock, { type: "subagent" }>;

const LIVE_COMMANDS = 3;

const isTool = (item: ChatItem): item is ChatTool => item.type === "tool";

export const startsTurn = (item: ChatItem): boolean => item.type === "user" || (item.type === "notice" && (!!item.takeover || !!item.compact));

export const isRunning = (item: ChatItem): boolean => isTool(item) && (item.status === "pending" || item.status === "in_progress");

export function chatBlocks(entries: ChatEntry[]): ChatBlock[] {
  // 调度调用只在同一轮确实有子代理时隐藏，否则它是唯一能看到的记录。
  let turn = 0;
  const turns = entries.map(({ item }) => (startsTurn(item) ? ++turn : turn));
  const delegated = new Set(turns.filter((_, index) => isTool(entries[index]!.item) && (entries[index]!.item as ChatTool).subagent));

  const blocks: ChatBlock[] = [];
  const owners = new Map<string, SubagentBlock>();
  let group: Extract<ChatBlock, { type: "activity" }> | undefined;
  entries.forEach((entry, index) => {
    const { seq, item } = entry;
    if (isTool(item)) {
      const owner = item.parent ? owners.get(item.parent) : undefined;
      if (owner) {
        owner.entries.push(entry);
        if (item.subagent) owners.set(item.toolCallId, owner);
        return;
      }
      if (item.control && delegated.has(turns[index]!)) return;
      if (item.subagent) {
        const block: SubagentBlock = { type: "subagent", seq, item, entries: [] };
        owners.set(item.toolCallId, block);
        blocks.push(block);
        group = undefined;
        return;
      }
    }
    if (item.type !== "tool" && item.type !== "thought") {
      group = undefined;
      blocks.push({ type: "item", seq, item });
      return;
    }
    const first = group?.entries[0]!.item;
    if (!group || first!.agent !== item.agent || first!.cli !== item.cli) {
      group = { type: "activity", seq, entries: [] };
      blocks.push(group);
    }
    group.entries.push(entry);
  });
  return blocks;
}

const basename = (file: string) => file.slice(file.lastIndexOf("/") + 1) || file;

const diffsOf = (item: ChatTool) => item.content.flatMap((part) => (part.type === "diff" ? [part] : []));

function changedPaths(item: ChatTool): string[] {
  const diffs = diffsOf(item);
  if (diffs.length) return [...new Set(diffs.map((diff) => diff.path))];
  return CHANGE_KINDS.includes(item.kind) ? item.locations : [];
}

const isChange = (item: ChatTool) => CHANGE_KINDS.includes(item.kind) || diffsOf(item).length > 0;

const isNewFile = (item: ChatTool) => item.kind !== "delete" && diffsOf(item)[0]?.oldText === "";

export function commandText(item: ChatTool): string {
  // rawInput 里没有 command 字段时，input 是整段 JSON，改用标题。
  const input = item.input?.startsWith("{") ? "" : item.input;
  return (input || item.title).replace(/^`([\s\S]*)`$/, "$1");
}

const commandLine = (item: ChatTool) => commandText(item).split("\n")[0]!;

export const subagentName = (item: ChatTool): string => item.description ?? item.title.replace(/^Task: /, "");

/** 一个步骤的动词和对象；认不出来的调用只有标题。 */
export function stepLabel(item: ChatTool): { verb: string; object: string } {
  if (item.subagent) return { verb: "", object: `子代理 ${subagentName(item)}` };
  if (item.kind === "execute") return { verb: "执行", object: commandLine(item) };
  const files = changedPaths(item);
  if (files.length) {
    const verb = item.kind === "delete" ? "删除" : item.kind === "move" ? "移动" : isNewFile(item) ? "新建" : "修改";
    return { verb, object: files.map(basename).join("、") };
  }
  if (item.kind === "read" && item.locations[0]) return { verb: "浏览", object: basename(item.locations[0]) };
  return { verb: "", object: item.title };
}

export interface ActivitySummary {
  text: string;
  added: number;
  removed: number;
}

interface Part {
  verb: string;
  object: string;
}

function parts(tools: ChatTool[]): Part[] {
  const single = tools.length === 1 ? tools[0]! : undefined;
  const changes = tools.filter(isChange);
  const changed = new Set(changes.flatMap((item) => (changedPaths(item).length ? changedPaths(item) : [item.toolCallId])));
  const rest = tools.filter((item) => !isChange(item));
  const of = (kind: string) => rest.filter((item) => item.kind === kind);
  const reads = new Set(of("read").map((item) => item.locations[0] ?? item.toolCallId));
  const searches = of("search").length;
  const fetches = of("fetch").length;
  const commands = of("execute").length;
  const others = rest.length - of("read").length - searches - fetches - commands;

  const result: Part[] = [];
  if (changed.size) {
    const paths = changes.flatMap(changedPaths);
    const verb = changes.every((item) => item.kind === "delete") ? "删除" : changed.size === 1 && isNewFile(changes[0]!) ? "新建" : "修改";
    result.push({ verb, object: changed.size === 1 && paths[0] ? basename(paths[0]) : `${changed.size} 个文件` });
  }
  if (reads.size) {
    const file = !changed.size && reads.size === 1 ? of("read")[0]!.locations[0] : undefined;
    result.push({ verb: "浏览", object: file ? basename(file) : `${reads.size} 个文件` });
  }
  if (searches) result.push({ verb: "搜索", object: `${searches} 次` });
  if (fetches) result.push({ verb: "访问", object: `${fetches} 个网页` });
  if (others) result.push({ verb: "调用", object: `${others} 次工具` });
  if (commands) result.push({ verb: "执行", object: single ? (single.description ?? commandLine(single)) : `${commands} 条命令` });
  return result;
}

/** 汇总行。active 时用进行时，并且不显示行数。 */
export function activitySummary(items: ChatItem[], active: boolean): ActivitySummary {
  const tools = items.filter(isTool);
  if (!tools.length) return { text: active ? "正在思考" : "思考过程", added: 0, removed: 0 };
  const [first, ...others] = parts(tools) as [Part, ...Part[]];
  // 整组命令都没跑完时，不能说“执行了”。
  const unfinished = !active && tools.every((item) => item.kind === "execute" && isRunning(item));
  const head = unfinished
    ? `${tools.every((item) => item.status === "pending") ? "已跳过" : "已中断"} ${first.object}`
    : active
      ? `正在${first.verb} ${first.object}`
      : `${first.verb}了 ${first.object}`;
  const files = active ? [] : toolChanges(tools);
  return {
    text: [head, ...others.map((part) => `${part.verb} ${part.object}`)].join("，"),
    added: files.reduce((sum, file) => sum + (file.added ?? 0), 0),
    removed: files.reduce((sum, file) => sum + (file.removed ?? 0), 0),
  };
}

const liveStep = (item: ChatItem): string => {
  if (!isTool(item)) return "思考中";
  if (item.kind === "execute") return commandLine(item);
  const { verb, object } = stepLabel(item);
  return verb ? `${verb} ${object}` : object;
};

/** 进行中时汇总行下面显示什么：并行的命令各占一行，否则只显示当前这一步。 */
export function liveLines(items: ChatItem[]): { lines: string[]; more: number } {
  const running = items.filter(isRunning) as ChatTool[];
  const commands = running.filter((item) => item.kind === "execute");
  if (commands.length > 1) return { lines: commands.slice(0, LIVE_COMMANDS).map(commandLine), more: Math.max(commands.length - LIVE_COMMANDS, 0) };
  const current = running.at(-1) ?? items.at(-1);
  return { lines: current ? [liveStep(current)] : [], more: 0 };
}

/** 展开后一行右侧的状态；正常完成时没有。 */
export function stepState(item: ChatTool, turnLive: boolean): string | undefined {
  if (item.subagent?.cancelled) return "已中断";
  if (item.background) return "后台";
  if (isRunning(item)) return turnLive ? undefined : "已中断";
  if (item.exitCode) return `退出码 ${item.exitCode}`;
  return item.status === "failed" ? "失败" : undefined;
}

/** 子代理那一行的第二段：进行中是当前动作，完成后是它自己的汇总。 */
export function subagentDetail(item: ChatTool, entries: ChatEntry[], active: boolean): string {
  const steps = entries.map((entry) => entry.item);
  if (active) {
    const current = steps.findLast(isRunning) ?? steps.at(-1);
    if (!current || !isTool(current)) return "正在处理";
    const { verb, object } = stepLabel(current);
    return verb ? `正在${verb} ${object}` : object;
  }
  if (steps.length) return activitySummary(steps, false).text;
  return stepState(item, false) ?? "已完成";
}
