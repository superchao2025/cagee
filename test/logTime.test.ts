import { describe, expect, it } from "vitest";
import { formatLogLine, formatLogTime } from "../src/core/logTime";

describe("日志时间", () => {
  it("按当前时区格式化", () => {
    const date = new Date("2026-12-24T14:16:01.820Z");
    const pad = (value: number, width = 2) => String(value).padStart(width, "0");
    expect(formatLogTime(date)).toBe(
      `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
        ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`,
    );
    expect(formatLogTime(date)).not.toContain("T");
    expect(formatLogTime(date)).not.toContain("Z");
  });

  it("把 UTC 日志行转成当前时区", () => {
    const stamp = "2026-12-24T14:16:01.820Z";
    expect(formatLogLine(`${stamp} [ready] 网络已放行`)).toBe(`${formatLogTime(new Date(stamp))} [ready] 网络已放行`);
  });

  it("已经格式化的日志行保持原样", () => {
    const line = "2026-12-24 22:16:01.820 [ready] 网络已放行";
    expect(formatLogLine(line)).toBe(line);
  });
});
