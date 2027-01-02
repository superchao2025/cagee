import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { liveResets } from "../src/core/quota";
import { claudeResets, parseClaudeResets, parseCodexResets } from "../src/guest/resets";
import { tempDir } from "./helpers";

const now = Date.parse("2027-01-02T00:00:00Z");
const later = "2027-01-20T00:00:00+00:00";
const laterMs = Date.parse(later);
const MINUTE = 60_000;

describe("Codex 赠送的重置次数", () => {
  const credit = (extra: Record<string, unknown> = {}) => ({
    id: "c",
    resetType: "codexRateLimits",
    status: "available",
    grantedAt: now / 1000 - 3600,
    expiresAt: laterMs / 1000,
    title: "Full reset (Weekly + 5 hr)",
    description: "Ready to redeem",
    ...extra,
  });

  it("合并同时到期的，先到期的在前，跳过已用和过期的", () => {
    const resets = parseCodexResets(
      {
        rateLimitResetCredits: {
          availableCount: 3,
          credits: [
            credit({ expiresAt: null }),
            credit(),
            credit({ id: "d" }),
            credit({ status: "redeemed" }),
            credit({ expiresAt: now / 1000 - 1 }),
          ],
        },
      },
      now,
    );
    const base = { kind: "full", title: "Full reset (Weekly + 5 hr)", description: "Ready to redeem" };
    expect(resets).toEqual({
      available: 3,
      items: [
        { ...base, count: 2, expiresAt: laterMs },
        { ...base, count: 1, expiresAt: null },
      ],
    });
  });

  it("只有总数时保留总数，没返回这项时算没查到", () => {
    expect(parseCodexResets({ rateLimitResetCredits: { availableCount: 2, credits: null } }, now)).toEqual({ available: 2, items: [] });
    expect(parseCodexResets({ rateLimitResetCredits: null }, now)).toBeUndefined();
    expect(parseCodexResets({}, now)).toBeUndefined();
  });
});

describe("Claude 赠送的重置次数", () => {
  const grant = (extra: Record<string, unknown> = {}) => ({
    id: "g",
    label: "launch",
    resets_left: 1,
    starts_at: "2026-12-20T00:00:00+00:00",
    ends_at: later,
    clears: ["five_hour", "seven_day"],
    paused: false,
    usable_now: true,
    use_requires_limit: false,
    ...extra,
  });
  const body = (...grants: unknown[]) => ({ cedar_ember: { eligible: true, grants } });

  it("按类型归类并累加剩余次数", () => {
    const resets = parseClaudeResets(
      body(
        grant({ resets_left: 2 }),
        grant(),
        grant({ type: "full", gives_back_weekly: true, clears: ["seven_day_overage_included"] }),
        grant({ clears: ["five_hour"], usable_now: false, use_requires_limit: true }),
        grant({ clears: ["seven_day"] }),
        grant({ resets_left: 0 }),
        grant({ paused: true }),
        grant({ starts_at: "2027-01-10T00:00:00Z" }),
        grant({ ends_at: "2027-01-01T00:00:00Z" }),
      ),
      now,
    );
    expect(resets?.available).toBe(6);
    expect(resets?.items.map((item) => [item.kind, item.count, !!item.requiresLimit])).toEqual([
      ["full", 3, false],
      ["fable", 1, false],
      ["session", 1, true],
      ["weekly", 1, false],
    ]);
  });

  it("没有赠送算 0 次，请求不被接受算没查到", () => {
    const denied = (reason: string) => parseClaudeResets({ cedar_ember: { eligible: false, ineligible_reason: reason, grants: [] } }, now);
    expect(denied("no_grant")).toEqual({ available: 0, items: [] });
    expect(denied("surface")).toBeUndefined();
    expect(parseClaudeResets({ cedar_ember: null }, now)).toBeUndefined();
  });

  function setup() {
    const config = path.join(tempDir(), "config");
    fs.mkdirSync(config);
    fs.writeFileSync(path.join(config, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "t", expiresAt: laterMs } }));
    return { CLAUDE_CONFIG_DIR: config };
  }

  it("缓存结果，手动刷新也有间隔，换了身份不沿用", async () => {
    const env = setup();
    const request = vi.fn(async () => Response.json(body(grant())));
    const ask = (at: number, manual = false, identity = "a") =>
      claudeResets(env, identity, { now: at, manual, request: request as unknown as typeof fetch, version: "2.1.355" });
    expect((await ask(now))?.available).toBe(1);
    const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("cedar_ember=1");
    expect((init.headers as Record<string, string>)["User-Agent"]).toBe("claude-cli/2.1.355 (external, cli)");
    expect(fs.readFileSync(path.join(path.dirname(env.CLAUDE_CONFIG_DIR), "resets.json"), "utf8")).not.toContain('"t"');

    await ask(now + 30 * MINUTE);
    await ask(now + 5 * MINUTE, true);
    expect(request).toHaveBeenCalledTimes(1);
    await ask(now + 30 * MINUTE, true);
    expect(request).toHaveBeenCalledTimes(2);

    request.mockImplementation(async () => new Response("", { status: 500 }));
    expect(await ask(now + 31 * MINUTE, false, "b")).toBeUndefined();
  });

  it("被限流后沿用上次结果并暂停查询", async () => {
    const env = setup();
    const request = vi.fn(async () => Response.json(body(grant())));
    const ask = (at: number) =>
      claudeResets(env, "a", { now: at, manual: true, request: request as unknown as typeof fetch, version: "2.1.355" });
    await ask(now);
    request.mockImplementation(async () => new Response("", { status: 429 }));
    expect((await ask(now + 20 * MINUTE))?.available).toBe(1);
    expect((await ask(now + 60 * MINUTE))?.available).toBe(1);
    expect(request).toHaveBeenCalledTimes(2);
  });
});

it("缓存期间过期的重置次数不再计入", () => {
  const items = [
    { kind: "full", count: 2, expiresAt: now - 1 },
    { kind: "full", count: 1, expiresAt: null },
  ];
  expect(liveResets({ available: 4, items }, now)).toEqual({ available: 2, items: [items[1]] });
});
