import { describe, expect, it } from "vitest";
import { hostUrlForGuestLink, isLoopbackUrl } from "../src/core/hostLink";

describe("本机打开终端链接", () => {
  it("识别回环地址", () => {
    expect(isLoopbackUrl("http://127.0.0.1:8000/")).toBe(true);
    expect(isLoopbackUrl("http://localhost:8000/app")).toBe(true);
    expect(isLoopbackUrl("https://example.com/")).toBe(false);
  });

  it("回环地址改写成映射后的本机端口，并保留路径", () => {
    expect(
      hostUrlForGuestLink("http://127.0.0.1:8000/gomoku-after.png", [{ guest: 8000, host: 18000, state: "mapped" }], true),
    ).toBe("http://127.0.0.1:18000/gomoku-after.png");
    expect(hostUrlForGuestLink("http://localhost:8000/", [{ guest: 8000, host: 28000, state: "mapped" }], true)).toBe(
      "http://127.0.0.1:28000/",
    );
  });

  it("外部链接保持原样", () => {
    expect(hostUrlForGuestLink("https://example.com/a", [], true)).toBe("https://example.com/a");
  });

  it("未映射或关闭端口映射时拒绝打开回环地址", () => {
    expect(() => hostUrlForGuestLink("http://127.0.0.1:8000/", [], true)).toThrow(/尚未映射/);
    expect(() => hostUrlForGuestLink("http://127.0.0.1:8000/", [{ guest: 8000, host: 18000, state: "mapped" }], false)).toThrow(
      /端口映射已关闭/,
    );
  });
});
