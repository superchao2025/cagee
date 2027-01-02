import { describe, expect, it } from "vitest";
import { groupByWeek, weekLabel } from "../src/core/weeks";

const at = (year: number, month: number, day: number, hour = 12): number => new Date(year, month - 1, day, hour).getTime();
// 2027-01-02 是周六，本周从 2026-12-28（周一）开始。
const now = at(2027, 1, 2);

describe("按周分隔", () => {
  it("跨年的本周和上周", () => {
    expect(weekLabel(at(2026, 12, 28, 0), now)).toBe("本周");
    expect(weekLabel(at(2026, 12, 27, 23), now)).toBe("上周");
    expect(weekLabel(at(2026, 12, 21, 0), now)).toBe("上周");
  });

  it("更早的按日期区间，跨年时带年份", () => {
    expect(weekLabel(at(2026, 12, 20), now)).toBe("2026年12月14日 – 12月20日");
    expect(weekLabel(at(2026, 3, 4), at(2026, 5, 1))).toBe("3月2日 – 3月8日");
  });

  it("新的在前并合并同一周", () => {
    const groups = groupByWeek([{ time: at(2026, 12, 22) }, { time: at(2027, 1, 1) }, { time: at(2026, 12, 29) }], now);
    expect(groups.map((group) => [group.label, group.items.length])).toEqual([
      ["本周", 2],
      ["上周", 1],
    ]);
  });
});
