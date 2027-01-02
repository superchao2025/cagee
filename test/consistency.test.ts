// 异步操作交错时的数据一致性。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_DOCUMENT, defaultConfig, loadConfig, saveConfig } from "../src/core/config";
import { CONFIG_CONFLICT } from "../src/core/configRevision";
import { Daemon } from "../src/core/daemon";
import { documentRevision } from "../src/core/db";
import { Gate } from "../src/core/gateway/gate";
import { ensureDirs } from "../src/core/paths";
import { NoopPortForwarder } from "../src/core/ports";
import { EXIT_IP, FakeVm, location, tempDir } from "./helpers";

let workspace: string;
let daemon: Daemon;
/** 不为空时，读取运行状态要等它放行。 */
let held: Promise<void> | undefined;
let runState: Record<string, unknown>;

beforeEach(async () => {
  process.env.CAGEMATE_HOME = tempDir();
  ensureDirs();
  workspace = tempDir("ws-");
  saveConfig({ ...defaultConfig(), workspaces: [workspace] });
  held = undefined;
  runState = { prompted: true, title: "标题" };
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
      if (/usage\.js /.test(command)) return JSON.stringify({ loggedIn: true, identity: "a", windows: [] });
      if (!command.includes(".cage/runs/")) return "";
      await held;
      return JSON.stringify(runState);
    },
    ports: new NoopPortForwarder(),
  });
  const account = daemon.accounts.add("claude", "A");
  daemon.accounts.update(account.id, { loggedIn: true, identity: "a" });
  await daemon.up();
});

afterEach(async () => {
  await daemon.dispose();
});

const session = () => ({ agent: "claude" as const, cwd: workspace, args: [] });

describe("会话操作交错", () => {
  it("旧运行的结束不改动已经续接的会话", async () => {
    const first = await daemon.startSession(session());
    const second = await daemon.startSession({ ...session(), resume: first.sessionId });
    runState = {};
    await daemon.endSession({ agent: "claude", runId: first.runId, sessionId: first.sessionId });
    expect(daemon.sessions.get(first.sessionId)?.lastRunId).toBe(second.runId);
  });

  it("续接排队期间用户停止会话，不再拉起", async () => {
    const run = await daemon.startSession(session());
    let release!: () => void;
    held = new Promise<void>((resolve) => (release = resolve));
    const ending = daemon.endSession({ agent: "claude", runId: run.runId, sessionId: run.sessionId });
    const resuming = daemon.startSession({ ...session(), resume: run.sessionId });
    daemon.stopSession(run.sessionId);
    release();
    await ending;
    await expect(resuming).rejects.toThrow(/停止或删除/);
    expect(daemon.sessions.get(run.sessionId)?.stopped).toBe(true);
  });
});

describe("配置版本", () => {
  it("基于旧版本的提交被拒绝，基于最新版本的通过", async () => {
    const stale = daemon.status().configRevision;
    await daemon.updateConfig({ switchMode: "off" });
    await expect(daemon.updateConfig({ forwardPorts: false }, stale)).rejects.toThrow(CONFIG_CONFLICT);
    expect(loadConfig().forwardPorts).toBe(true);
    await daemon.updateConfig({ forwardPorts: false }, documentRevision(CONFIG_DOCUMENT));
    expect(daemon.config).toMatchObject({ forwardPorts: false, switchMode: "off" });
  });

  it("别处写入的配置下次读取即生效", () => {
    expect(daemon.config.switchMode).toBe("ask");
    saveConfig({ ...loadConfig(), switchMode: "off" });
    expect(daemon.config.switchMode).toBe("off");
  });
});
