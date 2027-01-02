import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configCommand, type ConfigCommand } from "../src/core/agentConfig";
import { checkWorkspace, defaultConfig, saveConfig } from "../src/core/config";
import { Daemon } from "../src/core/daemon";
import { Gate } from "../src/core/gateway/gate";
import { handleBuild, type BuildContext } from "../src/core/hostBridge/build";
import { ensureDirs } from "../src/core/paths";
import { NoopPortForwarder } from "../src/core/ports";
import { GENERAL_AGENT_DIR } from "../src/core/quickActions";
import { bridgeScript } from "../src/core/vm/bridgeGuest";
import { FakeVm, tempDir } from "./helpers";

process.env.CAGEMATE_HOME = tempDir("cfg-home-");

const alive = () => false;

const changeOf = (command: ConfigCommand) => {
  if (!("change" in command)) throw new Error("应当是一个改动");
  return command.change;
};

describe("cagemate-config 命令解析", () => {
  const workspace = checkWorkspace(tempDir("cfg-ws-"));
  const config = { ...defaultConfig(), workspaces: [workspace] };
  const run = (...args: string[]) => configCommand(config, args, GENERAL_AGENT_DIR);

  it("查看当前值，没改过的提示词给默认内容", () => {
    expect(run("show")).toMatchObject({ output: expect.stringContaining("快捷任务：codex") });
    expect(run("show", "prompt", "start")).toMatchObject({ output: expect.stringContaining("请启动当前项目的所有服务") });
  });

  it("只开放白名单里的配置", () => {
    for (const args of [["set", "upstream", "system"], ["set", "workspaces", workspace], ["set", "vm", "cpus", "4"], ["workspace", "add", "/tmp"]]) {
      expect(() => run(...args)).toThrow("用法");
    }
  });

  it("生成各类改动", () => {
    expect(changeOf(run("set", "quick", "claude")).patch(config)).toEqual({ quickTasks: { agent: "claude", model: "haiku" } });
    expect(changeOf(run("set", "handoff", "cursor,claude,codex")).patch(config)).toEqual({ handoffOrder: ["cursor", "claude", "codex"] });
    expect(changeOf(run("reset", "prompt", "start")).patch(config)).toEqual({ quickPrompts: { start: "" } });
    const grouped = changeOf(run("group", "add", "后端")).patch(config);
    expect(grouped.projectTree?.some((node) => node.type === "group" && node.name === "后端")).toBe(true);
    const aliased = changeOf(run("alias", workspace, "主站")).patch(config);
    expect(JSON.stringify(aliased.projectTree)).toContain("主站");
  });

  it("部署环境按名称新增和修改", () => {
    const kubeconfig = path.join(tempDir("cfg-kube-"), "config");
    fs.writeFileSync(kubeconfig, "apiVersion: v1\n");
    const added = changeOf(run("k8s", "save", "dev", "--stage", "测试", "--kubeconfig", kubeconfig)).patch(config);
    expect(added.k8sEnvs).toMatchObject([{ name: "dev", stage: "测试", kubeconfig }]);
    const next = { ...config, k8sEnvs: added.k8sEnvs! };
    const updated = changeOf(configCommand(next, ["k8s", "save", "dev", "--stage", "预发"], GENERAL_AGENT_DIR)).patch(next);
    expect(updated.k8sEnvs).toMatchObject([{ id: added.k8sEnvs![0]!.id, stage: "预发", kubeconfig }]);
    expect(() => run("k8s", "save", "prod", "--stage", "生产")).toThrow("--kubeconfig");
    expect(() => run("k8s", "save", "prod", "--stage", "生产", "--kubeconfig", "/no/such/file")).toThrow("找不到");
  });

  it("拒绝确认框放不下的内容和不是项目的目录", () => {
    expect(() => run("set", "context", "a".repeat(4001))).toThrow("设置页");
    expect(() => run("alias", "/tmp/other", "x")).toThrow("还不是项目目录");
  });

  it("虚拟机里创建通用 Agent 目录并写入说明", () => {
    const script = bridgeScript({ bridge: config.hostBridge, hostHome: "/Users/x", context: "" });
    expect(script).toContain(`install -d -o cage -g cage -m 755 ${GENERAL_AGENT_DIR}`);
    expect(script).toContain(`${GENERAL_AGENT_DIR}/CLAUDE.md`);
    expect(script).toContain("cagemate-config show");
  });
});

describe("cagemate-config 需要确认", () => {
  let daemon: Daemon;

  beforeEach(() => {
    ensureDirs();
    saveConfig(defaultConfig());
    const gate = new Gate();
    daemon = new Daemon({ gate, vm: new FakeVm(gate), exec: async () => "", ports: new NoopPortForwarder() });
  });

  afterEach(async () => {
    await daemon.dispose();
  });

  const set = (text: string, cancelled = alive) => daemon.agentConfig(["set", "context", text], GENERAL_AGENT_DIR, cancelled);

  it("没有桌面界面时拒绝修改，仍可查看", async () => {
    await expect(set("说明")).rejects.toThrow("桌面界面");
    await expect(daemon.agentConfig(["show"], GENERAL_AGENT_DIR, alive)).resolves.toContain("接力顺序");
  });

  it("允许后保存，拒绝或命令中断时不保存", async () => {
    let allow = false;
    const asked: string[] = [];
    daemon.setConfirm(async (title, detail) => {
      asked.push(`${title}\n${detail}`);
      return allow;
    });
    await expect(set("说明一")).rejects.toThrow("用户拒绝");
    allow = true;
    await expect(set("说明二", () => true)).rejects.toThrow("中断");
    expect(daemon.config.sessionContext).toBe("");
    await expect(set("说明三")).resolves.toBe("已保存。");
    expect(daemon.config.sessionContext).toBe("说明三");
    expect(asked.at(-1)).toContain("说明三");
  });

  it("同时只处理一个改动，无效改动不弹框", async () => {
    let answer: (allowed: boolean) => void = () => undefined;
    let asked = 0;
    daemon.setConfirm(() => {
      asked += 1;
      return new Promise<boolean>((resolve) => (answer = resolve));
    });
    const first = set("甲");
    await expect(set("乙")).rejects.toThrow("等待确认");
    answer(true);
    await expect(first).resolves.toBe("已保存。");
    await expect(daemon.agentConfig(["set", "quick", "claude"], GENERAL_AGENT_DIR, alive)).rejects.toThrow("已登录");
    expect(asked).toBe(1);
  });
});

describe("cagemate-config 通道", () => {
  it("不受本机构建开关限制，收到中断信号后改动作废", async () => {
    const socketPath = path.join(tempDir("cfg-sock-"), "build.sock");
    let cancelled: () => boolean = alive;
    let kept = false;
    const context: BuildContext = {
      blocked: () => "未开启",
      shared: () => [],
      log: () => undefined,
      keepOpen: () => (kept = true),
      agentConfig: (_args, _cwd, isCancelled) => {
        cancelled = isCancelled;
        return new Promise<string>(() => undefined);
      },
    };
    const server = net.createServer((socket) => handleBuild(socket, context));
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const client = net.connect(socketPath);
      let received = "";
      client.setEncoding("utf8");
      client.on("data", (chunk: string) => (received += chunk));
      client.write(`${JSON.stringify({ tool: "config", args: ["set", "context", "x"], cwd: GENERAL_AGENT_DIR })}\n`);
      client.write(`${JSON.stringify({ signal: "SIGINT" })}\n`);
      await new Promise((resolve) => client.once("close", resolve));
      expect(received).toContain('{"exit":130}');
      expect(kept).toBe(true);
      expect(cancelled()).toBe(true);
    } finally {
      server.close();
    }
  });
});
