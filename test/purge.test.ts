import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SessionStore } from "../src/core/sessions";
import { purgeSessions } from "../src/guest/purge";
import { tempDir } from "./helpers";

function write(file: string, text = "x"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function layout() {
  const home = tempDir("purge-home-");
  const cage = path.join(home, ".cage");
  return { home, cage };
}

describe("彻底删除会话文件", () => {
  it("只删目标 Claude 会话，保留项目记忆和其他会话", () => {
    const { home, cage } = layout();
    const keep = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const drop = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const project = path.join(cage, "shared", "claude", "projects", "-tmp-ws");
    write(path.join(project, `${drop}.jsonl`), "drop");
    write(path.join(project, drop, "tool-results", "a.txt"), "drop");
    write(path.join(project, `${keep}.jsonl`), "keep");
    write(path.join(project, "memory", "MEMORY.md"), "memory");
    write(path.join(cage, "shared", "claude", "file-history", drop, "v1"), "drop");
    write(path.join(cage, "shared", "claude", "file-history", keep, "v1"), "keep");
    write(path.join(cage, "shared", "claude", "todos", `${drop}.json`), "drop");
    write(path.join(cage, "shared", "claude", "todos", `${keep}.json`), "keep");
    write(
      path.join(cage, "accounts", "claude", "acct", "config", "history.jsonl"),
      `${JSON.stringify({ sessionId: drop, display: "gone" })}\n${JSON.stringify({ sessionId: keep, display: "stay" })}\n`,
    );
    write(path.join(cage, "runs", "11111111-1111-1111-1111-111111111111.json"), JSON.stringify({ sessionId: drop }));
    write(path.join(cage, "shared", "handoff", `${drop}.md`), "chain");
    write(path.join(cage, "shared", "handoff", `${drop}.${drop}.md`), "view");

    const result = purgeSessions(
      {
        sessions: [{ id: drop, agent: "claude", chainId: drop, lastRunId: "11111111-1111-1111-1111-111111111111" }],
        keep: [{ id: keep, agent: "claude", chainId: keep }],
      },
      { home, cageRoot: cage },
    );

    expect(result.results).toEqual([{ id: drop, ok: true }]);
    expect(fs.existsSync(path.join(project, `${drop}.jsonl`))).toBe(false);
    expect(fs.existsSync(path.join(project, drop))).toBe(false);
    expect(fs.readFileSync(path.join(project, `${keep}.jsonl`), "utf8")).toBe("keep");
    expect(fs.readFileSync(path.join(project, "memory", "MEMORY.md"), "utf8")).toBe("memory");
    expect(fs.existsSync(path.join(cage, "shared", "claude", "file-history", drop))).toBe(false);
    expect(fs.existsSync(path.join(cage, "shared", "claude", "todos", `${keep}.json`))).toBe(true);
    expect(fs.readFileSync(path.join(cage, "accounts", "claude", "acct", "config", "history.jsonl"), "utf8")).toContain(keep);
    expect(fs.readFileSync(path.join(cage, "accounts", "claude", "acct", "config", "history.jsonl"), "utf8")).not.toContain(drop);
    expect(fs.existsSync(path.join(cage, "runs", "11111111-1111-1111-1111-111111111111.json"))).toBe(false);
    expect(fs.existsSync(path.join(cage, "shared", "handoff", `${drop}.md`))).toBe(false);
  });

  it("删除 Cursor 会话及其子代理，不碰其他会话", () => {
    const { home, cage } = layout();
    const drop = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const sub = "dddddddd-dddd-dddd-dddd-dddddddddddd";
    const keep = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
    write(path.join(cage, "shared", "cursor", "chats", "hash", drop, "store.db"), "drop");
    write(path.join(cage, "shared", "cursor", "chats", "hash", sub, "store.db"), "sub");
    write(path.join(cage, "shared", "cursor", "chats", "hash", keep, "store.db"), "keep");
    write(path.join(home, ".cursor", "projects", "ws", "agent-transcripts", drop, `${drop}.jsonl`), "drop");
    write(path.join(home, ".cursor", "projects", "ws", "agent-transcripts", drop, "subagents", `${sub}.jsonl`), "sub");
    write(path.join(home, ".cursor", "projects", "ws", "agent-transcripts", sub, "compaction", "INDEX.md"), "sub");
    write(path.join(home, ".cursor", "projects", "ws", "agent-transcripts", keep, `${keep}.jsonl`), "keep");

    const result = purgeSessions(
      { sessions: [{ id: drop, agent: "cursor", cli: "cursor" }], keep: [{ id: keep, agent: "cursor" }] },
      { home, cageRoot: cage },
    );

    expect(result.results[0]?.ok).toBe(true);
    expect(fs.existsSync(path.join(cage, "shared", "cursor", "chats", "hash", drop))).toBe(false);
    expect(fs.existsSync(path.join(cage, "shared", "cursor", "chats", "hash", sub))).toBe(false);
    expect(fs.existsSync(path.join(cage, "shared", "cursor", "chats", "hash", keep))).toBe(true);
    expect(fs.existsSync(path.join(home, ".cursor", "projects", "ws", "agent-transcripts", drop))).toBe(false);
    expect(fs.existsSync(path.join(home, ".cursor", "projects", "ws", "agent-transcripts", keep))).toBe(true);
  });

  it("通过 Grok 删除共享存储里的会话", () => {
    const { home, cage } = layout();
    const id = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const store = path.join(cage, "shared", "cursor", "grok-host");
    const grokHome = path.join(cage, "accounts", "cursor", "a1", "grok");
    write(path.join(store, "sessions", id, "meta"), "x");
    fs.mkdirSync(grokHome, { recursive: true });
    fs.symlinkSync(store, path.join(grokHome, "agent-host"));
    const binary = path.join(home, ".grok", "bin", "agent-host");
    write(binary, "#!/bin/sh\n");
    fs.chmodSync(binary, 0o755);
    const calls: unknown[] = [];
    purgeSessions(
      { sessions: [{ id, agent: "cursor", cli: "grok", accountId: "a1" }], keep: [] },
      { home, cageRoot: cage, runCli: (_file, args, env) => void calls.push([args, env.GROK_HOME]) },
    );
    expect(calls).toEqual([[["sessions", "delete", id], grokHome]]);
    expect(fs.existsSync(path.join(store, "sessions", id))).toBe(false);
  });

  it("仍被其他会话引用的对话文件不删", () => {
    const { home, cage } = layout();
    const id = "ffffffff-ffff-ffff-ffff-ffffffffffff";
    write(path.join(cage, "shared", "claude", "projects", "-tmp-ws", `${id}.jsonl`), "shared");
    const result = purgeSessions(
      { sessions: [{ id, agent: "claude" }], keep: [{ id, agent: "claude" }] },
      { home, cageRoot: cage },
    );
    expect(result.results[0]?.ok).toBe(true);
    expect(fs.readFileSync(path.join(cage, "shared", "claude", "projects", "-tmp-ws", `${id}.jsonl`), "utf8")).toBe("shared");
  });

  it("接力链上还有会话时保留总记录", () => {
    const { home, cage } = layout();
    const chain = "11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const drop = "22222222-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const keep = "33333333-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    write(path.join(cage, "shared", "handoff", `${chain}.md`), "chain");
    write(path.join(cage, "shared", "handoff", `${chain}.${drop}.md`), "view");
    purgeSessions(
      {
        sessions: [{ id: drop, agent: "claude", chainId: chain }],
        keep: [{ id: keep, agent: "codex", chainId: chain }],
      },
      { home, cageRoot: cage },
    );
    expect(fs.existsSync(path.join(cage, "shared", "handoff", `${chain}.md`))).toBe(true);
    expect(fs.existsSync(path.join(cage, "shared", "handoff", `${chain}.${drop}.md`))).toBe(false);
  });

  it("Codex 缺少 nativeId 时不猜测对话文件", () => {
    const { home, cage } = layout();
    const id = "44444444-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const native = "55555555-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const rollout = path.join(cage, "shared", "codex", "sessions", "2026", "12", "31", `rollout-2026-12-31T00-00-00-${native}.jsonl`);
    write(rollout, "keep");
    const result = purgeSessions({ sessions: [{ id, agent: "codex" }], keep: [] }, { home, cageRoot: cage });
    expect(result.results[0]).toMatchObject({ id, ok: true });
    expect(result.results[0]?.warning).toMatch(/缺少 Codex 对话 ID/);
    expect(fs.existsSync(rollout)).toBe(true);
  });

  it("Codex 用官方删除命令，并清掉历史行", () => {
    const { home, cage } = layout();
    const id = "66666666-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const native = "77777777-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const calls: string[][] = [];
    write(
      path.join(cage, "accounts", "codex", "acct", "config", "history.jsonl"),
      `${JSON.stringify({ session_id: native, text: "gone" })}\n${JSON.stringify({ session_id: "other", text: "stay" })}\n`,
    );
    const result = purgeSessions(
      { sessions: [{ id, agent: "codex", nativeId: native, accountId: "acct" }], keep: [] },
      {
        home,
        cageRoot: cage,
        runCli: (_file, args) => {
          calls.push(args);
        },
      },
    );
    expect(calls).toEqual([["delete", "--force", native]]);
    expect(result.results[0]?.ok).toBe(true);
    expect(fs.readFileSync(path.join(cage, "accounts", "codex", "acct", "config", "history.jsonl"), "utf8")).toContain("other");
    expect(fs.readFileSync(path.join(cage, "accounts", "codex", "acct", "config", "history.jsonl"), "utf8")).not.toContain(native);
  });

  it("拒绝无效会话 ID", () => {
    const { home, cage } = layout();
    const result = purgeSessions({ sessions: [{ id: "../etc", agent: "claude" }], keep: [] }, { home, cageRoot: cage });
    expect(result.results[0]).toMatchObject({ ok: false, error: "会话 ID 无效" });
  });
});

describe("会话记录上限", () => {
  it("裁剪时保留回收站记录", () => {
    const file = path.join(tempDir(), "sessions.json");
    const sessions = new SessionStore(file);
    sessions.add({ id: "trashed", agent: "claude", cwd: "/w", title: "回收站", accountId: "x" });
    sessions.close("trashed");
    for (let i = 0; i < 210; i++) {
      sessions.add({ id: `live-${i}`, agent: "claude", cwd: "/w", title: "", accountId: "x" });
    }
    expect(sessions.get("trashed")?.open).toBe(false);
    expect(sessions.list().filter((item) => item.open).length).toBeLessThanOrEqual(200);
  });
});
