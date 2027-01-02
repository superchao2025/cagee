// 从虚拟机里的 Codex rollout 记录找回真实 thread ID。Cagemate 自己分配的会话 ID 不能直接拿去 resume。

export interface CodexThreadMeta {
  id: string;
  cwd: string;
  startedAt: number;
  parentThreadId?: string;
}

const MATCH_WINDOW_MS = 30 * 60_000;

export function parseCodexSessionMeta(line: string): CodexThreadMeta | undefined {
  try {
    const data = JSON.parse(line) as { timestamp?: string; payload?: Record<string, unknown> };
    const payload = data.payload ?? {};
    const id = String(payload.id || payload.session_id || "");
    const cwd = String(payload.cwd || "");
    const startedAt = Date.parse(String(payload.timestamp || data.timestamp || ""));
    if (!id || !cwd || !Number.isFinite(startedAt)) return undefined;
    const parent = payload.parent_thread_id;
    return {
      id,
      cwd,
      startedAt,
      ...(typeof parent === "string" && parent ? { parentThreadId: parent } : {}),
    };
  } catch {
    return undefined;
  }
}

/** 同一项目里，选开始时间最接近会话创建时间、且不是子线程的 Codex 会话。 */
export function pickCodexThread(
  threads: CodexThreadMeta[],
  cwd: string,
  createdAt: number,
  windowMs = MATCH_WINDOW_MS,
): string | undefined {
  const candidates = threads
    .filter((thread) => !thread.parentThreadId && thread.cwd === cwd && Math.abs(thread.startedAt - createdAt) <= windowMs)
    .sort((a, b) => Math.abs(a.startedAt - createdAt) - Math.abs(b.startedAt - createdAt));
  return candidates[0]?.id;
}

export const LIST_CODEX_THREADS =
  'find "$HOME/.cage/shared/codex/sessions" -type f -name "rollout-*.jsonl" -print0 2>/dev/null | xargs -0 -r -n 1 head -n 1';
