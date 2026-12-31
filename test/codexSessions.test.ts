import { describe, expect, it } from "vitest";
import { parseCodexSessionMeta, pickCodexThread } from "../src/core/codexSessions";

const meta = (id: string, cwd: string, timestamp: string, parent?: string) =>
  JSON.stringify({
    timestamp,
    payload: { id, session_id: id, cwd, timestamp, ...(parent ? { parent_thread_id: parent } : {}) },
  });

describe("Codex 会话关联", () => {
  it("从 rollout 首行读出 thread ID、目录和开始时间", () => {
    expect(parseCodexSessionMeta(meta("01a2a357-e162-7313-b485-6299f602c943", "/work/demoo", "2026-12-23T14:39:35.272Z"))).toEqual({
      id: "01a2a357-e162-7313-b485-6299f602c943",
      cwd: "/work/demoo",
      startedAt: Date.parse("2026-12-23T14:39:35.272Z"),
    });
  });

  it("按创建时间找回原会话，忽略子线程和后来误开的新会话", () => {
    const createdAt = Date.parse("2026-12-23T14:39:32.364Z");
    const threads = [
      parseCodexSessionMeta(meta("original", "/work/demoo", "2026-12-23T14:39:35.272Z"))!,
      parseCodexSessionMeta(meta("guardian", "/work/demoo", "2026-12-23T14:43:41.460Z", "original"))!,
      parseCodexSessionMeta(meta("restart-new", "/work/demoo", "2026-12-24T01:45:32.000Z"))!,
      parseCodexSessionMeta(meta("other-project", "/work/other", "2026-12-23T14:39:36.000Z"))!,
    ];
    expect(pickCodexThread(threads, "/work/demoo", createdAt)).toBe("original");
  });
});
