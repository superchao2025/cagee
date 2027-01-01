// 按终端此刻显示的标题和屏幕判断会话是否正在执行。

const BUSY_PREFIX = /^(?:[◐◑◒◓]|[\u2800-\u28FF]|[⏳⌛])/u;
const IDLE_PREFIX = /^(?:[✳✱*✅])/u;
/** 状态词要单独成段才算，会话摘要里提到“正在执行”之类不算。 */
const BUSY_STATUS = /^(?:working|thinking|starting|running shell|planning|queued|reviewing|reconnecting|loading conversation|工作中|正在执行|运行中)[\s.…]*$/i;
const IDLE_STATUS = /^(?:ready|waiting for you|waiting for confirmation|等待你|等待确认|已就绪)[\s.…]*$/i;

/** 最下面这些行是状态行和输入框；再往上是对话内容，里面出现的提示文字不算。 */
const LIVE_LINES = 12;
/** 只在回合进行时显示：Claude Code、Codex 的 esc to interrupt，Cursor 的 ctrl+c to stop，Grok 状态行的 [stop]。 */
const TURN_HINT = /\b(?:esc|ctrl\+c) to (?:interrupt|stop)\b|\[stop\]/i;
/** Cursor 主回合结束后后台任务仍可能在跑。 */
const BACKGROUND_ACTIVE = [
  /Running\s+\d+\s+agents?…/gi,
  /Running in background/gi,
  /Running subagent/gi,
  /Running command/gi,
  /Running:\s+\S/gi,
  /Working…/gi,
  /Working\s+\d+\s+tokens/gi,
];
const BACKGROUND_DONE = [/agents? completed/gi, /No active tasks/gi, /Worked for\s+/gi];

/** 去掉标题前的状态符号，得到会话摘要。 */
export function cleanTitle(raw: string): string {
  return raw.replace(/^[^\p{L}\p{N}]+/u, "").trim();
}

const TOOL_TITLE = /^(?:claude(?: code)?|cursor(?: agent)?|codex|grok(?: build)?)$/i;
const TITLE_SPLIT = /\s+[-|·]\s+/;

function statusPart(part: string): boolean {
  return BUSY_PREFIX.test(part) || IDLE_PREFIX.test(part) || BUSY_STATUS.test(part) || IDLE_STATUS.test(part);
}

/**
 * 可以写入会话记录的名称。
 * 去掉状态后缀和项目目录名；只剩工具名或空串时不保存，避免盖掉已有名称。
 */
export function storableTitle(raw: string, cwd = ""): string {
  const cleaned = cleanTitle(raw);
  if (!cleaned || /action required/i.test(cleaned)) return "";
  const project = cwd.replace(/\/+$/, "").split("/").pop() ?? "";
  const parts = cleaned.split(TITLE_SPLIT).map((part) => part.trim()).filter(Boolean);
  while (parts.length) {
    const last = parts[parts.length - 1]!;
    if (statusPart(last) || (project && last === project)) parts.pop();
    else break;
  }
  const title = parts.join(" · ").trim().slice(0, 80);
  if (!title || TOOL_TITLE.test(title) || statusPart(title) || (project && title === project)) return "";
  return title;
}

/**
 * 标题是否表示正在执行。
 * true 忙碌，false 空闲，undefined 表示这条标题看不出状态。
 */
export function titleBusy(raw: string): boolean | undefined {
  for (const part of raw.trim().split(/\s+[-|·]\s+/)) {
    if (BUSY_PREFIX.test(part) || BUSY_STATUS.test(part)) return true;
    if (IDLE_PREFIX.test(part) || IDLE_STATUS.test(part)) return false;
  }
  return undefined;
}

function lastIndexOf(text: string, patterns: RegExp[]): number {
  let last = -1;
  for (const pattern of patterns) for (const match of text.matchAll(pattern)) last = Math.max(last, match.index);
  return last;
}

/** lines 是屏幕上的非空行；background 时后台任务也算执行中。 */
export function screenBusy(lines: string[], background = false): boolean {
  const text = lines.slice(-LIVE_LINES).join("\n");
  if (TURN_HINT.test(text)) return true;
  return background && lastIndexOf(text, BACKGROUND_ACTIVE) > lastIndexOf(text, BACKGROUND_DONE);
}

/**
 * 只看当前画面上有没有正在执行的证据，没有就是空闲，不沿用上一次的状态。
 * Codex 空闲时标题只剩项目名，没有空闲标记。
 */
export function sessionWorking(agent: string, title: string, lines: string[]): boolean {
  const titled = titleBusy(title);
  if (titled) return true;
  // Claude Code 空闲时标题有明确标记，以它为准。
  if (agent === "claude" && titled === false) return false;
  return screenBusy(lines, agent === "cursor");
}
