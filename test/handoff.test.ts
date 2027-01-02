import fs from "node:fs";
import path from "node:path";
import type http from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApi, listenApi, request } from "../src/core/api";
import { defaultConfig, saveConfig } from "../src/core/config";
import { Daemon, type Run } from "../src/core/daemon";
import { Gate } from "../src/core/gateway/gate";
import { ensureDirs } from "../src/core/paths";
import { NoopPortForwarder } from "../src/core/ports";
import { confirmText, EXIT_RATE_LIMIT, runSessionLoop, type Api, type LoopHooks } from "../src/core/sessionLoop";
import type { LimitProposal } from "../src/core/daemon";
import { SessionStore } from "../src/core/sessions";
import { crossArgs, HANDOFF_MARKER, type Agent } from "../src/guest/common";
import { exportHandoff, handoffPrompt, sliceTranscript } from "../src/guest/handoff";
import { applyHook } from "../src/guest/hook";
import { buildCommand } from "../src/guest/run";
import { EXIT_IP, FakeVm, location, tempDir } from "./helpers";

// 与 catchup 1.7.0 --agent 的实际输出格式一致。
const transcript = (entries: string[]) =>
  `---\nagent: claude\nsession: s1\nentries: ${entries.length}\n---\n\n${entries.map((e, i) => `## ${i + 1}. ${e}\n\n`).join("")}`;

describe("交接记录", () => {
  const history = transcript([
    "user | 2026-12-23 09:00 +08:00\n\n原始需求",
    `user\n\n${handoffPrompt("cursor", "/x/a.md")}`,
    "assistant\n\n第一次接回后的工作",
    `user\n\n${handoffPrompt("cursor", "/x/b.md")}`,
    "assistant\n\n## 1. 小标题\n\n最后一次接回后的工作",
    "call: Shell\n\n```text\nnpm test\n```",
  ]);

  it("新接手方拿到完整记录", () => {
    const body = sliceTranscript(history, false);
    expect(body).toContain("原始需求");
    expect(body).not.toContain("entries:");
  });

  it("切回原会话时只取最后一次交接之后的内容", () => {
    const body = sliceTranscript(history, true);
    expect(body.startsWith("## 5. assistant")).toBe(true);
    expect(body).toContain("## 1. 小标题");
    expect(body).toContain("npm test");
    expect(body).not.toContain("第一次接回后的工作");
    expect(body).not.toContain(HANDOFF_MARKER);
  });

  it("来源会话没交接过时给完整记录，交接后没动过则为空", () => {
    expect(sliceTranscript(transcript(["user\n\n原始需求"]), true)).toContain("原始需求");
    expect(sliceTranscript(transcript(["user\n\n旧内容", `user\n\n${handoffPrompt("claude", "/x/c.md")}`]), true)).toBe("");
  });

  describe("导出", () => {
    const home = process.env.HOME;
    beforeEach(() => (process.env.HOME = tempDir()));
    afterEach(() => (process.env.HOME = home));

    const fakeCatchup = (script: string) => {
      const file = path.join(tempDir(), "catchup");
      fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
      return file;
    };

    it("读共享目录，写到只有本人可读的文件", () => {
      const binary = fakeCatchup(`printf '## 1. user\\n\\n%s\\n%s\\n%s\\n%s\\n' "$*" "$CLAUDE_CONFIG_DIR" "$CURSOR_CONFIG_DIR" "$CODEX_HOME"`);
      const file = exportHandoff("claude", "s1", "k1", false, 0, binary);
      const shared = path.join(process.env.HOME!, ".cage", "shared");
      expect(file).toBe(path.join(shared, "handoff", "k1.md"));
      const text = fs.readFileSync(file, "utf8");
      expect(text).toContain("claude --id s1 --agent --show tools");
      expect(text).toContain(path.join(shared, "claude"));
      expect(text).toContain(path.join(shared, "cursor"));
      expect(text).toContain(path.join(shared, "codex"));
      expect((fs.statSync(file).mode & 0o777).toString(8)).toBe("600");
    });

    it("回到原会话时只给离开之后的新增内容", () => {
      const binary = fakeCatchup(`printf '## 1. user\\n\\n第一次\\n'`);
      exportHandoff("claude", "s1", "k1", false, 0, binary, "c1");
      const first = fs.statSync(path.join(process.env.HOME!, ".cage", "shared", "handoff", "k1.md")).size;
      const again = fakeCatchup(`printf '## 1. user\\n\\n第二次\\n'`);
      const view = exportHandoff("cursor", "k2", "k1", true, first, again, "c1");
      const text = fs.readFileSync(view, "utf8");
      expect(text).toContain("第二次");
      expect(text).not.toContain("第一次");
    });

    it("先读 Grok 的会话存储，读不到再读旧版 Cursor CLI 的记录", () => {
      const binary = fakeCatchup(`printf '## 1. user\\n\\n%s %s\\n' "$1" "$(readlink "$GROK_HOME/agent-host")"`);
      expect(fs.readFileSync(exportHandoff("cursor", "s1", "k1", false, 0, binary), "utf8")).toContain(
        `grok ${path.join(process.env.HOME!, ".cage", "shared", "cursor", "grok-host")}`,
      );
      const legacy = fakeCatchup(`[ "$1" = cursor ] || exit 1; printf '## 1. user\\n\\n旧记录\\n'`);
      expect(fs.readFileSync(exportHandoff("cursor", "s2", "k2", false, 0, legacy), "utf8")).toContain("旧记录");
    });

    it("读取失败时带上原因；拒绝可疑参数", () => {
      const binary = fakeCatchup(`echo 'catchup: claude: no session with id "s9"' >&2; exit 1`);
      expect(() => exportHandoff("claude", "s9", "k1", false, 0, binary)).toThrow(/读取 Claude Code 会话记录失败.*s9/);
      expect(() => exportHandoff("claude", "--all-dirs", "k1", false, 0, binary)).toThrow(/参数无效/);
      expect(() => exportHandoff("claude", "s1", "../k1", false, 0, binary)).toThrow(/参数无效/);
      expect(() => exportHandoff("nope" as Agent, "s1", "k1", false, 0, binary)).toThrow(/参数无效/);
    });
  });
});

describe("接力命令", () => {
  const handoff = (existing: boolean) => ({ prompt: "P", existing });

  it("新接手会话指定 ID，配对过的续接原会话，丢弃原提示词", () => {
    const args = ["--model", "x", "原提示词"];
    expect(buildCommand("claude", "s1", false, args, false, handoff(false))).toEqual(["claude", "--model", "x", "--session-id", "s1", "P"]);
    expect(buildCommand("claude", "s1", false, args, false, handoff(true))).toEqual(["claude", "--model", "x", "--resume", "s1", "P"]);
    expect(buildCommand("cursor", "k1", false, [], false, handoff(false))).toEqual(["grok", "--session-id", "k1", "P"]);
    expect(buildCommand("cursor", "k1", false, [], false, handoff(true))).toEqual(["grok", "--resume", "k1", "P"]);
    expect(buildCommand("codex", "x1", false, [], false, handoff(false))).toEqual(["codex", "P"]);
    expect(buildCommand("codex", "x1", false, [], false, handoff(true), "n1")).toEqual(["codex", "resume", "n1", "P"]);
  });

  it("换工具只映射非交互输出和计划模式，不放宽权限", () => {
    expect(crossArgs("cursor", ["--model", "opus", "--dangerously-skip-permissions", "提示"])).toEqual([]);
    expect(crossArgs("cursor", ["-p", "--permission-mode=plan", "--output-format", "json"])).toEqual([
      "-p", "--output-format", "json", "--permission-mode", "plan",
    ]);
    expect(crossArgs("claude", ["--force", "--mode", "ask"])).toEqual(["--permission-mode", "plan"]);
    expect(crossArgs("claude", ["--print", "--trust"])).toEqual(["-p"]);
    expect(crossArgs("codex", ["-p", "--permission-mode=plan"])).toEqual(["exec", "-s", "read-only"]);
    expect(crossArgs("claude", ["exec", "-s", "read-only"])).toEqual(["-p", "--permission-mode", "plan"]);
  });

  it("交接提示词不当会话标题", () => {
    const state = applyHook({}, { hook_event_name: "UserPromptSubmit", prompt: handoffPrompt("cursor", "/x/a.md") });
    expect(state).toMatchObject({ prompted: true });
    expect(state.title).toBeUndefined();
  });
});

describe("会话配对", () => {
  const store = () => {
    const sessions = new SessionStore(path.join(tempDir(), "sessions.json"));
    for (const id of ["a", "b", "c"]) sessions.add({ id, agent: "claude", cwd: "/w", title: id, accountId: "x", chainId: "chain" });
    sessions.update("b", { agent: "cursor" });
    sessions.update("c", { agent: "codex" });
    return sessions;
  };

  it("同一接力链能找回对应工具的会话，改名删除后引用保持一致", () => {
    const sessions = store();
    expect(sessions.chainPeer("chain", "cursor", "/w", "a")?.id).toBe("b");
    expect(sessions.chainPeer("chain", "codex", "/w", "a")?.id).toBe("c");
    sessions.update("c", { handoffFromId: "a" });
    sessions.rename("a", "a2");
    expect(sessions.get("c")?.handoffFromId).toBe("a2");
    sessions.remove("a2");
    expect(sessions.get("c")?.handoffFromId).toBeUndefined();
  });

  it("只有关闭后才进入回收站，缺省记录视为进行中", () => {
    const file = path.join(tempDir(), "sessions.json");
    const sessions = new SessionStore(file);
    sessions.add({ id: "live", agent: "claude", cwd: "/w", title: "进行中", accountId: "x" });
    expect(sessions.get("live")?.open).toBe(true);
    sessions.close("live");
    expect(sessions.get("live")?.open).toBe(false);
    sessions.update("live", { open: true });
    expect(new SessionStore(file).get("live")?.open).toBe(true);

    sessions.restore([{ id: "old", agent: "cursor", cwd: "/w", title: "", accountId: "x", createdAt: 1, updatedAt: 1 }]);
    expect(sessions.get("old")?.open).toBe(true);
  });
});

describe("跨工具接力", () => {
  let workspace: string;
  let daemon: Daemon;
  let server: http.Server;
  let usage: Record<string, { loggedIn: boolean; windows: { name: string; used: number }[] }>;
  let runState: Record<string, unknown>;
  let limited: string;
  let notes: string[];
  let runs: Run[];
  const api: Api = (method, route, body) => request(method, route, body);

  beforeEach(async () => {
    process.env.CAGEMATE_HOME = tempDir();
    ensureDirs();
    workspace = tempDir("ws-");
    saveConfig({ ...defaultConfig(), workspaces: [workspace] });
    usage = {};
    runState = { prompted: true };
    notes = [];
    runs = [];
    const gate = new Gate();
    daemon = new Daemon({
      gate,
      vm: new FakeVm(gate),
      probes: {
        sampleExit: async () => EXIT_IP,
        locate: async (_dialer, ip) => location(ip),
        sampleTarget: async (_dialer, host) => ({ url: `https://${host}/`, ip: EXIT_IP, country: "US" }),
      },
      exec: async (command) => {
        const id = /usage\.js (?:claude|cursor|codex) (\S+)/.exec(command)?.[1];
        if (id) return JSON.stringify(usage[id]);
        if (command.includes(".result.json")) return JSON.stringify({ sessionId: limited, resetAt: null });
        return JSON.stringify(runState);
      },
      ports: new NoopPortForwarder(),
    });
    server = createApi(daemon, async () => undefined);
    await listenApi(server);
    await daemon.up();
  });

  afterEach(async () => {
    server.close();
    server.closeAllConnections();
    await daemon.dispose();
  });

  function addAccount(agent: Agent, name: string) {
    const account = daemon.accounts.add(agent, name);
    daemon.accounts.update(account.id, { loggedIn: true, identity: name });
    usage[account.id] = { loggedIn: true, windows: [{ name: "w", used: 10 }] };
    return account;
  }

  /** 让账号耗尽；recover 恢复。 */
  const exhaust = (run: Run) => {
    usage[run.accountId] = { loggedIn: true, windows: [{ name: "w", used: 100 }] };
    limited = run.sessionId;
    return EXIT_RATE_LIMIT;
  };
  const recover = (id: string) => {
    usage[id] = { loggedIn: true, windows: [{ name: "w", used: 10 }] };
    daemon.accounts.update(id, { cooldownUntil: undefined });
  };

  const hooks = (exec: (run: Run, index: number) => number, confirm = true): LoopHooks => ({
    exec: async (run) => exec(run, runs.push(run) - 1),
    choose: async (proposal: LimitProposal) =>
      confirm && proposal.suggested ? { action: "continue", choice: proposal.suggested } : { action: "cancel" },
    pause: async () => false,
    hold: () => undefined,
    note: (text) => notes.push(text),
  });
  const start = () => ({ agent: "claude" as const, cwd: workspace, args: ["--model", "opus", "原始任务"] });

  it("额度用完转到 Grok，再用完切回 Claude 原会话", async () => {
    const claude = addAccount("claude", "A");
    addAccount("cursor", "K");
    const code = await runSessionLoop(
      api,
      start(),
      hooks((run, index) => {
        if (index === 0) return exhaust(run);
        if (index === 1) {
          recover(claude.id);
          return exhaust(run);
        }
        return 0;
      }),
    );
    expect(code).toBe(0);
    const [first, second, third] = runs;
    expect(runs.map((r) => r.agent)).toEqual(["claude", "cursor", "claude"]);

    expect(second.remoteCommand).toContain(`'--handoff-from' 'claude:${first.sessionId}'`);
    expect(second.remoteCommand).not.toContain("'--handoff-resume'");
    expect(second).toMatchObject({ fresh: true, resumed: false, args: [], handoffFrom: "claude" });

    expect(third.sessionId).toBe(first.sessionId);
    expect(third.remoteCommand).toContain(`'--handoff-from' 'cursor:${second.sessionId}' '--handoff-resume'`);
    expect(third).toMatchObject({ fresh: false, resumed: true });
    expect(third.remoteCommand).toContain(`'--seed-from' '${claude.id}'`);

    expect(daemon.sessions.get(first.sessionId)?.chainId).toBe(daemon.sessions.get(second.sessionId)?.chainId);
    expect(daemon.sessions.get(second.sessionId)?.receivedHandoff).toBe(true);
    expect(daemon.sessions.get(second.sessionId)?.open).toBe(true);
    expect(daemon.sessions.get(second.sessionId)?.stopped).toBe(true);
    expect(daemon.sessions.list()).toHaveLength(2);
    expect(notes.join("\n")).toContain("会话记录会发送给 xAI");
  });

  it("同一工具还有账号时不换工具", async () => {
    addAccount("claude", "A");
    addAccount("claude", "B");
    addAccount("cursor", "K");
    await runSessionLoop(api, start(), hooks((run, index) => (index === 0 ? exhaust(run) : 0)));
    expect(runs.map((r) => r.agent)).toEqual(["claude", "claude"]);
    expect(runs[1].remoteCommand).not.toContain("--handoff-from");
  });

  it("额度耗尽却以 143 退出时仍进入切换流程", async () => {
    addAccount("claude", "A");
    addAccount("cursor", "K");
    const code = await runSessionLoop(
      api,
      start(),
      hooks((run, index) => {
        if (index === 0) {
          usage[run.accountId] = { loggedIn: true, windows: [{ name: "w", used: 100 }] };
          limited = run.sessionId;
          return 143;
        }
        return 0;
      }),
    );
    expect(code).toBe(0);
    expect(runs.map((r) => r.agent)).toEqual(["claude", "cursor"]);
    expect(notes.join("\n")).toContain("当前账号额度已用完");
  });

  it("取消后停留在原会话，不留下新记录", async () => {
    addAccount("claude", "A");
    addAccount("cursor", "K");
    const code = await runSessionLoop(api, start(), hooks((run) => exhaust(run), false));
    expect(code).toBe(EXIT_RATE_LIMIT);
    expect(runs).toHaveLength(1);
    expect(daemon.sessions.list().map((s) => s.id)).toEqual([runs[0].sessionId]);
    expect(daemon.sessions.get(runs[0].sessionId)?.open).not.toBe(false);
    const proposal = {
      agent: "claude" as const,
      suggested: { agent: "cursor" as const, accountId: "x", target: "current" as const, carry: true },
      agents: [{ agent: "cursor" as const, available: true, accounts: [{ id: "x", name: "K", available: true }] }],
    };
    expect(confirmText(proposal.suggested, proposal as never)).toContain("发送给 xAI");
  });

  it("关闭切换或没有另一工具的账号时等待原账号恢复", async () => {
    addAccount("claude", "A");
    await runSessionLoop(api, start(), hooks((run) => exhaust(run)));
    expect(notes.join("\n")).toContain("等待原账号额度恢复");

    recover(daemon.accounts.list("claude")[0].id);
    addAccount("cursor", "K");
    daemon.updateConfig({ switchMode: "off" });
    await runSessionLoop(api, start(), hooks((run) => exhaust(run)));
    expect(runs.map((r) => r.agent)).toEqual(["claude", "claude"]);
    expect(notes.join("\n")).toContain("切换处于关闭状态");
  });

  it("取消后额度恢复则用原账号续接", async () => {
    const claude = addAccount("claude", "A");
    addAccount("cursor", "K");
    let waits = 0;
    const code = await runSessionLoop(api, start(), {
      exec: async (run) => {
        runs.push(run);
        return runs.length === 1 ? exhaust(run) : 0;
      },
      choose: async () => ({ action: "cancel" }),
      pause: async () => {
        waits += 1;
        recover(claude.id);
        return waits < 3;
      },
      hold: () => undefined,
      note: (text) => notes.push(text),
    });
    expect(code).toBe(0);
    expect(runs).toHaveLength(2);
    expect(runs[1].accountId).toBe(claude.id);
    expect(runs[1].remoteCommand).toContain("'--resume-quota'");
  });

  it("手动接力在原项目目录里进行，并沿用标题", async () => {
    addAccount("claude", "A");
    addAccount("cursor", "K");
    const source = await daemon.startSession(start());
    daemon.sessions.update(source.sessionId, { title: "修登录" });
    const run = await daemon.startSession({ agent: "cursor", cwd: tempDir("other-"), args: ["--model", "x"], from: source.sessionId });
    expect(run).toMatchObject({ agent: "cursor", cwd: workspace, fresh: true, args: ["--model", "x"] });
    expect(daemon.sessions.get(run.sessionId)).toMatchObject({ title: "修登录", chainId: source.sessionId, receivedHandoff: true });

    await expect(daemon.startSession({ ...start(), from: source.sessionId })).rejects.toThrow(/换工具/);
    await expect(daemon.startSession({ ...start(), from: "nope" })).rejects.toThrow(/找不到/);
  });

  it("交接没用起来时丢弃新记录，原会话保留", async () => {
    addAccount("claude", "A");
    addAccount("cursor", "K");
    const source = await daemon.startSession(start());
    const end = async (run: Run, state: Record<string, unknown>) => {
      runState = state;
      await daemon.endSession({ agent: run.agent, runId: run.runId, sessionId: run.sessionId, resumed: run.resumed, fresh: run.fresh });
      return !!daemon.sessions.get(run.sessionId);
    };
    const toCursor = { agent: "cursor" as const, cwd: workspace, args: [], from: source.sessionId };
    expect(await end(await daemon.startSession(toCursor), { handoffFailed: true })).toBe(false);
    const cursor = await daemon.startSession(toCursor);
    expect(await end(cursor, {})).toBe(true);

    daemon.sessions.remove(source.sessionId);
    const toClaude = { ...start(), args: [], from: cursor.sessionId };
    expect(await end(await daemon.startSession(toClaude), {})).toBe(false);
    expect(daemon.sessions.get(cursor.sessionId)?.chainId).toBeTruthy();
  });

  it("默认顺序跳过没有账号的 Codex，有 Codex 时按 claude → codex → cursor 接力", async () => {
    const claude = addAccount("claude", "A");
    addAccount("cursor", "K");
    await runSessionLoop(api, start(), hooks((run, index) => (index === 0 ? exhaust(run) : 0)));
    expect(runs.map((r) => r.agent)).toEqual(["claude", "cursor"]);

    recover(claude.id);
    runs = [];
    addAccount("codex", "X");
    await runSessionLoop(
      api,
      start(),
      hooks((run, index) => {
        if (index === 0) return exhaust(run);
        if (index === 1) {
          recover(claude.id);
          return exhaust(run);
        }
        return 0;
      }),
    );
    expect(runs.map((r) => r.agent)).toEqual(["claude", "codex", "cursor"]);
    expect(runs[1].remoteCommand).toContain(`'--handoff-from' 'claude:${runs[0].sessionId}'`);
    expect(runs[2].remoteCommand).toContain("'--handoff-incremental'");
    expect(new Set(runs.map((r) => daemon.sessions.get(r.sessionId)?.chainId)).size).toBe(1);
  });
});
