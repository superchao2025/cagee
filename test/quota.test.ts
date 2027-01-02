import { describe, expect, it } from "vitest";
import { quotaLeft, quotaResetAt, recoveryText, resetFromText } from "../src/core/quota";

const now = Date.parse("2027-01-02T00:00:00Z");
const later = "2027-01-03T00:00:00Z";

describe("账号剩余额度", () => {
  it("取最紧张的周期，没有数据时不给值", () => {
    expect(quotaLeft([{ name: "5h", used: 30, resetsAt: later }, { name: "7d", used: 80, resetsAt: later }], now)).toBe(20);
    expect(quotaLeft([], now)).toBeUndefined();
  });

  it("过了重置时间按没用过算，秒级时间戳也认", () => {
    expect(quotaLeft([{ name: "5h", used: 100, resetsAt: now / 1000 - 60 }, { name: "7d", used: 10 }], now)).toBe(90);
  });

  it("Cursor 两套额度取剩得多的", () => {
    expect(quotaLeft([{ name: "auto", used: 100, resetsAt: later }, { name: "api", used: 40, resetsAt: later }], now)).toBe(60);
  });
});

describe("额度恢复时间", () => {
  it("几个周期都满时等最晚的，两套额度等最早的", () => {
    const hour = now + 3_600_000;
    const day = Date.parse(later);
    expect(quotaResetAt([{ name: "5h", used: 100, resetsAt: hour / 1000 }, { name: "7d", used: 30, resetsAt: later }], now)).toBe(hour);
    expect(quotaResetAt([{ name: "5h", used: 100, resetsAt: hour }, { name: "7d", used: 100, resetsAt: later }], now)).toBe(day);
    expect(quotaResetAt([{ name: "auto", used: 100, resetsAt: hour }, { name: "api", used: 100, resetsAt: later }], now)).toBe(hour);
    expect(quotaResetAt([{ name: "auto", used: 100, resetsAt: hour }, { name: "api", used: 10, resetsAt: later }], now)).toBeUndefined();
    expect(quotaResetAt([{ name: "5h", used: 100, resetsAt: now - 1 }], now)).toBeUndefined();
  });

  it("从 Claude 的提示里读出时间", () => {
    const at = Date.parse("2027-01-02T05:54:00Z");
    expect(resetFromText("You've hit your 5-hour limit · resets 7pm (Asia/Tokyo)", at)).toBe(Date.parse("2027-01-02T10:00:00Z"));
    expect(resetFromText("You've hit your limit · resets 1:30am (Asia/Tokyo)", at)).toBe(Date.parse("2027-01-02T16:30:00Z"));
    expect(resetFromText("You've hit your weekly limit · resets Jan 7, 3pm (Asia/Tokyo)", at)).toBe(Date.parse("2027-01-07T06:00:00Z"));
    expect(resetFromText("limit · resets Jan 2 at 12pm (UTC)", Date.parse("2026-12-30T00:00:00Z"))).toBe(Date.parse("2027-01-02T12:00:00Z"));
    expect(resetFromText("limit · resets 7pm (Nowhere/City)", at)).toBeUndefined();
    expect(resetFromText("API Error", at)).toBeUndefined();
  });

  it("写出恢复时刻和剩余时间", () => {
    const base = new Date(2027, 0, 2, 16, 50).getTime();
    expect(recoveryText(new Date(2027, 0, 2, 18, 0).getTime() - 300, base)).toBe("额度将在今天 18:00 恢复（还有 1 小时 10 分钟）");
    expect(recoveryText(new Date(2027, 0, 7, 14, 0).getTime(), base)).toBe("额度将在 1月7日 14:00 恢复（还有 4 天 21 小时）");
    expect(recoveryText(base - 60_000, base)).toBe("额度已于今天 16:49 恢复");
  });
});
