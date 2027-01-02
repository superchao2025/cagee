// 会话列表按周分隔，周一是一周的第一天。

function weekStart(time: number): Date {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return date;
}

const monthDay = (date: Date): string => `${date.getMonth() + 1}月${date.getDate()}日`;

export function weekLabel(time: number, now: number): string {
  const start = weekStart(time);
  // 夏令时切换的那一周不是整 168 小时，四舍五入。
  const weeks = Math.round((weekStart(now).getTime() - start.getTime()) / (7 * 86_400_000));
  if (weeks <= 0) return "本周";
  if (weeks === 1) return "上周";
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  const year = start.getFullYear() === new Date(now).getFullYear() ? "" : `${start.getFullYear()}年`;
  return `${year}${monthDay(start)} – ${monthDay(end)}`;
}

/** 新的在前，同一周的归到一组。 */
export function groupByWeek<T extends { time: number }>(items: readonly T[], now: number): { label: string; items: T[] }[] {
  const groups: { label: string; items: T[] }[] = [];
  for (const item of [...items].sort((a, b) => b.time - a.time)) {
    const label = weekLabel(item.time, now);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}
