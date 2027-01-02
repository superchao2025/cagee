import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkWorkspace, defaultConfig, saveConfig } from "../src/core/config";
import { Daemon, type Run } from "../src/core/daemon";
import { Gate } from "../src/core/gateway/gate";
import { AGENTS } from "../src/core/gateway/policy";
import { flattenKubeconfig } from "../src/core/kubeconfig";
import { ensureDirs } from "../src/core/paths";
import { NoopPortForwarder } from "../src/core/ports";
import {
  ACTION_TITLE,
  actionFlags,
  actionPrompt,
  cleanSerials,
  defaultQuickTask,
  normalizeQuickTask,
  DEPLOY_ACTIONS,
  followUpInput,
  isAppDir,
  isDeployAction,
  isQuickAction,
  k8sStageOf,
  listedK8sEnvs,
  LOW_MODEL,
  promptError,
  quickTaskOf,
  repairQuickTask,
  scriptPath,
  type DeviceAction,
  type QuickAction,
} from "../src/core/quickActions";
import { buildCommand } from "../src/guest/run";
import { EXIT_IP, FakeVm, location, tempDir } from "./helpers";

describe("快捷操作的启动参数", () => {
  it("新会话保留模型、权限参数和提示词", () => {
    const prompt = actionPrompt("start", false);
    for (const agent of AGENTS) {
      const command = buildCommand(agent, "id-1", false, [...actionFlags("start", agent, defaultQuickTask()), prompt]);
      expect(command).toContain(LOW_MODEL[agent]);
      expect(command.at(-1)).toBe(prompt);
    }
  });

  it("续接时保留模型和权限参数，不重发提示词", () => {
    const prompt = actionPrompt("commit", true);
    for (const agent of AGENTS) {
      const flags = actionFlags("commit", agent, defaultQuickTask());
      const command = buildCommand(agent, "id-1", true, [...flags, prompt], false, undefined, "native-1");
      // Grok 续接时沿用创建会话时的沙箱。
      for (const flag of flags.filter((item) => agent !== "cursor" || !["--sandbox", "off"].includes(item))) expect(command).toContain(flag);
      expect(command).not.toContain(prompt);
    }
  });

  it("只有提交并推送会推送，推送走 Mac", () => {
    expect(actionPrompt("push", true)).toContain("mac git push");
    expect(actionPrompt("commit", true)).not.toContain("mac git push");
    expect(actionPrompt("commit", true)).toContain("不要推送");
    for (const action of Object.keys(ACTION_TITLE) as QuickAction[]) expect(followUpInput(action, true)).not.toContain("\n");
  });

  it("提交前编译前端，产物和源码一起提交", () => {
    for (const action of ["commit", "push"] as QuickAction[]) {
      expect(actionPrompt(action, true)).toContain("build <仓库>");
      expect(actionPrompt(action, true)).toContain("编译产物和源码放在同一个提交里");
    }
  });

  it("提交范围按忽略文件处理，由 agent 补全忽略项，不向用户确认", () => {
    for (const action of ["commit", "push"] as QuickAction[]) {
      const prompt = actionPrompt(action, true);
      expect(prompt).toContain("没有 .gitignore 就创建");
      expect(prompt).toContain("被忽略的一律不提交");
      expect(prompt).not.toContain("先问我");
    }
  });

  it("任务遇到问题由 agent 解决，不停下来", () => {
    for (const action of Object.keys(ACTION_TITLE) as QuickAction[]) {
      const prompt = actionPrompt(action, true);
      expect(prompt).toContain("过程中的问题都由你解决");
      expect(prompt).not.toContain("并停下");
      expect(prompt).not.toContain("时停下");
    }
    expect(actionPrompt("push", true)).toContain("pull <仓库>");
    expect(actionPrompt("commit", true)).not.toContain("pull <仓库>");
  });

  it("每个固定流程的动作复用自己的脚本，报错才修改", () => {
    for (const action of (Object.keys(ACTION_TITLE) as QuickAction[]).filter((item) => item !== "resolve")) {
      const prompt = actionPrompt(action, true);
      const script = scriptPath(action === "push" ? "commit" : action);
      expect(prompt).toContain(`bash ${script}`);
      expect(prompt).toContain("执行成功时不要改脚本");
      expect(prompt).toContain("处理后重跑脚本");
      expect(prompt).toContain("退出码 2");
      expect(followUpInput(action, true)).toContain(script);
    }
    expect(actionPrompt("resolve", true)).not.toContain(".cagemate/scripts");
  });

  it("kubeconfig 里的证书文件会收成内嵌数据", () => {
    const dir = tempDir("kube-flat-");
    const ca = path.join(dir, "ca.crt");
    fs.writeFileSync(ca, "CA");
    const text = ["apiVersion: v1", "clusters:", "- cluster:", "    certificate-authority: ca.crt", "    server: https://k.example.com"].join("\n");
    expect(flattenKubeconfig(text, dir)).toContain(`certificate-authority-data: ${Buffer.from("CA").toString("base64")}`);
    expect(flattenKubeconfig("    certificate-authority-data: abc\n", dir)).toContain("certificate-authority-data: abc");
  });

  it("部署环境按类型和名称排列，同一类型可以有多套", () => {
    const env = (name: string, stage: string) => ({ id: name, name, stage, kubeconfig: "/k/config", context: "", namespace: "", profile: "", projectProfiles: {} });
    expect(listedK8sEnvs([env("生产-主站", "生产"), env("测试-华东", "测试"), env("测试-华北", "测试")]).map((item) => item.name)).toEqual([
      "测试-华北",
      "测试-华东",
      "生产-主站",
    ]);
    expect(k8sStageOf({ name: "线上-主站", stage: "线上" })).toBe("生产");
    expect(k8sStageOf({ name: "线上" })).toBe("生产");
  });

  it("改过的提示词优先，部署环境的信息接在后面", () => {
    const env = { id: "e1", name: "staging", stage: "测试", kubeconfig: "/k/config", context: "", namespace: "web", profile: "qa", projectProfiles: {} };
    const options = { prompts: { "deploy-env": "按我的流程部署", start: "只启动后端" }, target: { env, profile: "qa" } };
    expect(actionPrompt("start", true, options)).toBe("只启动后端");
    const prompt = actionPrompt("deploy-env", true, options);
    expect(prompt.startsWith("按我的流程部署\n")).toBe(true);
    for (const value of ["staging", "/k/config", "qa"]) expect(prompt).toContain(value);
    expect(prompt).not.toContain("web");
    expect(followUpInput("deploy-env", true, options)).not.toContain("\n");
    expect(promptError("--yolo")).not.toBe("");
    expect(promptError("a\u001bb")).not.toBe("");
    expect(promptError("第一行\n第二行")).toBe("");
  });

  it("一次部署多个设备目标时合成一条指令，各目标保留自己的提示词", () => {
    const options = { prompts: { "deploy-ios": "装到我的手机" }, devices: ["deploy-android", "deploy-ios"] as DeviceAction[] };
    const prompt = actionPrompt("deploy-android", true, options);
    expect(prompt).toContain("【目标 1：部署到 Android 真机】");
    expect(prompt).toContain("bash .cagemate/scripts/deploy-android.sh");
    expect(prompt).toContain("【目标 2：部署到 iOS 真机】\n装到我的手机");
    expect(followUpInput("deploy-android", true, options)).not.toContain("\n");
    expect(actionPrompt("deploy-ios", true, { ...options, devices: ["deploy-ios"] })).toBe("装到我的手机");
  });

  it("选中的真机编号接在对应目标后面，格式不对的丢掉", () => {
    const serials = cleanSerials({ "deploy-android": ["abc123", "-x", "a b"], "deploy-mac": ["mac"] });
    expect(serials).toEqual({ "deploy-android": ["abc123"] });
    const prompt = actionPrompt("deploy-android", true, { devices: ["deploy-android"], serials });
    expect(prompt).toContain("本次选中的真机：abc123。每台各执行一次 bash .cagemate/scripts/deploy-android.sh <设备编号>");
  });

  it("子目录里的应用用自己的脚本，并在指令里写明只部署它", () => {
    const prompt = actionPrompt("deploy-ios", true, { app: "apps/my app" });
    expect(prompt).toContain("bash '.cagemate/scripts/apps/my app/deploy-ios.sh'");
    expect(prompt).toContain("项目子目录 'apps/my app'");
    expect(actionPrompt("deploy-env", true, { app: "order" })).toContain(".cagemate/scripts/order/deploy-env.sh");
    for (const bad of ["../x", "/etc", "a//b", "-x", "a'b", "a$(id)"]) expect(isAppDir(bad)).toBe(false);
    expect(isAppDir("服务/order")).toBe(true);
  });

  it("配置的工具没有可用账号时改配置", () => {
    const settings = defaultQuickTask();
    expect(repairQuickTask(settings, () => true)).toBeUndefined();
    expect(repairQuickTask(settings, () => false)).toBeUndefined();
    expect(repairQuickTask(settings, (agent) => agent === "cursor")).toEqual({ agent: "cursor", model: LOW_MODEL.cursor });
    expect(settings.agent).toBe("codex");
    expect(quickTaskOf("push")).toBe("commit");
    expect(normalizeQuickTask({ start: { agent: "claude", model: "haiku" }, commit: { agent: "cursor", model: "composer-2.5" } })).toEqual({
      agent: "claude",
      model: "haiku",
    });
  });

  it("没开启在 Mac 上编译时，脚本约定里不出现 Mac 脚本", () => {
    expect(actionPrompt("start", true)).toContain("mac ./.cagemate/scripts/start.mac.sh");
    expect(actionPrompt("start", false)).not.toContain(".mac.sh");
    expect(actionPrompt("commit", true)).not.toContain(".mac.sh");
  });

  it("claude 免确认时可以写脚本", () => {
    const flags = actionFlags("start", "claude", defaultQuickTask()).join(" ");
    expect(flags).toContain("Write");
    expect(flags).toContain("Edit");
  });

  it("默认都用 codex；换工具接手时用那个工具的低档模型", () => {
    const settings = defaultQuickTask();
    expect(settings).toEqual({ agent: "codex", model: LOW_MODEL.codex });
    settings.agent = "claude";
    settings.model = "sonnet";
    expect(actionFlags("deploy-ios", "claude", settings)).toContain("sonnet");
    expect(actionFlags("deploy-mac", "codex", settings)).toContain(LOW_MODEL.codex);
    settings.agent = "codex";
    settings.model = "";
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
    process.env.CAGEMATE_HOME = tempDir();
    ensureDirs();
    workspace = checkWorkspace(tempDir("ws-"));
    execFileSync("git", ["init", "-q", workspace]);
    execFileSync("git", ["-C", workspace, "config", "user.name", "Tester"]);
    execFileSync("git", ["-C", workspace, "config", "user.email", "tester@example.com"]);
    const config = defaultConfig();
    config.workspaces = [workspace];
    config.quickTasks = { agent: "claude", model: "haiku" };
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
    expect(daemon.sessions.get(run.sessionId)).toMatchObject({ action: "commit", title: "提交和推送", titleLocked: true });

    const resumed = await daemon.startSession({ agent: "claude", cwd: workspace, args: [], resume: run.sessionId });
    expect(argsOf(resumed)).toEqual([...flags, "--resume", run.sessionId]);
  });

  it("在对话里执行内置任务：给出指令和模型，对话记为内置任务", async () => {
    expect(daemon.prepareChatTask({ agent: "claude", action: "commit" })).toEqual({ label: "提交代码", prompt: actionPrompt("commit", false), model: "haiku" });
    expect(daemon.prepareChatTask({ agent: "codex", action: "start" }).model).toBe("gpt-6-luna");
    expect(() => daemon.prepareChatTask({ agent: "claude", action: "deploy-ios" })).toThrow(/在 Mac 上编译和安装/);
    expect(() => daemon.prepareChatTask({ agent: "claude" })).toThrow(/快捷操作无效/);

    const run = await daemon.startChat({ agent: "claude", cwd: workspace, action: "commit" });
    expect(run.builtin).toEqual({ model: "haiku" });
    expect(run.remoteCommand).toContain("'GIT_AUTHOR_NAME=Tester'");
    expect(daemon.sessions.get(run.sessionId)).toMatchObject({ ui: "chat", action: "commit", title: "提交和推送", titleLocked: true });
    daemon.updateChatSession(run.sessionId, { title: "别的" });
    expect(daemon.sessions.get(run.sessionId)?.title).toBe("提交和推送");
    expect(daemon.prepareChatTask({ agent: "claude", action: "push", chainId: run.chainId }).label).toBe("提交并推送");
    expect(() => daemon.prepareChatTask({ agent: "claude", action: "start", chainId: run.chainId })).toThrow();
    expect((await daemon.startChat({ agent: "claude", cwd: workspace, chainId: run.chainId })).remoteCommand).toContain("'GIT_AUTHOR_NAME=Tester'");

    daemon.config.hostBridge.hostBuild = true;
    expect(daemon.prepareChatTask({ agent: "claude", action: "deploy-mac", target: { devices: ["deploy-mac", "deploy-ios"], app: "web" } }).label).toBe("部署到 Mac、部署到 iOS 真机 · web");

    expect(daemon.prepareChatTask({ agent: "claude", mcpInstall: "装一个" }).prompt).toContain("装一个");
    const mcp = await daemon.startChat({ agent: "claude", cwd: "", mcpInstall: true });
    expect(daemon.sessions.get(mcp.sessionId)).toMatchObject({ ui: "chat", mcpInstall: true, title: "添加 MCP 服务", cwd: "/Users/cagee-agent" });
    expect((await daemon.startChat({ agent: "claude", cwd: workspace })).builtin).toBeUndefined();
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

    const devices: DeviceAction[] = ["deploy-android", "deploy-ios"];
    const both = await daemon.startSession({ agent: "claude", cwd: workspace, args: [], action: "deploy-android", target: { devices } });
    expect(argsOf(both).at(-1)).toBe(actionPrompt("deploy-android", true, { devices }));
  });

  it("可以修改快捷任务，拒绝无效的模型名", async () => {
    await daemon.updateConfig({ quickTasks: { agent: "claude", model: "opus" } });
    expect(daemon.config.quickTasks).toEqual({ agent: "claude", model: "opus" });
    await expect(daemon.updateConfig({ quickTasks: { agent: "claude", model: "--yolo" } })).rejects.toThrow(/模型名无效/);
  });

  it("账号变化后快捷任务只指向可用的工具，且不能改成没账号的工具", async () => {
    await daemon.refreshUsage(daemon.accounts.list("claude")[0]!.id);
    expect(daemon.config.quickTasks).toEqual({ agent: "claude", model: "haiku" });
    await expect(daemon.updateConfig({ quickTasks: { agent: "cursor", model: "" } })).rejects.toThrow(/已登录账号/);
  });

  it("部署到服务端要有存在的环境和 kubeconfig；提示词可以改和恢复默认", async () => {
    daemon.config.hostBridge.hostBuild = true;
    const deploy = (envId: string) =>
      daemon.startSession({ agent: "claude", cwd: workspace, args: [], action: "deploy-env", target: { envId, profile: "qa" } });
    await expect(deploy("missing")).rejects.toThrow(/找不到这个部署环境/);

    const kubeconfig = path.join(tempDir("kube-"), "config");
    fs.writeFileSync(kubeconfig, "apiVersion: v1\n");
    const env = { id: "e1", name: "staging", stage: "测试", kubeconfig, context: "", namespace: "", profile: "qa", projectProfiles: {} };
    await daemon.updateConfig({ k8sEnvs: [env], quickPrompts: { "deploy-env": "自定义部署" } });
    const run = await deploy("e1");
    expect(argsOf(run).at(-1)).toContain("自定义部署\n本次目标环境：");
    expect(daemon.sessions.get(run.sessionId)).toMatchObject({ action: "deploy-env", title: "部署" });

    await daemon.updateConfig({ quickPrompts: { "deploy-env": "" } });
    expect(daemon.config.quickPrompts).toEqual({});
    await expect(daemon.updateConfig({ k8sEnvs: [env, { ...env, id: "e2" }] })).rejects.toThrow(/同名环境/);
    await expect(daemon.updateConfig({ k8sEnvs: [{ ...env, kubeconfig: "config" }] })).rejects.toThrow(/完整路径/);
  });

  it("普通会话不带这些参数", async () => {
    const run = await daemon.startSession({ agent: "claude", cwd: workspace, args: [] });
    expect(argsOf(run)).toEqual([]);
    expect(run.remoteCommand).not.toContain("GIT_AUTHOR_NAME");
  });
});
