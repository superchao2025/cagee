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

const resetStamp = (raw: UsageWindow["resetsAt"]): number =>
  typeof raw === "number" ? (raw < 1e12 ? raw * 1000 : raw) : raw ? Date.parse(raw) : Number.NaN;

/** 用完的额度什么时候恢复：几个周期都满了要等最晚的，Cursor 的两套额度恢复一套就行。 */
export function quotaResetAt(windows: readonly UsageWindow[], now: number): number | undefined {
  const split = windows.filter((window) => window.name === "auto" || window.name === "api");
  const pooled = split.length === 2;
  const considered = pooled ? split : windows;
  const spent = considered.filter((window) => (window.used ?? 0) >= 99.5 && !(resetStamp(window.resetsAt) <= now));
  if (!spent.length || (pooled && spent.length < 2)) return undefined;
  const stamps = spent.map((window) => resetStamp(window.resetsAt)).filter((stamp) => stamp > now);
  if (!stamps.length || (!pooled && stamps.length < spent.length)) return undefined;
  return pooled ? Math.min(...stamps) : Math.max(...stamps);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const RESET_TEXT = /limit[^\n]*?resets\s+(?:at\s+)?(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*\(([^)]+)\)/i;

/** 某个时区里这一刻的墙上时间，按 UTC 编码。 */
function wallClock(stamp: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(stamp);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
}

/** 从 Claude 的提示里读出恢复时间，如 “resets 7pm (Asia/Tokyo)”“resets Jan 5, 3:30pm (UTC)”。at 是提示出现的时间。 */
export function resetFromText(text: string, at: number): number | undefined {
  const found = RESET_TEXT.exec(text);
  if (!found) return undefined;
  const [, monthName, day, year, hourText, minuteText, half, zone] = found;
  const hour = Number(hourText);
  const minute = Number(minuteText ?? 0);
  const month = monthName ? MONTHS.indexOf(monthName.toLowerCase()) : -1;
  if (hour < 1 || hour > 12 || minute > 59 || (monthName && month < 0)) return undefined;
  try {
    const now = new Date(wallClock(at, zone!.trim()));
    const hours = (hour % 12) + (half!.toLowerCase() === "pm" ? 12 : 0);
    const stamp = (y: number, m: number, d: number) => {
      const wall = Date.UTC(y, m, d, hours, minute);
      // 算两次，跨夏令时也对。
      const guess = wall - (wallClock(wall, zone!.trim()) - wall);
      return wall - (wallClock(guess, zone!.trim()) - guess);
    };
    const y = now.getUTCFullYear();
    if (month >= 0) {
      if (year) return stamp(Number(year), month, Number(day));
      const same = stamp(y, month, Number(day));
      return same < at - 86_400_000 ? stamp(y + 1, month, Number(day)) : same;
    }
    const today = stamp(y, now.getUTCMonth(), now.getUTCDate());
    return today > at ? today : stamp(y, now.getUTCMonth(), now.getUTCDate() + 1);
  } catch {
    return undefined;
  }
}

const two = (value: number) => String(value).padStart(2, "0");

/** 按本机时区写出恢复时间，如 “今天 18:00”“1月7日 14:00”。 */
export function resetClock(stamp: number, now: number): string {
  // 17:59:59.8 这样的时间按整分钟显示。
  const date = new Date(Math.round(stamp / 60_000) * 60_000);
  const today = new Date(now);
  const dayOf = (value: Date) => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()) / 86_400_000;
  const diff = dayOf(date) - dayOf(today);
  const day = diff === 0 ? "今天" : diff === 1 ? "明天" : diff === -1 ? "昨天" : `${date.getFullYear() === today.getFullYear() ? "" : `${date.getFullYear()}年`}${date.getMonth() + 1}月${date.getDate()}日`;
  return `${day} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

export function resetWait(stamp: number, now: number): string {
  const minutes = Math.ceil((stamp - now) / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} 小时 ${minutes % 60} 分钟` : `${hours} 小时`;
  return hours % 24 ? `${Math.floor(hours / 24)} 天 ${hours % 24} 小时` : `${hours / 24} 天`;
}

export function recoveryText(stamp: number, now: number): string {
  const clock = resetClock(stamp, now);
  const when = /^\d/.test(clock) ? ` ${clock}` : clock;
  return stamp > now ? `额度将在${when} 恢复（还有 ${resetWait(stamp, now)}）` : `额度已于${when} 恢复`;
}
