// Claude Code / Codex 的 hook 与 statusline：记录会话 ID、限流与额度。
import { AUTO_RESUME_PROMPT, CONTINUE_PROMPT, HANDOFF_MARKER, QUOTA_RESUME_PROMPT, readJson, withLock, writeJson, type UsageWindow } from "./common";

export interface SessionState {
  sessionId?: string;
  /** 本次运行的首条提示词，作为会话历史的标题。 */
  title?: string;
  /** 本次运行发出过提示词，即会话里有可续接的内容。 */
  prompted?: boolean;
  /** 跨工具交接记录导出失败，工具没有启动。 */
  handoffFailed?: boolean;
  /** 本次交接导出后，接力链记录文件的字节数。 */
  chainBytes?: number;
  rateLimitedAt?: number;
  /** 回复因连接中断而结束的时间；桌面端据此在网络放行后自动续接。 */
  interruptedAt?: number;
  /** 连续中断次数。 */
  interruptions?: number;
  windows?: UsageWindow[];
  observedAt?: number;
}

/** Claude Code 因连接问题结束回合时的报错。限流、鉴权等错误不在其中。 */
const INTERRUPTED =
  /connection (lost|dropped|closed|error|reset)|response stopped arriving|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|socket hang up|fetch failed|request timed out|unable to connect/i;

export function applyHook(state: SessionState, payload: Record<string, any>, now = Date.now()): SessionState {
  const next = { ...state };
  if (payload.session_id || payload.thread_id) next.sessionId = payload.session_id || payload.thread_id;
  const submitted = payload.hook_event_name === "UserPromptSubmit";
  if (submitted) next.prompted = true;
  const automatic =
    payload.prompt === CONTINUE_PROMPT ||
    payload.prompt === QUOTA_RESUME_PROMPT ||
    payload.prompt === AUTO_RESUME_PROMPT ||
    String(payload.prompt ?? "").startsWith(HANDOFF_MARKER);
  if (submitted && !next.title && !automatic) {
    const line = String(payload.prompt ?? "").trim().split("\n")[0];
    if (line) next.title = line.slice(0, 60);
  }
  if (payload.hook_event_name === "StopFailure" && payload.error === "rate_limit") next.rateLimitedAt = now;
  // Stop 在限流后也会触发；这时清掉标记，监督进程就看不到额度耗尽，CLI 被结束后只剩信号退出码。
  else if (payload.hook_event_name === "UserPromptSubmit") delete next.rateLimitedAt;
  applyInterruption(next, payload, now);
  return next;
}

function applyInterruption(state: SessionState, payload: Record<string, any>, now: number): void {
  const event = payload.hook_event_name;
  const reply = String(payload.last_assistant_message ?? "");
  if (event === "StopFailure") {
    if (payload.error === "rate_limit" || !INTERRUPTED.test(`${reply} ${payload.error_details ?? ""}`)) return;
    state.interruptedAt = now;
    state.interruptions = (state.interruptions ?? 0) + 1;
  } else if (event === "UserPromptSubmit") {
    delete state.interruptedAt;
    if (payload.prompt !== AUTO_RESUME_PROMPT) delete state.interruptions;
  } else if (event === "Stop" && reply && !reply.startsWith("API Error")) {
    // 回合正常结束（含后台任务触发的后续回合），不再需要续接。
    delete state.interruptedAt;
    delete state.interruptions;
  }
}

export function statuslineWindows(payload: Record<string, any>): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const [key, name] of [["five_hour", "5h"], ["seven_day", "7d"]]) {
    const item = payload.rate_limits?.[key];
    if (typeof item?.used_percentage === "number") windows.push({ name, used: item.used_percentage, resetsAt: item.resets_at });
  }
  return windows;
}

function update(file: string, change: (state: SessionState) => SessionState): void {
  withLock(file, () => writeJson(file, change(readJson<SessionState>(file, {}))));
}

async function main(): Promise<void> {
  const file = process.env.CAGE_SESSION_FILE;
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  let payload: Record<string, any> = {};
  try {
    payload = JSON.parse(text) as Record<string, any>;
  } catch {
    payload = {};
  }
  if (process.argv[2] === "statusline") {
    const windows = statuslineWindows(payload);
    if (file && windows.length) update(file, (state) => ({ ...state, windows, observedAt: Date.now() }));
    const usage = windows.map((w) => `${w.name} ${Math.round(w.used)}%`).join(" · ");
    console.log(`cagemate ${process.env.CAGE_ACCOUNT_NAME ?? ""} ${usage}`.trim());
    return;
  }
  if (file) update(file, (state) => applyHook(state, payload));
}

if (require.main === module) void main();
