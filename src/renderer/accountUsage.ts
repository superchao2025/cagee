// 账号额度的名称、时间文字和刷新，账号页与对话输入框共用。
import { toast } from "./dom";
import { changed, post, refresh } from "./store";

export const usageRefreshing = new Set<string>();

export const windowLabel: Record<string, string> = {
  "5h": "5h",
  "7d": "7d",
  cycle: "周期",
  auto: "内部模型",
  api: "其他模型",
};

export function usageAgo(usageAt: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - usageAt) / 60_000));
  return minutes < 1 ? "刚刚更新" : `${minutes} 分钟前更新`;
}

function stampOf(raw?: string | number | null): number | undefined {
  if (raw == null || raw === "") return undefined;
  const stamp = typeof raw === "number" ? (raw < 1e12 ? raw * 1000 : raw) : Date.parse(String(raw));
  return Number.isNaN(stamp) ? undefined : stamp;
}

export function resetLabel(raw?: string | number | null): string {
  const stamp = stampOf(raw);
  if (stamp == null) return "";
  const minutes = Math.max(0, Math.round((stamp - Date.now()) / 60_000));
  if (minutes <= 0) return "即将重置";
  if (minutes < 60) return `${minutes} 分钟后`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 48) return rest ? `${hours} 小时 ${rest} 分钟后` : `${hours} 小时后`;
  return `${Math.floor(hours / 24)} 天后`;
}

/** manual 表示用户主动点了刷新，赠送的重置次数也会尽早重查。 */
export function refreshAccountUsage(id: string, manual = false): void {
  if (usageRefreshing.has(id)) return;
  usageRefreshing.add(id);
  changed();
  void post("/accounts/usage", { id, manual })
    .catch((err: Error) => toast(err.message))
    .finally(() => {
      usageRefreshing.delete(id);
      void refresh();
    });
}
