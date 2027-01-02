import { describe, expect, it } from "vitest";
import { quotaLeft } from "../src/core/quota";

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
