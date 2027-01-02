// 修改已发出的消息：哪些工具能把对话退回到某条消息之前，以及本地历史和工具重放的历史怎么对上。
// 界面和主进程共用，不碰 DOM 和 Node。
import { startsTurn } from "./chatGroups";
import { CODEX_PLAN } from "./chatPlan";
import type { ChatItem, ChatOrigin } from "./chats";

/**
 * fork：Claude Code 和 Codex 的适配器在 ACP v1 上支持从某条消息之前分出新会话（session/fork + cursorId）。
 * rewind：Grok 支持原地回退（_x.ai/rewind/*）。
 * Cursor CLI 的 ACP 两者都没有。
 */
export function rewindSupport(origin: ChatOrigin): "fork" | "rewind" | undefined {
  if (origin.agent === "claude" || origin.agent === "codex") return "fork";
  return origin.agent === "cursor" && origin.cli === "grok" ? "rewind" : undefined;
}

export const HANDOFF_MARK = "[Cagemate 交接]";
export const HANDOFF_END = "接下来是用户的新消息。";
/** 应用重启后替用户请工具接着做的提示词开头。 */
export const RESUME_MARK = "[Cagemate 续接]";
export const FILES_MARK = "用户附带的文件，请按路径读取：";

export const sameTool = (a: ChatOrigin, b: ChatOrigin): boolean =>
  a.agent === b.agent && (a.agent !== "cursor" || (a.cli ?? "cursor") === (b.cli ?? "cursor"));

/** 工具自己的会话里的一轮。 */
export interface NativeTurn {
  id?: string;
  /** 发给工具的全部文字，含交接内容和附件清单。 */
  text: string;
  images: number;
  /** 这一轮回复的 messageId。 */
  replies: string[];
  /** 这一轮之前的分叉位置。 */
  cursor?: string;
  /** Grok 的回退位置。 */
  promptIndex?: number;
  /** text 只是开头一段。 */
  preview?: boolean;
}

export interface NativeHistory {
  turns: NativeTurn[];
  /** 第一轮之前还有内容。 */
  earlier: boolean;
}

interface RawUpdate {
  sessionUpdate?: string;
  messageId?: string | null;
  content?: { type?: string; text?: string };
  cursorId?: string;
  plan?: { type?: string; planId?: string };
  capabilities?: { fork?: unknown };
  anchor?: { type?: string; messageId?: string; position?: string };
  _meta?: { messageId?: string; promptIndex?: number; hostTurn?: boolean; hideFromScrollback?: boolean; claudeCode?: { parentToolUseId?: string } } | null;
}

/** Claude 把中断标记和压缩摘要也当成用户消息重放。 */
const SYNTHETIC = /^(\[Request interrupted by user|This session is being continued from a previous conversation)/;

/** 收集 session/load 重放的历史。 */
export class ReplayLog {
  private turns: (NativeTurn & { host?: boolean })[] = [];
  private open = false;
  private earlier = false;

  constructor(readonly sessionId: string) {}

  add(sessionId: string, raw: unknown): void {
    if (sessionId !== this.sessionId) return;
    const update = (raw ?? {}) as RawUpdate;
    const meta = update._meta ?? {};
    if (meta.claudeCode?.parentToolUseId) return;
    const last = this.turns.at(-1);
    if (update.sessionUpdate === "user_message_chunk") {
      const id = update.messageId || meta.messageId || undefined;
      let turn = last;
      if (!turn || (id || turn.id ? id !== turn.id : !this.open)) {
        turn = { ...(id ? { id } : {}), text: "", images: 0, replies: [], ...(meta.hostTurn || meta.hideFromScrollback ? { host: true } : {}) };
        this.turns.push(turn);
      }
      if (typeof meta.promptIndex === "number") turn.promptIndex = meta.promptIndex;
      if (update.content?.type === "text") turn.text = turn.text ? `${turn.text}\n${update.content.text ?? ""}` : (update.content.text ?? "");
      else if (update.content?.type === "image") turn.images++;
      this.open = true;
      return;
    }
    if (update.sessionUpdate === "cursor_update") {
      const { anchor, cursorId } = update;
      if (!cursorId || !update.capabilities?.fork || anchor?.type !== "user_message" || anchor.position !== "before") return;
      const turn = this.turns.findLast((item) => item.id === anchor.messageId);
      if (turn) turn.cursor = cursorId;
      return;
    }
    if (!/^(agent_|tool_call|plan)/.test(update.sessionUpdate ?? "")) return;
    this.open = false;
    if (!last) this.earlier = true;
    else {
      // Codex 的计划原来作为回复重放，编号相同。
      const reply = update.sessionUpdate === "agent_message_chunk" ? update.messageId : update.plan?.type === "markdown" ? update.plan.planId : undefined;
      if (reply && !last.replies.includes(reply)) last.replies.push(reply);
    }
  }

  history(): NativeHistory {
    let earlier = this.earlier;
    const turns: NativeTurn[] = [];
    for (const { host, ...turn } of this.turns) {
      if (host || SYNTHETIC.test(turn.text.trimStart())) {
        if (!turns.length) earlier = true;
        continue;
      }
      turns.push(turn);
    }
    return { turns, earlier };
  }
}

export interface GrokPoint {
  prompt_index: number;
  prompt_preview?: string | null;
  messageId?: string | null;
}

/** 以 Grok 给的回退点为准，全文从重放里取。 */
export function grokHistory(points: GrokPoint[], replay: NativeHistory): NativeHistory {
  const turns = points
    .filter((point) => Number.isInteger(point?.prompt_index))
    .sort((a, b) => a.prompt_index - b.prompt_index)
    .map((point): NativeTurn => {
      const seen = replay.turns.find((turn) => (point.messageId && turn.id ? turn.id === point.messageId : turn.promptIndex === point.prompt_index));
      const preview = point.prompt_preview ?? "";
      return {
        ...(point.messageId ? { id: point.messageId } : {}),
        text: seen ? seen.text : preview,
        images: seen ? seen.images : preview ? 0 : 1,
        replies: seen?.replies ?? [],
        promptIndex: point.prompt_index,
        ...(seen ? {} : { preview: true }),
      };
    });
  return { turns, earlier: replay.earlier || (turns[0]?.promptIndex ?? 0) > 0 };
}

interface LocalTurn {
  seq: number;
  end: number;
  text: string;
  takeover: boolean;
  images: boolean;
  files: string[];
  replies: Set<string>;
  /** 没有任何输出就失败或停止了，可能根本没送到工具。 */
  unsent: boolean;
  command: boolean;
}

const CLIPPED = /\n?…（内容过长，已截断）\s*$/;
const squash = (text: string) => text.replace(CLIPPED, "").replace(/\s+/g, "");

function localTurns(items: ChatItem[], origin: ChatOrigin): LocalTurn[] {
  const turns: LocalTurn[] = [];
  items.forEach((item, seq) => {
    if (!sameTool(item, origin) || !startsTurn(item) || (item.type === "notice" && item.compact) || (item.type === "user" && item.executed)) return;
    let end = seq + 1;
    while (end < items.length && !startsTurn(items[end]!) && sameTool(items[end]!, origin)) end++;
    const body = items.slice(seq + 1, end);
    const output = body.some((other) => other.type !== "notice" && other.type !== "changes" && !(other.type === "tool" && other.parent));
    const user = item.type === "user" ? item : undefined;
    turns.push({
      seq,
      end,
      text: squash(user?.text ?? ""),
      takeover: !user,
      images: !!user?.images?.length,
      files: (user?.files ?? []).map((file) => squash(file.agentPath)),
      replies: new Set(
        body.flatMap((other) =>
          other.type === "assistant" && other.messageId
            ? [other.messageId]
            : other.type === "tool" && other.proposal && other.toolCallId.startsWith(CODEX_PLAN)
              ? [other.toolCallId.slice(CODEX_PLAN.length)]
              : [],
        ),
      ),
      unsent: !output && body.some((other) => other.type === "notice"),
      command: !!user?.text.trimStart().startsWith("/"),
    });
  });
  return turns;
}

interface ParsedTurn {
  turn: NativeTurn;
  handoff: boolean;
  takeover: boolean;
  body: string;
  files: string;
}

function parse(turn: NativeTurn): ParsedTurn {
  let rest = turn.text.trim();
  const handoff = rest.startsWith(HANDOFF_MARK);
  let takeover = rest.startsWith("[cage-handoff]") || rest.startsWith(RESUME_MARK);
  if (takeover) rest = "";
  if (handoff) {
    const at = rest.lastIndexOf(HANDOFF_END);
    takeover = at < 0;
    rest = at < 0 ? "" : rest.slice(at + HANDOFF_END.length);
  }
  const at = rest.lastIndexOf(FILES_MARK);
  return { turn, handoff: handoff || takeover, takeover, body: squash(at < 0 ? rest : rest.slice(0, at)), files: at < 0 ? "" : squash(rest.slice(at)) };
}

/** 0 表示对不上。 */
function likeness(local: LocalTurn, native: ParsedTurn): number {
  const shared = local.replies.size > 0 && native.turn.replies.some((id) => local.replies.has(id));
  const bonus = shared ? 4 : 0;
  const { text } = local;
  const { body } = native;
  if (local.takeover) return native.takeover ? 6 + bonus : bonus;
  if (native.takeover) return native.turn.preview ? 2 : bonus;
  if (!text) {
    if (local.files.length) return local.files.some((file) => native.files.includes(file)) ? 6 + bonus : bonus;
    return !body && local.images ? 5 + bonus : bonus;
  }
  if (text === body) return 8 + bonus;
  const short = Math.min(text.length, body.length);
  if (native.turn.preview) return short > 0 && text.startsWith(body.replace(/(…|\.\.\.)$/, "")) ? 6 : 0;
  if (short >= 200 && text.slice(0, 200) === body.slice(0, 200)) return 6 + bonus;
  if (short >= 6 && (body.includes(text) || text.includes(body))) return 4 + bonus;
  return bonus;
}

const ALIGN_LIMIT = 1_500;

/** 按先后顺序把两边的轮次配成总分最高的一组，返回本地轮次下标到原生轮次下标。 */
function align(local: LocalTurn[], native: ParsedTurn[]): Map<number, number> {
  const rows = local.length;
  const cols = native.length;
  // best[i][j]：本地第 i 轮、原生第 j 轮起往后的最高分。
  const best = Array.from({ length: rows + 1 }, () => new Float64Array(cols + 1));
  const step = Array.from({ length: rows + 1 }, () => new Uint8Array(cols + 1));
  // 原生会话可能是后来重开的，它之前的本地轮次跳过不扣分。
  const skipLocal = (i: number, j: number) => (j === 0 || local[i]!.unsent || local[i]!.command ? 0 : -1);
  const skipNative = -1;
  for (let i = rows; i >= 0; i--) {
    for (let j = cols; j >= 0; j--) {
      if (i === rows && j === cols) continue;
      let score = -Infinity;
      let move = 0;
      if (i < rows && j < cols) {
        const like = likeness(local[i]!, native[j]!);
        if (like > 0) {
          score = best[i + 1]![j + 1]! + like - (local[i]!.unsent ? 3 : 0);
          move = 1;
        }
      }
      if (i < rows && best[i + 1]![j]! + skipLocal(i, j) > score) {
        score = best[i + 1]![j]! + skipLocal(i, j);
        move = 2;
      }
      if (j < cols && best[i]![j + 1]! + skipNative > score) {
        score = best[i]![j + 1]! + skipNative;
        move = 3;
      }
      best[i]![j] = score;
      step[i]![j] = move;
    }
  }
  const pairs = new Map<number, number>();
  for (let i = 0, j = 0; i < rows || j < cols; ) {
    const move = step[i]![j];
    if (move === 1) pairs.set(i++, j++);
    else if (move === 2) i++;
    else j++;
  }
  return pairs;
}

export interface RewindPlan {
  /** 退回到这一轮之前；没有表示原生会话里没有要去掉的内容。 */
  cut?: NativeTurn;
  /** 退回后原生会话是空的。 */
  empty: boolean;
  /** 本地历史从这里到被修改的消息之间的内容，要随新消息交接给工具。 */
  from: number;
}

/** 工具自己的会话里有没有第 seq 条开始的这一轮或它之后的续接。 */
export function holdsTurn(items: ChatItem[], seq: number, history: NativeHistory): boolean {
  const target = items[seq];
  if (!target || !history.turns.length) return false;
  const local = localTurns(items, target).slice(-ALIGN_LIMIT);
  const pairs = align(local, history.turns.slice(-ALIGN_LIMIT).map(parse));
  return local.some((turn, index) => turn.seq >= seq && pairs.has(index));
}

const LOST = "在工具的会话记录里找不到这条消息，无法从这里修改";

/** 算出修改第 seq 条消息时原生会话要退回到哪里。对不上就报错，不猜。 */
export function planRewind(items: ChatItem[], seq: number, history: NativeHistory): RewindPlan {
  const target = items[seq];
  if (target?.type !== "user") throw new Error("只能修改自己发出的消息");
  if (target.executed) throw new Error("执行计划的这一轮不能修改");
  const all = localTurns(items, target);
  const local = all.slice(-ALIGN_LIMIT);
  const native = history.turns.slice(-ALIGN_LIMIT).map(parse);
  const index = local.findIndex((turn) => turn.seq === seq);
  if (index < 0) throw new Error("这条消息太早，无法修改");
  const pairs = align(local, native);

  let before = index - 1;
  while (before >= 0 && !pairs.has(before)) before--;
  let after = index + 1;
  while (after < local.length && !pairs.has(after)) after++;
  const previous = before >= 0 ? pairs.get(before)! : -1;
  const following = after < local.length ? pairs.get(after)! : native.length;

  let at = pairs.get(index);
  const matched = at !== undefined;
  if (at === undefined) {
    if (previous < 0 && following < native.length) throw new Error("这条消息早于工具当前的会话记录，无法从这里修改");
    if (previous < 0 && native.length) throw new Error(LOST);
    const gap = local.slice(before + 1, after);
    if (following - previous > 1 || gap.some((turn) => !turn.unsent)) throw new Error(LOST);
    at = following;
  }
  const cut = native[at];
  const empty = at === 0 && !history.earlier && history.turns.length === native.length;
  if (empty) return { ...(cut ? { cut: cut.turn } : {}), empty, from: 0 };

  const start = before >= 0 ? local[before]!.end : 0;
  const between = items.slice(start, seq).filter((item) => item.type === "user" || item.type === "assistant");
  const carried = matched && cut!.handoff;
  const unseen = between.some((item) => !sameTool(item, target)) || (!matched && between.length > 0);
  return { ...(cut ? { cut: cut.turn } : {}), empty, from: carried || unseen ? start : seq };
}
