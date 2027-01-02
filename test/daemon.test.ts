import type { ResetCredits } from "../src/core/accounts";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountStore, DEFAULT_COOLDOWN_MS } from "../src/core/accounts";
import { createApi, listenApi, request } from "../src/core/api";
import { saveConfig, defaultConfig, checkWorkspace, checkDependency, resolveShareList, suggestedDependencies, outermostDirs } from "../src/core/config";
import { addProjectGroup, moveProjectToGroup } from "../src/core/projectGroups";
import { dependencyLinkScript, dependencyShares, parseInstallOutput, workspaceShares } from "../src/core/vm/manager";
import { Daemon } from "../src/core/daemon";
import { Gate, SUSPEND_MS } from "../src/core/gateway/gate";
import { ensureDirs, paths } from "../src/core/paths";
import { NoopPortForwarder } from "../src/core/ports";
import { EXIT_IP, FakeVm, location, tempDir } from "./helpers";

let workspace: string;

beforeEach(() => {
  process.env.CAGEMATE_HOME = tempDir();
  ensureDirs();
  workspace = tempDir("ws-");
  saveConfig({ ...defaultConfig(), workspaces: [workspace] });
});

const daemons: Daemon[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.dispose();
});

const usage: Record<string, { loggedIn: boolean; identity: string; windows: { name: string; used: number }[]; resets?: ResetCredits }> = {};

function createDaemon(prepare?: (vm: FakeVm) => void): Daemon {
  const gate = new Gate();
  const vm = new FakeVm(gate);
  prepare?.(vm);
  const daemon = new Daemon({
    gate,
    vm,
    probes: {
      sampleExit: async () => EXIT_IP,
      locate: async (_dialer, ip) => location(ip),
      sampleTarget: async (_dialer, host) => ({ url: `https://${host}/`, ip: EXIT_IP, country: "US" }),
    },
    exec: async (command) => {
      const purge = /purge\.js '([^']+)'/.exec(command)?.[1];
      if (purge) {
        const payload = JSON.parse(Buffer.from(purge, "base64").toString("utf8")) as { sessions: { id: string }[] };
        return JSON.stringify({ results: payload.sessions.map((item) => ({ id: item.id, ok: true })) });
      }
      if (/models\.js (?:claude|cursor|codex) /.test(command)) {
        return JSON.stringify({ models: [{ id: "haiku", name: "Haiku" }] });
      }
      const id = /usage\.js (?:claude|cursor|codex) (\S+)/.exec(command)?.[1];
      return JSON.stringify(usage[id!] ?? { loggedIn: false, windows: [] });
    },
    ports: new NoopPortForwarder(),
  });
  daemons.push(daemon);
  return daemon;
}

function addAccount(daemon: Daemon, name: string, identity: string, used = 10) {
  const account = daemon.accounts.add("claude", name);
  daemon.accounts.update(account.id, { loggedIn: true, identity });
  usage[account.id] = { loggedIn: true, identity, windows: [{ name: "5h", used }] };
  return account;
}

const session = () => ({ agent: "claude" as const, cwd: workspace, args: ["--model", "opus"] });

describe("守护进程", () => {
  it("没有账号的工具不检查目标域名，添加账号后再检查", async () => {
    const sampled: string[] = [];
    const gate = new Gate();
    const daemon = new Daemon({
      gate,
      vm: new FakeVm(gate),
      probes: {
        sampleExit: async () => EXIT_IP,
        locate: async (_dialer, ip) => location(ip),
        sampleTarget: async (_dialer, host) => {
          sampled.push(host);
          return { url: `https://${host}/`, ip: EXIT_IP, country: "US" };
        },
      },
      exec: async () => JSON.stringify({ loggedIn: false, windows: [] }),
      ports: new NoopPortForwarder(),
    });
    daemons.push(daemon);
    await daemon.up();
    expect(daemon.phase).toBe("ready");
    expect(sampled).toEqual([]);
    expect(daemon.status().targets?.claude.skipped).toBe(true);
    expect(daemon.status().targets?.cursor.skipped).toBe(true);
    expect(daemon.status().targets?.codex.skipped).toBe(true);
    expect(daemon.status().blocked).toEqual({});
    await daemon.addAccount("claude", "A");
    expect(sampled.sort()).toEqual(["api.anthropic.com", "claude.ai"]);
    expect(daemon.status().targets?.claude.state).toBe("passed");
    expect(daemon.status().targets?.claude.skipped).toBeFalsy();
    expect(daemon.status().targets?.cursor.skipped).toBe(true);
    daemon.removeAccount(daemon.accounts.list("claude")[0]!.id);
    expect(daemon.status().targets?.claude.skipped).toBe(true);
  });

  it("网关未放行时拒绝启动会话", async () => {
    const daemon = createDaemon();
    addAccount(daemon, "A", "a");
    await expect(daemon.startSession(session())).rejects.toThrow(/网络未放行/);
    await daemon.up();
    expect(daemon.phase).toBe("ready");
    const run = await daemon.startSession(session());
    expect(daemon.sessions.get(run.sessionId)?.open).toBe(true);
    daemon.closeSession(run.sessionId);
    expect(daemon.sessions.get(run.sessionId)?.open).toBe(false);
    await daemon.startSession({ ...session(), resume: run.sessionId });
    expect(daemon.sessions.get(run.sessionId)?.open).toBe(true);
    daemon.pause();
    await expect(daemon.startSession(session())).rejects.toThrow(/网络未放行/);
  });

  it("彻底删除只处理回收站会话，并在文件删成功后去掉记录", async () => {
    const daemon = createDaemon();
    addAccount(daemon, "A", "a");
    await expect(daemon.purgeSessions(["missing"])).rejects.toThrow(/虚拟机未运行/);
    await daemon.up();
    const run = await daemon.startSession(session());
    await expect(daemon.purgeSessions([run.sessionId])).rejects.toThrow(/回收站/);
    daemon.closeSession(run.sessionId);
    const purged = await daemon.purgeSessions([run.sessionId]);
    expect(purged.purged).toEqual([run.sessionId]);
    expect(daemon.sessions.get(run.sessionId)).toBeUndefined();
  });

  it("切换当前账号时同步该工具会话的账号", async () => {
    const daemon = createDaemon();
    const first = addAccount(daemon, "A", "a");
    const second = addAccount(daemon, "B", "b");
    await daemon.up();
    const run = await daemon.startSession(session());
    expect(run.accountId).toBe(first.id);
    const switched = daemon.useAccount(second.id);
    expect(daemon.accounts.current("claude")?.id).toBe(second.id);
    expect(daemon.sessions.get(run.sessionId)?.accountId).toBe(second.id);
    expect(switched.sessions).toContain(run.sessionId);
    const resumed = await daemon.startSession({ ...session(), resume: run.sessionId });
    expect(resumed.accountId).toBe(second.id);
    expect(resumed.remoteCommand).toContain(`'--account' '${second.id}'`);
    expect(resumed.remoteCommand).toContain(`'--seed-from' '${first.id}'`);
  });

  it("网络放行后自动刷新 Claude 额度", async () => {
    const daemon = createDaemon();
    const account = addAccount(daemon, "A", "a", 42);
    await daemon.up();
    await vi.waitFor(() => expect(daemon.accounts.get(account.id).windows?.[0]?.used).toBe(42));
  });

  it("暂停或停止后不会自己恢复", async () => {
    vi.useFakeTimers();
    try {
      const daemon = createDaemon();
      await daemon.up();
      daemon.pause();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect([daemon.phase, daemon.gate.mode]).toEqual(["paused", "closed"]);
      await daemon.up();
      await daemon.down();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect([daemon.phase, daemon.gate.mode]).toEqual(["stopped", "closed"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("复核尚未结束时不会先断网，通过后继续放行", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      let slow = false;
      const gate = new Gate();
      const daemon = new Daemon({
        gate,
        vm: new FakeVm(gate),
        probes: {
          sampleExit: async () => {
            if (slow) await blocked;
            return EXIT_IP;
          },
          locate: async (_dialer, ip) => location(ip),
          sampleTarget: async (_dialer, host) => ({ url: `https://${host}/cdn-cgi/trace`, ip: EXIT_IP, country: "US" }),
        },
        exec: async () => JSON.stringify({ loggedIn: false, windows: [] }),
        ports: new NoopPortForwarder(),
      });
      daemons.push(daemon);
      await daemon.up();
      expect(daemon.gate.mode).toBe("open");
      slow = true;
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(daemon.gate.mode).toBe("open");
      expect(daemon.phase).toBe("ready");
      release();
      await vi.waitFor(() => expect(daemon.phase).toBe("ready"));
      expect(daemon.gate.mode).toBe("open");
    } finally {
      vi.useRealTimers();
    }
  });

  it("复核出口超时只暂停转发，恢复后继续；超过上限才断开", async () => {
    vi.useFakeTimers();
    try {
      let fail = false;
      let now = Date.now();
      const gate = new Gate({ mono: () => now, wall: () => now });
      const daemon = new Daemon({
        gate,
        vm: new FakeVm(gate),
        probes: {
          sampleExit: async () => {
            if (fail) throw new Error("请求超时");
            return EXIT_IP;
          },
          locate: async (_dialer, ip) => location(ip),
          sampleTarget: async (_dialer, host) => ({ url: `https://${host}/cdn-cgi/trace`, ip: EXIT_IP, country: "US" }),
        },
        exec: async () => JSON.stringify({ loggedIn: false, windows: [] }),
        ports: new NoopPortForwarder(),
      });
      daemons.push(daemon);
      await daemon.up();
      expect(daemon.gate.mode).toBe("open");
      fail = true;
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(daemon.message).toContain("已暂停转发"));
      expect([daemon.phase, daemon.gate.mode]).toEqual(["ready", "open"]);
      expect(daemon.status().gate.suspended.all).toContain("请求超时");

      fail = false;
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(daemon.message).toBe("网络已放行"));
      expect(daemon.status().gate.suspended).toEqual({});

      fail = true;
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(daemon.message).toContain("已暂停转发"));
      now += SUSPEND_MS;
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(daemon.gate.mode).toBe("closed"));
      expect(daemon.phase).toBe("blocked");
    } finally {
      vi.useRealTimers();
    }
  });

  it("本机网络变化后出口不变时保留原连接", async () => {
    vi.useFakeTimers();
    try {
      const daemon = createDaemon();
      await daemon.up();
      const epoch = daemon.gate.epoch;
      daemon["networkChanged"]();
      expect(daemon.gate.held("example.com")).toBe(true);
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(daemon.gate.held("example.com")).toBe(false));
      expect([daemon.phase, daemon.gate.mode, daemon.gate.epoch]).toEqual(["ready", "open", epoch]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("修改网络设置后立即断网，随后自动重新检查", async () => {
    vi.useFakeTimers();
    try {
      const daemon = createDaemon();
      await daemon.up();
      daemon.updateConfig({ timezone: "Europe/Paris", autoTimezone: false });
      expect(daemon.gate.mode).toBe("closed");
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(daemon.phase).toBe("ready"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("只允许在共享目录内启动", async () => {
    const daemon = createDaemon();
    addAccount(daemon, "A", "a");
    await daemon.up();
    await expect(daemon.startSession({ ...session(), cwd: tempDir("other-") })).rejects.toThrow(/未共享/);
  });

  it("额度用完时仍启动已登录账号，交给 CLI 自己处理", async () => {
    const daemon = createDaemon();
    const account = addAccount(daemon, "A", "a", 100);
    daemon.accounts.markLimited(account.id, Date.now() + 3_600_000);
    await daemon.up();
    const run = await daemon.startSession(session());
    expect(run.accountId).toBe(account.id);
  });

  it("限流后跳过同身份和已耗尽的账号，续接同一会话", async () => {
    const daemon = createDaemon();
    const a = addAccount(daemon, "A", "same");
    addAccount(daemon, "A2", "same");
    addAccount(daemon, "B", "b", 100);
    const c = addAccount(daemon, "C", "c");
    await daemon.up();
    const run = await daemon.startSession(session());
    expect(run.accountId).toBe(a.id);
    expect(run.remoteCommand).toContain("run.js");

    const outcome = await daemon.reportLimit({
      ...session(),
      chain: run.chain,
      accountId: run.accountId,
      sessionId: run.sessionId,
      resetAt: null,
    });
    expect(outcome.action).toBe("choose");
    expect(outcome.suggested).toMatchObject({ agent: "claude", accountId: c.id, target: "current", carry: true });
    expect(daemon.sessions.get(run.sessionId)?.limitWait?.accountId).toBe(a.id);
    const next = await daemon.continueSession({ sessionId: run.sessionId, ...outcome.suggested! });
    expect(next.accountId).toBe(c.id);
    expect(next.sessionId).toBe(run.sessionId);
    expect(next.remoteCommand).toContain("'--resume'");
    expect(next.remoteCommand).toContain(`'--seed-from' '${a.id}'`);
    expect(daemon.accounts.cooling(daemon.accounts.get(a.id))).toBe(true);
    expect(daemon.sessions.get(run.sessionId)?.open).not.toBe(false);

    const last = await daemon.reportLimit({
      ...session(),
      chain: run.chain,
      accountId: c.id,
      sessionId: run.sessionId,
      resetAt: Date.now() + 3_600_000,
    });
    expect(last).toMatchObject({ action: "wait" });
  });

  it("确认换到其他会话后原会话停止并保留，额度恢复也不续接", async () => {
    const daemon = createDaemon();
    const a = addAccount(daemon, "A", "a");
    const b = addAccount(daemon, "B", "b");
    await daemon.up();
    const run = await daemon.startSession(session());
    const other = await daemon.startSession(session());
    const outcome = await daemon.reportLimit({
      ...session(),
      chain: run.chain,
      accountId: a.id,
      sessionId: run.sessionId,
      resetAt: Date.now() + 60_000,
    });
    const next = await daemon.continueSession({
      sessionId: run.sessionId,
      agent: "claude",
      accountId: b.id,
      target: other.sessionId,
      carry: true,
    });
    expect(next.sessionId).toBe(other.sessionId);
    expect(daemon.sessions.get(run.sessionId)?.open).toBe(true);
    expect(daemon.sessions.get(run.sessionId)?.stopped).toBe(true);
    expect(daemon.sessions.get(run.sessionId)?.limitWait).toBeUndefined();
    daemon.accounts.update(a.id, { cooldownUntil: undefined });
    usage[a.id] = { loggedIn: true, identity: "a", windows: [{ name: "w", used: 10 }] };
    expect(await daemon.resumeLimit(run.sessionId)).toMatchObject({ ready: false });
    expect(outcome.suggested?.accountId).toBe(b.id);
  });

  it("额度已满时即使 CLI 被信号结束也判定为限流", async () => {
    const gate = new Gate();
    const daemon = new Daemon({
      gate,
      vm: new FakeVm(gate),
      probes: {
        sampleExit: async () => EXIT_IP,
        locate: async (_dialer, ip) => location(ip),
        sampleTarget: async (_dialer, host) => ({ url: `https://${host}/`, ip: EXIT_IP, country: "US" }),
      },
      exec: async (command) => {
        const id = /usage\.js (?:claude|cursor|codex) (\S+)/.exec(command)?.[1];
        if (id) return JSON.stringify(usage[id] ?? { loggedIn: false, windows: [] });
        if (command.includes(".result.json")) throw new Error("missing result");
        return JSON.stringify({
          sessionId: "ignored",
          windows: [{ name: "7d", used: 100, resetsAt: Date.now() / 1000 + 3600 }],
        });
      },
      ports: new NoopPortForwarder(),
    });
    daemons.push(daemon);
    const account = addAccount(daemon, "A", "a", 100);
    await daemon.up();
    const run = await daemon.startSession(session());
    expect(await daemon.runLimited(run.runId, run.sessionId, account.id)).toBe(true);
    expect(await daemon.runResult(run.runId, run.sessionId)).toMatchObject({ sessionId: "ignored" });
  });

  it("续接已停止的会话后清除停止标记", async () => {
    const daemon = createDaemon();
    addAccount(daemon, "A", "a");
    await daemon.up();
    const run = await daemon.startSession(session());
    daemon.stopSession(run.sessionId);
    expect(daemon.sessions.get(run.sessionId)).toMatchObject({ open: true, stopped: true });
    await daemon.startSession({ ...session(), resume: run.sessionId });
    expect(daemon.sessions.get(run.sessionId)?.stopped).toBeUndefined();
    expect(daemon.sessions.get(run.sessionId)?.open).toBe(true);
  });

  it("手动接手建议不记额度冷却", async () => {
    const daemon = createDaemon();
    const a = addAccount(daemon, "A", "a");
    const cursor = daemon.accounts.add("cursor", "K");
    daemon.accounts.update(cursor.id, { loggedIn: true, identity: "k" });
    usage[cursor.id] = { loggedIn: true, identity: "k", windows: [{ name: "w", used: 10 }] };
    await daemon.up();
    const run = await daemon.startSession(session());
    const before = daemon.accounts.get(a.id).cooldownUntil;
    const proposal = await daemon.continueProposal(run.sessionId, "cursor");
    expect(proposal.action).toBe("choose");
    expect(proposal.suggested).toMatchObject({ agent: "cursor", accountId: cursor.id, target: "current", carry: true });
    expect(daemon.accounts.get(a.id).cooldownUntil).toBe(before);
    expect(daemon.accounts.cooling(daemon.accounts.get(cursor.id))).toBe(false);
    expect(daemon.sessions.get(run.sessionId)?.limitWait).toBeUndefined();
  });

  it("取消后到点才续接；仍无额度则继续等待", async () => {
    const daemon = createDaemon();
    const a = addAccount(daemon, "A", "a");
    addAccount(daemon, "B", "b");
    await daemon.up();
    const run = await daemon.startSession(session());
    await daemon.reportLimit({
      ...session(),
      chain: run.chain,
      accountId: a.id,
      sessionId: run.sessionId,
      resetAt: Date.now() + 60_000,
    });
    expect(await daemon.resumeLimit(run.sessionId)).toMatchObject({ ready: false, reason: "额度尚未恢复" });
    daemon.accounts.update(a.id, { cooldownUntil: undefined });
    usage[a.id] = { loggedIn: true, identity: "a", windows: [{ name: "w", used: 10 }] };
    const resumed = await daemon.resumeLimit(run.sessionId);
    expect(resumed.ready).toBe(true);
    if (!resumed.ready) return;
    expect(resumed.run.sessionId).toBe(run.sessionId);
    expect(resumed.run.accountId).toBe(a.id);
    expect(resumed.run.remoteCommand).toContain("'--resume-quota'");
    expect(daemon.sessions.get(run.sessionId)?.limitWait).toBeUndefined();
  });

  it("网关关闭或切换模式为 off 时不换账号", async () => {
    const daemon = createDaemon();
    const a = addAccount(daemon, "A", "a");
    addAccount(daemon, "B", "b");
    await daemon.up();
    daemon.pause();
    const started = await daemon.startSession(session()).catch(() => undefined);
    expect(started).toBeUndefined();
    await daemon.up();
    const run = await daemon.startSession(session());
    daemon.pause();
    const paused = await daemon.reportLimit({ ...session(), chain: run.chain, accountId: a.id, sessionId: run.sessionId, resetAt: null });
    expect(paused.action).toBe("wait");
    await daemon.up();
    daemon.accounts.update(a.id, { cooldownUntil: undefined });
    usage[a.id] = { loggedIn: true, identity: "a", windows: [{ name: "w", used: 10 }] };
    daemon.updateConfig({ switchMode: "off" });
    const off = await daemon.reportLimit({ ...session(), chain: run.chain, accountId: a.id, sessionId: run.sessionId, resetAt: null });
    expect(off.action).toBe("wait");
  });

  it("控制接口经 unix socket 返回状态和错误", async () => {
    const daemon = createDaemon();
    const server = createApi(daemon, async () => undefined);
    await listenApi(server);
    try {
      expect((await request("GET", "/status")).phase).toBe("stopped");
      expect((fs.statSync(paths.controlSocket).mode & 0o777).toString(8)).toBe("600");
      await expect(request("POST", "/sessions", session())).rejects.toThrow(/网络未放行/);
    } finally {
      server.close();
    }
  });
});

describe("账号", () => {
  it("未知重置时间时默认冷却一小时", () => {
    let now = 1_000;
    const store = new AccountStore(path.join(tempDir(), "a.json"), () => now);
    const account = store.add("cursor", "x");
    store.update(account.id, { loggedIn: true });
    store.markLimited(account.id, null);
    expect(store.candidates("cursor")).toEqual([]);
    expect(store.earliestReset("cursor")).toBe(now + DEFAULT_COOLDOWN_MS);
    now += DEFAULT_COOLDOWN_MS + 1;
    expect(store.candidates("cursor")).toHaveLength(1);
  });
});

describe("工作区", () => {
  it("拒绝家目录和敏感目录", () => {
    const home = tempDir("home-");
    fs.mkdirSync(path.join(home, ".ssh"));
    fs.mkdirSync(path.join(home, "project"));
    const app = tempDir("app-");
    expect(() => checkWorkspace(home, home, app)).toThrow();
    expect(() => checkWorkspace(path.dirname(home), home, app)).toThrow();
    expect(() => checkWorkspace(path.join(home, ".ssh"), home, app)).toThrow();
    expect(() => checkWorkspace(app, home, app)).toThrow();
    expect(checkWorkspace(path.join(home, "project"), home, app)).toBe(path.join(home, "project"));
  });

  it("已保存目录被删掉后仍能保存配置，新目录不存在则拒绝", () => {
    const missing = path.join(tempDir("gone-"), "missing");
    const kept = tempDir("kept-");
    expect(resolveShareList([kept, missing], [missing], checkWorkspace)).toEqual([fs.realpathSync(kept), missing]);
    expect(() => resolveShareList([missing], [], checkWorkspace)).toThrow();
    expect(workspaceShares([kept, missing])).toEqual([{ tag: "ws0", path: fs.realpathSync(kept) }]);
  });
});

describe("依赖目录", () => {
  it("允许常见缓存和 Android SDK，仍拒绝整个 Library 与密钥目录", () => {
    const home = tempDir("home-");
    const app = tempDir("app-");
    const m2 = path.join(home, ".m2", "repository");
    const sdk = path.join(home, "Library", "Android", "sdk");
    const jdk = path.join(home, "Library", "Java", "JavaVirtualMachines");
    fs.mkdirSync(m2, { recursive: true });
    fs.mkdirSync(sdk, { recursive: true });
    fs.mkdirSync(jdk, { recursive: true });
    fs.mkdirSync(path.join(home, "Library", "Keychains"), { recursive: true });
    fs.mkdirSync(path.join(home, ".ssh"));
    expect(checkDependency(m2, home, app)).toBe(fs.realpathSync(m2));
    expect(checkDependency(sdk, home, app)).toBe(fs.realpathSync(sdk));
    expect(checkDependency(jdk, home, app)).toBe(fs.realpathSync(jdk));
    expect(() => checkWorkspace(sdk, home, app)).toThrow();
    expect(() => checkWorkspace(jdk, home, app)).toThrow();
    expect(() => checkDependency(path.join(home, "Library"), home, app)).toThrow();
    expect(() => checkDependency(path.join(home, ".ssh"), home, app)).toThrow();
    expect(suggestedDependencies(home)).toEqual([fs.realpathSync(m2), fs.realpathSync(sdk), fs.realpathSync(jdk)]);
  });

  it("关闭端口映射不会触发网络重新检查", async () => {
    const daemon = createDaemon();
    await daemon.up();
    daemon.updateConfig({ forwardPorts: false });
    expect(daemon.gate.mode).toBe("open");
    expect(daemon.status().config.forwardPorts).toBe(false);
    expect(daemon.status().ports).toEqual([]);
  });

  it("用户修改会话名称后不再被自动标题覆盖", async () => {
    const daemon = createDaemon();
    daemon.sessions.add({ id: "s1", agent: "claude", cwd: workspace, title: "旧标题", accountId: "a1" });
    daemon.setSessionTitle("s1", "  我的会话  ");
    expect(daemon.status().sessions[0]).toMatchObject({ id: "s1", title: "我的会话", titleLocked: true });
    expect(() => daemon.setSessionTitle("s1", "   ")).toThrow(/不能为空/);
    daemon.sessions.update("s1", { title: daemon.sessions.get("s1")!.titleLocked ? daemon.sessions.get("s1")!.title : "自动标题" });
    expect(daemon.sessions.get("s1")?.title).toBe("我的会话");
  });

  it("CLI 标题写入记录，用户改过的名称和更新时间保持不变", () => {
    const daemon = createDaemon();
    daemon.sessions.add({ id: "s1", agent: "cursor", cwd: workspace, title: "", accountId: "a1" });
    const before = daemon.sessions.get("s1")!.updatedAt;
    daemon.rememberSessionTitle("s1", "  Mac Code Deployment  ");
    expect(daemon.sessions.get("s1")).toMatchObject({ title: "Mac Code Deployment", updatedAt: before });
    daemon.rememberSessionTitle("missing", "不会写入");
    daemon.setSessionTitle("s1", "我的会话");
    const lockedAt = daemon.sessions.get("s1")!.updatedAt;
    daemon.rememberSessionTitle("s1", "另一个名称");
    expect(daemon.sessions.get("s1")).toMatchObject({ title: "我的会话", titleLocked: true, updatedAt: lockedAt });
  });

  it("虚拟机 CPU、内存、硬盘或交换区变化后需要重启", async () => {
    const daemon = createDaemon();
    await daemon.up();
    const current = daemon.status().config.vm;
    await daemon.updateConfig({ vm: { ...current, memoryMiB: current.memoryMiB === 4096 ? 6144 : 4096 } });
    expect(daemon.status().vm.needsRestart).toBe(false);
    expect(daemon.status().vm.appliedMemoryMiB).toBe(daemon.status().config.vm.memoryMiB);
    await daemon.updateConfig({ vm: { ...daemon.status().config.vm, swapGiB: current.swapGiB === 8 ? 4 : 8 } });
    expect(daemon.status().vm.needsRestart).toBe(false);
    expect(daemon.status().vm.appliedSwapGiB).toBe(daemon.status().config.vm.swapGiB);
  });

  it("已有项目下新增子项目不需要重启，新增其他项目后自动重启", async () => {
    const daemon = createDaemon();
    const root = tempDir("root-");
    await daemon.updateConfig({ workspaces: [...daemon.status().config.workspaces, root] });
    await daemon.up();
    expect(daemon.status().vm.needsRestart).toBe(false);
    expect(daemon.status().vm.workspaces).toEqual(outermostDirs([workspace, root]));

    const inside = fs.mkdtempSync(path.join(root, "proj-"));
    await daemon.updateConfig({ workspaces: [...daemon.status().config.workspaces, inside] });
    expect(daemon.status().vm.needsRestart).toBe(false);
    expect(daemon.status().config.workspaces).toContain(fs.realpathSync(inside));
    expect(daemon.status().vm.workspaces).toEqual(outermostDirs([workspace, root]));

    const outside = tempDir("out-");
    await daemon.updateConfig({ workspaces: [...daemon.status().config.workspaces, outside] });
    expect(daemon.status().vm.needsRestart).toBe(false);
  });

  it("支持运行中增减目录时不重启，失败后退回重启", async () => {
    let starts = 0;
    let fail = false;
    const daemon = createDaemon((vm) => {
      const start = vm.start.bind(vm);
      vm.start = async (config) => {
        starts++;
        await start(config);
      };
      Object.assign(vm, {
        liveShares: true,
        syncWorkspaces: async (dirs: string[]) => {
          if (fail) throw new Error("挂不上");
          vm.mountedWorkspaces = outermostDirs(dirs);
        },
      });
    });
    await daemon.up();
    expect(daemon.status().vm.liveShares).toBe(true);
    const extra = fs.realpathSync(tempDir("live-"));
    await daemon.updateConfig({ workspaces: [workspace, extra] });
    expect(daemon.status().vm.workspaces).toEqual(outermostDirs([workspace, extra]));
    await daemon.updateConfig({ workspaces: [workspace] });
    expect(daemon.status().vm.workspaces).toEqual([workspace]);
    expect(starts).toBe(1);

    fail = true;
    await daemon.updateConfig({ workspaces: [workspace, extra] });
    expect(starts).toBe(2);
    expect(daemon.status().vm.workspaces).toEqual(outermostDirs([workspace, extra]));
    expect(daemon.status().vm.needsRestart).toBe(false);
  });

  it("调整项目分组不会重启虚拟机，新增项目会补进分组树", async () => {
    const daemon = createDaemon();
    await daemon.up();
    const grouped = moveProjectToGroup(addProjectGroup(daemon.status().config.projectTree, "工作", undefined, "g1"), workspace, "g1");
    await daemon.updateConfig({ projectTree: grouped });
    expect(daemon.status().vm.needsRestart).toBe(false);
    expect(daemon.status().config.projectTree).toEqual([{ type: "group", id: "g1", name: "工作", children: [{ type: "project", path: workspace }] }]);

    const extra = tempDir("proj-");
    await daemon.updateConfig({ workspaces: [...daemon.status().config.workspaces, extra] });
    expect(daemon.status().config.projectTree).toEqual([
      { type: "group", id: "g1", name: "工作", children: [{ type: "project", path: workspace }] },
      { type: "project", path: fs.realpathSync(extra) },
    ]);
  });

  it("依赖目录变化后需要重启虚拟机，且不会当成项目目录", async () => {
    const daemon = createDaemon();
    await daemon.up();
    const dep = tempDir("m2-");
    await daemon.updateConfig({ dependencies: [dep] });
    expect(daemon.status().vm.needsRestart).toBe(false);
    expect(daemon.status().config.dependencies).toEqual([fs.realpathSync(dep)]);
    expect(daemon.status().config.workspaces).toEqual([workspace]);
  });

  it("开启本机编译时自动挂载缓存目录，关闭后移除，新生成的缓存不打断会话", async () => {
    const home = tempDir("home-");
    vi.stubEnv("HOME", home);
    try {
      const m2 = path.join(home, ".m2", "repository");
      fs.mkdirSync(m2, { recursive: true });
      const daemon = createDaemon();
      await daemon.up();
      expect(daemon.status().vm.dependencies).toEqual([]);
      const bridge = daemon.status().config.hostBridge;
      await daemon.updateConfig({ hostBridge: { ...bridge, hostBuild: true } });
      expect(daemon.status().vm.dependencies).toEqual([fs.realpathSync(m2)]);
      expect(daemon.status().config.dependencies).toEqual([]);

      fs.mkdirSync(path.join(home, ".npm"));
      expect(daemon.status().vm.needsRestart).toBe(false);

      await daemon.updateConfig({ hostBridge: { ...bridge, hostBuild: false } });
      expect(daemon.status().vm.dependencies).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("依赖目录被清理后仍能添加项目", async () => {
    const daemon = createDaemon();
    await daemon.up();
    const dep = tempDir("gradle-");
    await daemon.updateConfig({ dependencies: [dep] });
    const savedDep = daemon.status().config.dependencies;
    fs.rmSync(dep, { recursive: true, force: true });
    const project = tempDir("proj-");
    const current = daemon.status().config.workspaces;
    await daemon.updateConfig({ workspaces: [...current, project] });
    expect(daemon.status().config.workspaces).toEqual([...current, fs.realpathSync(project)]);
    expect(daemon.status().config.dependencies).toEqual(savedDep);
  });

  it("从安装输出解析进度百分比", () => {
    expect(parseInstallOutput(" 45  1234   45   555    0     0").progress).toBe(45);
    expect(parseInstallOutput("Progress: [ 67%]").progress).toBe(67);
    expect(parseInstallOutput("Downloading Codex CLI\n").message).toBe("Downloading Codex CLI");
  });

  it("工具安装不打断网络放行，未装好的工具不能开会话", async () => {
    const gate = new Gate();
    const vm = new FakeVm(gate);
    vm.missing = ["claude"];
    let release!: () => void;
    vm.holdInstall = new Promise<void>((resolve) => {
      release = resolve;
    });
    const daemon = new Daemon({
      gate,
      vm,
      probes: {
        sampleExit: async () => EXIT_IP,
        locate: async (_dialer, ip) => location(ip),
        sampleTarget: async (_dialer, host) => ({ url: `https://${host}/cdn-cgi/trace`, ip: EXIT_IP, country: "US" }),
      },
      exec: async () => JSON.stringify({ loggedIn: false, windows: [] }),
      ports: new NoopPortForwarder(),
    });
    daemons.push(daemon);
    addAccount(daemon, "A", "a");
    try {
      await daemon.up();
      expect(daemon.phase).toBe("ready");
      expect(daemon.gate.mode).toBe("open");
      await vi.waitFor(() => expect(daemon.status().vm.install.claude.state).toBe("installing"));
      expect(daemon.status().vm.install.claude.progress).toBe(20);
      await expect(daemon.startSession(session())).rejects.toThrow(/尚未安装/);
      await daemon.checkNow();
      expect(daemon.phase).toBe("ready");
      expect(daemon.gate.mode).toBe("open");
      release();
      await vi.waitFor(() => expect(daemon.installed.claude).toBe(true));
      expect(daemon.status().vm.install.claude.state).toBe("installed");
      const run = await daemon.startSession(session());
      daemon.closeSession(run.sessionId);
    } finally {
      release();
    }
  });

  it("Codex 重启后续接原来的 thread，而不是新开会话", async () => {
    const createdAt = Date.now();
    const original = "01a2a357-e162-7313-b485-6299f602c943";
    const restarted = "01a2a5b9-92c4-7611-9080-56fe9814a2d5";
    const gate = new Gate();
    const daemon = new Daemon({
      gate,
      vm: new FakeVm(gate),
      probes: {
        sampleExit: async () => EXIT_IP,
        locate: async (_dialer, ip) => location(ip),
        sampleTarget: async (_dialer, host) => ({ url: `https://${host}/`, ip: EXIT_IP, country: "US" }),
      },
      exec: async (command) => {
        const id = /usage\.js (?:claude|cursor|codex) (\S+)/.exec(command)?.[1];
        if (id) return JSON.stringify(usage[id] ?? { loggedIn: false, windows: [] });
        if (command.includes("rollout-")) {
          return [
            JSON.stringify({
              payload: {
                id: original,
                cwd: workspace,
                timestamp: new Date(createdAt + 3_000).toISOString(),
              },
            }),
            JSON.stringify({
              payload: {
                id: restarted,
                cwd: workspace,
                timestamp: new Date(createdAt + 3_600_000).toISOString(),
              },
            }),
          ].join("\n");
        }
        return "{}";
      },
      ports: new NoopPortForwarder(),
    });
    daemons.push(daemon);
    const account = daemon.accounts.add("codex", "X");
    daemon.accounts.update(account.id, { loggedIn: true, identity: "x" });
    usage[account.id] = { loggedIn: true, identity: "x", windows: [{ name: "5h", used: 10 }] };
    await daemon.up();
    const run = await daemon.startSession({ agent: "codex", cwd: workspace, args: [] });
    daemon.sessions.update(run.sessionId, { nativeId: undefined, lastRunId: run.runId });
    const resumed = await daemon.startSession({ agent: "codex", cwd: workspace, args: [], resume: run.sessionId });
    expect(daemon.sessions.get(run.sessionId)?.nativeId).toBe(original);
    expect(resumed.remoteCommand).toContain("'--resume'");
    expect(resumed.remoteCommand).toContain(`'--native' '${original}'`);
    expect(resumed.remoteCommand).not.toContain(restarted);
  });

  it("记下赠送的重置次数，没查到时沿用，换了身份或退出登录就清掉", async () => {
    const daemon = createDaemon();
    const account = addAccount(daemon, "A", "a");
    await daemon.up();
    await daemon.refreshUsage(account.id);
    const resets = { available: 1, items: [{ kind: "full", count: 1, expiresAt: null }] };
    const base = { loggedIn: true, identity: "a", windows: [{ name: "5h", used: 10 }] };
    usage[account.id] = { ...base, resets };
    expect((await daemon.refreshUsage(account.id, true)).resets).toEqual(resets);
    usage[account.id] = base;
    expect((await daemon.refreshUsage(account.id)).resets).toEqual(resets);
    usage[account.id] = { ...base, identity: "b" };
    expect((await daemon.refreshUsage(account.id)).resets).toBeUndefined();
    usage[account.id] = { ...base, resets };
    await daemon.refreshUsage(account.id);
    usage[account.id] = { loggedIn: false, identity: "", windows: [] };
    expect((await daemon.refreshUsage(account.id)).resets).toBeUndefined();
  });

  it("通过对应 CLI 列出模型，换环境工具时清空旧模型", async () => {
    const daemon = createDaemon();
    addAccount(daemon, "A", "a");
    await daemon.up();
    await expect(daemon.listModels("claude")).resolves.toEqual({ agent: "claude", models: [{ id: "haiku", name: "Haiku" }] });
    await daemon.updateConfig({ envAgent: "claude", envModel: "haiku" });
    expect(daemon.config.envModel).toBe("haiku");
    await daemon.updateConfig({ envAgent: "cursor" });
    expect(daemon.config).toMatchObject({ envAgent: "cursor", envModel: "" });
  });

  it("按 dep 标签挂载，并把家目录缓存链到虚拟机用户目录", () => {
    const home = tempDir("home-");
    const m2 = path.join(home, ".m2", "repository");
    fs.mkdirSync(m2, { recursive: true });
    expect(dependencyShares([m2])).toEqual([{ tag: "dep0", path: fs.realpathSync(m2) }]);
    expect(dependencyShares([m2, path.join(home, ".gradle", "caches")])).toEqual([{ tag: "dep0", path: fs.realpathSync(m2) }]);
    const script = dependencyLinkScript([fs.realpathSync(m2)], home, "/home/cage");
    expect(script).toContain("/home/cage/.m2/repository");
    expect(script).toContain("/home/cage/.cage/dependencies.json");
  });
});
