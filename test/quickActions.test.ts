import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkWorkspace, defaultConfig, saveConfig } from "../src/core/config";
import { Daemon, type Run } from "../src/core/daemon";
import { Gate } from "../src/core/gateway/gate";
import { AGENTS } from "../src/core/gateway/policy";
import { ensureDirs } from "../src/core/paths";
import { NoopPortForwarder } from "../src/core/ports";
import {
  ACTION_TITLE,
  actionFlags,
  actionPrompt,
  defaultQuickTasks,
  DEPLOY_ACTIONS,
  followUpInput,
  isQuickAction,
  LOW_MODEL,
  resolveQuickAgent,
  scriptPath,
  type QuickAction,
} from "../src/core/quickActions";
import { buildCommand } from "../src/guest/run";
import { EXIT_IP, FakeVm, location, tempDir } from "./helpers";

describe("快捷操作的启动参数", () => {
  it("新会话保留模型、权限参数和提示词", () => {
    const prompt = actionPrompt("start", false);
    for (const agent of AGENTS) {
      const command = buildCommand(agent, "id-1", false, [...actionFlags("start", agent, defaultQuickTasks()), prompt]);
      expect(command).toContain(LOW_MODEL[agent]);
      expect(command.at(-1)).toBe(prompt);
    }
  });

  it("续接时保留模型和权限参数，不重发提示词", () => {
    const prompt = actionPrompt("commit", true);
    for (const agent of AGENTS) {
      const flags = actionFlags("commit", agent, defaultQuickTasks());
      const command = buildCommand(agent, "id-1", true, [...flags, prompt], false, undefined, "native-1");
      for (const flag of flags) expect(command).toContain(flag);
      expect(command).not.toContain(prompt);
    }
  });

  it("推送方式跟随在 Mac 上编译的开关", () => {
    expect(actionPrompt("commit", true)).toContain("mac git push");
    expect(actionPrompt("commit", false)).not.toContain("mac git push");
    for (const action of Object.keys(ACTION_TITLE) as QuickAction[]) expect(followUpInput(action, true)).not.toContain("\n");
  });

  it("每个动作复用自己的脚本，报错才修改", () => {
    for (const action of Object.keys(ACTION_TITLE) as QuickAction[]) {
      const prompt = actionPrompt(action, true);
      expect(prompt).toContain(`bash ${scriptPath(action)}`);
      expect(prompt).toContain("执行成功时不要改脚本");
      expect(prompt).toContain("修改脚本后重跑");
      expect(prompt).toContain("退出码 2");
      expect(followUpInput(action, true)).toContain(scriptPath(action));
    }
  });

  it("配置的工具不可用时换一个可用的", () => {
    expect(resolveQuickAgent("codex", () => true)).toBe("codex");
    expect(resolveQuickAgent("codex", (agent) => agent === "cursor")).toBe("cursor");
    expect(resolveQuickAgent("cursor", (agent) => agent !== "cursor")).toBe("codex");
    expect(resolveQuickAgent("codex", () => false)).toBeUndefined();
  });

  it("没开启在 Mac 上编译时，脚本约定里不出现 Mac 脚本", () => {
    expect(actionPrompt("start", true)).toContain("mac ./.cagee/scripts/start.mac.sh");
    expect(actionPrompt("start", false)).not.toContain(".mac.sh");
    expect(actionPrompt("commit", true)).not.toContain(".mac.sh");
  });

  it("claude 免确认时可以写脚本", () => {
    const flags = actionFlags("start", "claude", defaultQuickTasks()).join(" ");
    expect(flags).toContain("Write");
    expect(flags).toContain("Edit");
  });

  it("默认都用 codex；部署共用一项；换工具接手时用那个工具的低档模型", () => {
    const settings = defaultQuickTasks();
    expect(Object.values(settings).map((item) => item.agent)).toEqual(["codex", "codex", "codex"]);
    settings.deploy = { agent: "claude", model: "sonnet" };
    expect(actionFlags("deploy-ios", "claude", settings)).toContain("sonnet");
    expect(actionFlags("deploy-mac", "codex", settings)).toContain(LOW_MODEL.codex);
    settings.commit = { agent: "codex", model: "" };
    expect(actionFlags("commit", "codex", settings)).not.toContain("--model");
  });

  it("每个部署目标有自己的指令，且只识别已知动作", () => {
    expect(actionPrompt("deploy-mac", true)).toContain("/Applications");
    expect(actionPrompt("deploy-android", true)).toContain("adb devices");
    expect(actionPrompt("deploy-ios", true)).toContain("xcrun devicectl list devices");
    expect(actionPrompt("deploy-android-emulator", true)).toContain("emulator -list-avds");
    expect(actionPrompt("deploy-ios-simulator", true)).toContain("xcrun simctl list devices");
    for (const action of DEPLOY_ACTIONS) expect(isQuickAction(action)).toBe(true);
    expect(isQuickAction("toString")).toBe(false);
  });
});

describe("快捷操作会话", () => {
  let workspace: string;
  let daemon: Daemon;

  beforeEach(async () => {
    process.env.CAGEE_HOME = tempDir();
    ensureDirs();
    workspace = checkWorkspace(tempDir("ws-"));
    execFileSync("git", ["init", "-q", workspace]);
    execFileSync("git", ["-C", workspace, "config", "user.name", "Tester"]);
    execFileSync("git", ["-C", workspace, "config", "user.email", "tester@example.com"]);
    const config = defaultConfig();
    config.workspaces = [workspace];
    config.quickTasks.commit = { agent: "claude", model: "haiku" };
    saveConfig(config);
    const gate = new Gate();
    daemon = new Daemon({
      gate,
      vm: new FakeVm(gate),
      probes: {
        sampleExit: async () => EXIT_IP,
        locate: async (_dialer, ip) => location(ip),
        sampleTarget: async (_dialer, host) => ({ url: `https://${host}/`, ip: EXIT_IP, country: "US" }),
      },
      exec: async () => JSON.stringify({ loggedIn: true, windows: [] }),
      ports: new NoopPortForwarder(),
    });
    const account = daemon.accounts.add("claude", "A");
    daemon.accounts.update(account.id, { loggedIn: true, identity: "a" });
    await daemon.up();
  });

  afterEach(async () => {
    await daemon.dispose();
  });

  const argsOf = (run: Run): string[] =>
    JSON.parse(Buffer.from(/'--args' '([^']*)'/.exec(run.remoteCommand)![1]!, "base64").toString("utf8")) as string[];

  it("带内置指令启动，固定标题，续接时补回参数", async () => {
    const run = await daemon.startSession({ agent: "claude", cwd: workspace, args: [], action: "commit" });
    const flags = actionFlags("commit", "claude", daemon.config.quickTasks);
    expect(argsOf(run)).toEqual([...flags, actionPrompt("commit", false)]);
    expect(run.remoteCommand).toContain("'GIT_AUTHOR_NAME=Tester'");
    expect(run.remoteCommand).toContain("'GIT_COMMITTER_EMAIL=tester@example.com'");
    expect(daemon.sessions.get(run.sessionId)).toMatchObject({ action: "commit", title: ACTION_TITLE.commit, titleLocked: true });

    const resumed = await daemon.startSession({ agent: "claude", cwd: workspace, args: [], resume: run.sessionId });
    expect(argsOf(resumed)).toEqual([...flags, "--resume", run.sessionId]);
  });

  it("没开启在 Mac 上编译时拒绝部署", async () => {
    await expect(daemon.startSession({ agent: "claude", cwd: workspace, args: [], action: "deploy-ios" })).rejects.toThrow(/在 Mac 上编译和安装/);
    expect(daemon.sessions.list()).toEqual([]);
  });

  it("部署会话续接时带上新目标的指令，标题不带目标", async () => {
    daemon.config.hostBridge.hostBuild = true;
    const run = await daemon.startSession({ agent: "claude", cwd: workspace, args: [], action: "deploy-mac" });
    expect(daemon.sessions.get(run.sessionId)).toMatchObject({ action: "deploy-mac", title: "部署" });

    const resumed = await daemon.startSession({ agent: "claude", cwd: workspace, args: [], resume: run.sessionId, action: "deploy-ios" });
    expect(resumed.sessionId).toBe(run.sessionId);
    expect(argsOf(resumed).slice(-3)).toEqual(["--resume", run.sessionId, actionPrompt("deploy-ios", true)]);
  });

  it("可以单独修改一项快捷任务，拒绝无效的模型名", async () => {
    await daemon.updateConfig({ quickTasks: { start: { agent: "claude", model: "opus" } } as never });
    expect(daemon.config.quickTasks.start).toEqual({ agent: "claude", model: "opus" });
    expect(daemon.config.quickTasks.deploy.agent).toBe("codex");
    await expect(daemon.updateConfig({ quickTasks: { start: { agent: "claude", model: "--yolo" } } as never })).rejects.toThrow(/模型名无效/);
  });

  it("普通会话不带这些参数", async () => {
    const run = await daemon.startSession({ agent: "claude", cwd: workspace, args: [] });
    expect(argsOf(run)).toEqual([]);
    expect(run.remoteCommand).not.toContain("GIT_AUTHOR_NAME");
  });
});
