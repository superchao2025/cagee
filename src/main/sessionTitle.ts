// 从 CLI 写进终端的 OSC 标题判断会话是否正在执行。

const OSC_TITLE = /\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const BUSY_PREFIX = /^(?:[◐◑◒◓]|[\u2800-\u28FF]|[⏳⌛])/u;
const IDLE_PREFIX = /^(?:[✳✱*✅])/u;
const BUSY_WORDS = /\b(?:working|thinking|starting|running shell|planning|queued|reviewing|reconnecting|loading conversation)\b|工作中|正在执行|运行中/i;
const IDLE_WORDS = /\b(?:ready|waiting for you|waiting for confirmation)\b|等待(?:你|确认)|已就绪/i;
const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|.)/g;
const SCREEN_ACTIVE = [
  /Running\s+\d+\s+agents?…/gi,
  /Running in background/gi,
  /Running subagent/gi,
  /Running command/gi,
  /Running:\s+\S/gi,
  /Working…/gi,
  /Working\s+\d+\s+tokens/gi,
  /Working\s+\(/gi,
];
const SCREEN_IDLE = [/agents? completed/gi, /No active tasks/gi, /Worked for\s+/gi];
const FOLLOW_UP = /Add a follow-up|Plan, search, build anything|Ask Codex to do anything|Ask a follow-up question/gi;
const STOP_HINT = /ctrl\+c to stop|to interrupt/gi;

/** 取出一段输出里的 OSC 0/2 标题，按出现顺序。 */
export function oscTitles(data: string): string[] {
  return [...data.matchAll(OSC_TITLE)].map((match) => match[1] ?? "");
}

/** 去掉标题前的状态符号，得到会话摘要。 */
export function cleanTitle(raw: string): string {
  return raw.replace(/^[^\p{L}\p{N}]+/u, "").trim();
}

/**
 * 标题是否表示正在执行。
 * true 忙碌，false 空闲，undefined 表示这条标题看不出状态。
 */
export function titleBusy(raw: string): boolean | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  if (BUSY_PREFIX.test(text) || BUSY_WORDS.test(text)) return true;
  if (IDLE_PREFIX.test(text) || IDLE_WORDS.test(text)) return false;
  return undefined;
}

function lastIndexOf(text: string, pattern: RegExp): number {
  let last = -1;
  for (const match of text.matchAll(pattern)) last = match.index ?? last;
  return last;
}

function visibleText(raw: string): string {
  return raw.replace(ANSI, "").replace(/\r/g, "\n").slice(-2500);
}

/**
 * 主回合结束后标题会变成 Ready，但后台任务仍可能继续。
 * 只看最近一屏可见文字，避免历史里的 Running 一直把会话标成忙碌。
 * 执行中的输入栏会带 ctrl+c to stop 或 to interrupt；它出现在最新一条 follow-up 之后才算当前忙碌。
 */
export function screenBusy(raw: string): boolean {
  const text = visibleText(raw);
  const activeAt = Math.max(-1, ...SCREEN_ACTIVE.map((pattern) => lastIndexOf(text, pattern)));
  const idleAt = Math.max(-1, ...SCREEN_IDLE.map((pattern) => lastIndexOf(text, pattern)));
  if (activeAt > idleAt) return true;
  const followAt = lastIndexOf(text, FOLLOW_UP);
  const stopAt = lastIndexOf(text, STOP_HINT);
  return stopAt >= 0 && stopAt > followAt;
}

/** 当前屏幕停在 follow-up 输入，且没有执行中或后台任务标记。 */
export function screenIdle(raw: string): boolean {
  if (screenBusy(raw)) return false;
  return lastIndexOf(visibleText(raw), FOLLOW_UP) >= 0;
}
