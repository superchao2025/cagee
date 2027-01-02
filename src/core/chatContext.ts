// 对话的上下文占用和压缩命令。界面和主进程共用。
import type { Agent } from "./gateway/agents";

export interface ContextUsage {
  used: number;
  size: number;
}

/** 记在会话上，重新打开对话时还能看到。 */
export interface ChatContext {
  usage?: ContextUsage;
  /** 工具用来压缩上下文的斜杠命令，不带斜杠。 */
  compact?: string;
}

const COMPACT_COMMANDS = ["compact", "compress"];

/** 占用到这个比例时，在圆环旁直接给出压缩入口。 */
export const CONTEXT_HIGH = 70;

export function compactCommand(commands: { name: string }[]): string | undefined {
  return COMPACT_COMMANDS.find((name) => commands.some((item) => item.name.replace(/^\//, "") === name));
}

/** 还没收到命令列表时按工具推断；Claude 和 Codex 的适配器都带 /compact。 */
export const defaultCompact = (agent: Agent): string | undefined => (agent === "claude" || agent === "codex" ? "compact" : undefined);

export const contextPercent = (usage: ContextUsage): number => Math.min(100, Math.round((usage.used / usage.size) * 100));

export function tokenLabel(count: number): string {
  if (count >= 1_000_000) return `${+(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${Math.round(count / 1_000)}K`;
  return String(Math.round(count));
}

export function parseChatContext(value: unknown): ChatContext | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { usage, compact } = value as { usage?: Partial<ContextUsage>; compact?: unknown };
  const valid = !!usage && Number.isFinite(usage.used) && Number.isFinite(usage.size) && usage.size! > 0 && usage.used! >= 0;
  return {
    ...(valid ? { usage: { used: usage.used!, size: usage.size! } } : {}),
    ...(typeof compact === "string" && COMPACT_COMMANDS.includes(compact) ? { compact } : {}),
  };
}

/** Grok 不发 usage_update，用量在 _x.ai/session/info 的结果里。还没跑过模型时 used 为 0，当作没有数据。 */
export function grokContext(reply: unknown): ContextUsage | undefined {
  type Info = { context?: { used?: number; total?: number } | null } | null | undefined;
  const outer = reply as (Info & { result?: Info }) | null | undefined;
  const context = (outer?.result ?? outer)?.context;
  const usage = parseChatContext({ usage: { used: context?.used, size: context?.total } })?.usage;
  return usage?.used ? usage : undefined;
}

/** 不知道压缩后用量时的提示。 */
export const COMPACTED = "上下文已压缩。";

/** 压缩结束后留在对话里的一句话。工具没有上报新用量时不写数字。 */
export function compactedText(before: ContextUsage | undefined, after: ContextUsage | undefined): string {
  if (!after?.size || !after.used) return COMPACTED;
  const now = `${contextPercent(after)}%`;
  return before?.size && before.used > after.used ? `上下文已压缩，占用从 ${contextPercent(before)}% 降到 ${now}。` : `上下文已压缩，当前占用 ${now}。`;
}
