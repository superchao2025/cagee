// 把账号的多个额度周期归成一个“还剩多少”，给环形指示用；也负责剔除已过期的赠送重置。
import type { ResetCredits, UsageWindow } from "./accounts";

/** 单个周期剩余的百分比。过了重置时间的旧数据按没用过算。 */
export function windowLeft(window: UsageWindow, now: number): number {
  const raw = window.resetsAt;
  // 有的工具给秒级时间戳，有的给 ISO 字符串。
  const reset = typeof raw === "number" ? (raw < 1e12 ? raw * 1000 : raw) : raw ? Date.parse(raw) : Number.NaN;
  if (reset <= now) return 100;
  return Math.min(100, Math.max(0, 100 - window.used));
}

/**
 * 取最紧张的周期。Cursor 的自有和其他两套额度用完一套还能用另一套，取剩得多的那套。
 * 判断口径与守护进程认定“额度耗尽”一致。
 */
export function quotaLeft(windows: readonly UsageWindow[], now: number): number | undefined {
  if (!windows.length) return undefined;
  const split = windows.filter((window) => window.name === "auto" || window.name === "api");
  if (split.length === 2) return Math.max(...split.map((window) => windowLeft(window, now)));
  return Math.min(...windows.map((window) => windowLeft(window, now)));
}

/** 扣掉缓存期间已经过期的重置次数。 */
export function liveResets(resets: ResetCredits, now: number): ResetCredits {
  const items = resets.items.filter((item) => item.expiresAt == null || item.expiresAt > now);
  const expired = resets.items.reduce((sum, item) => sum + (items.includes(item) ? 0 : item.count), 0);
  return { available: Math.max(0, resets.available - expired), items };
}
