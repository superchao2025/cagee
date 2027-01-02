import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { defaultConfig } from "../src/core/config";
import { database } from "../src/core/db";
import { planBuild } from "../src/core/hostBridge/build";
import { cleanTmp, paths } from "../src/core/paths";
import { sessionContext } from "../src/core/sessionContext";
import { planProbe } from "../src/core/toolchain/probe";
import { envAgentArgs, envPrompt } from "../src/core/toolchain/prompt";
import {
  findReady,
  loadRegistry,
  mergeEntries,
  REGISTRY_DOCUMENT,
  saveRegistry,
  toolchainEnv,
  verifyEntry,
  versionMatches,
  type ToolEntry,
} from "../src/core/toolchain/registry";
import { EnvService, type EnvHost } from "../src/core/toolchain/service";
import { tempDir } from "./helpers";

const root = tempDir("tc-");
const bin = path.join(root, "bin");
const project = path.join(root, "project");
const env = { PATH: `${bin}:/usr/bin:/bin` };
const options = { env, shared: [project] };

function script(file: string, body: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

const javaHome = path.join(root, "jdk-17");
const java = script(path.join(javaHome, "bin", "java"), `echo 'openjdk version "17.0.2" 2024-01-01' >&2`);
fs.writeFileSync(path.join(javaHome, "release"), "");
const node = script(path.join(bin, "node"), "echo v20.11.0");
script(path.join(project, "bin", "node"), "echo v1.0.0");

const entry = (patch: Partial<ToolEntry>): ToolEntry => ({
  name: "node",
  status: "ready",
  version: "20.11.0",
  path: node,
  env: {},
  usage: "mac node",
  default: true,
  ...patch,
});

beforeAll(() => {
  process.env.CAGEMATE_HOME = path.join(root, "Cagemate");
  fs.mkdirSync(paths.tmp, { recursive: true });
});

describe("编译环境登记表", () => {
  it("读写登记表，文件损坏时当作没扫描过", () => {
    saveRegistry({ scannedAt: 1, tools: [entry({})] });
    expect(loadRegistry().tools).toHaveLength(1);
    database().prepare("UPDATE documents SET value = '{' WHERE key = ?").run(REGISTRY_DOCUMENT);
    expect(loadRegistry()).toEqual({ scannedAt: null, tools: [] });
  });

  it("按实际执行结果复核版本，并推导环境变量", async () => {
    const jdk = await verifyEntry({ name: "java", path: java }, options);
    expect(jdk).toMatchObject({ name: "jdk", version: "17.0.2", env: { JAVA_HOME: javaHome } });
    await expect(verifyEntry({ name: "node", path: path.join(bin, "nope") }, options)).rejects.toThrow("路径不存在");
    await expect(verifyEntry({ name: "node", path: path.join(project, "bin", "node") }, options)).rejects.toThrow("项目目录");
    await expect(verifyEntry({ name: "go", path: node }, options)).rejects.toThrow("可执行文件名");
    await expect(verifyEntry({ name: "bash", path: "/bin/bash" }, options)).rejects.toThrow("名称无效");
    await expect(verifyEntry({ name: "node", path: node, env: { LD_PRELOAD: root } }, options)).rejects.toThrow("不支持的环境变量");
  });

  it("匹配版本要求", () => {
    expect(versionMatches("jdk", "1.8.0_392", "8")).toBe(true);
    expect(versionMatches("jdk", "17.0.2", "17+")).toBe(true);
    expect(versionMatches("node", "20.11.0", "2")).toBe(false);
    expect(versionMatches("ios-simulator", "iOS 17.5, watchOS 10.5", "17")).toBe(true);
  });

  it("合并时只保留一个默认项，没找到不覆盖可用记录和拒绝记录", () => {
    const other = script(path.join(root, "node18", "node"), "echo v18.0.0");
    const merged = mergeEntries([entry({})], [entry({ path: other, version: "18.0.0" })]);
    expect(merged.filter((item) => item.default)).toHaveLength(1);
    expect(merged.find((item) => item.default)?.path).toBe(other);
    const missing = entry({ status: "missing", path: "", version: "", default: false });
    expect(mergeEntries(merged, [missing]).every((item) => item.status === "ready")).toBe(true);
    const declined = entry({ status: "declined", path: "" });
    expect(mergeEntries([declined], [missing])).toEqual([declined]);
  });

  it("补充构建环境时不覆盖用户已有的设置", () => {
    const tools = [entry({ name: "jdk", path: java, env: { JAVA_HOME: javaHome } })];
    const added = toolchainEnv({ PATH: "/usr/bin" }, tools);
    expect(added.JAVA_HOME).toBe(javaHome);
    expect(added.PATH).toBe(`/usr/bin:${path.join(javaHome, "bin")}`);
    expect(toolchainEnv({ JAVA_HOME: "/mine" }, tools).JAVA_HOME).toBe("/mine");
    expect(findReady([entry({ path: path.join(root, "gone") })], "node")).toBeUndefined();
  });
});

describe("只读查找", () => {
  it("只放行查询类命令", () => {
    expect(planProbe(["which", "-a", "node"], options).args).toEqual(["-a", "node"]);
    expect(planProbe(["node", "--version"], options).file).toBe(node);
    for (const command of [
      ["rm", "-rf", "/"],
      ["node", "-e", "1"],
      ["ls", "-R", "/"],
      ["/usr/libexec/java_home", "--exec", "sh"],
      ["xcrun", "simctl", "erase", "all"],
      ["brew", "install", "node"],
      ["mytool", "--version"],
    ]) {
      expect(() => planProbe(command, options), command.join(" ")).toThrow("不支持");
    }
    expect(() => planProbe([path.join(project, "bin", "node"), "--version"], options)).toThrow("项目目录");
  });

  it("缺少工具时提示 mac env need", () => {
    const request = { tool: "gradle", args: [], cwd: project };
    expect(() => planBuild(request, [project], env)).toThrow("mac env need gradle");
  });
});

describe("环境 agent 提示词和会话说明", () => {
  it("完整扫描不提供安装命令", () => {
    expect(envPrompt("t", null)).not.toContain("mac env install");
    expect(envPrompt("t", { name: "go", version: "1.23", purpose: "" })).toContain("mac env install --ticket t");
    expect(envAgentArgs("claude", "p")).toContain("Bash(mac env:*)");
    expect(envAgentArgs("claude", "p", "haiku")).toEqual(["-p", "p", "--no-session-persistence", "--allowedTools", "Bash(mac env:*)", "--model", "haiku"]);
    expect(envAgentArgs("cursor", "p", "composer-2.5")).toContain("--model");
    expect(envAgentArgs("codex", "p", "gpt-5.6-luna").slice(-3)).toEqual(["--model", "gpt-5.6-luna", "p"]);
  });

  it("开启本机编译时列出可用环境和缺失项", () => {
    const base = defaultConfig();
    const config = { ...base, hostBridge: { ...base.hostBridge, hostBuild: true } };
    const registry = { scannedAt: 1, tools: [entry({}), entry({ name: "flutter", status: "missing", path: "", version: "" })] };
    const text = sessionContext(config, registry);
    expect(text).toContain("node 20.11.0：mac node");
    expect(text).toContain("没有找到：flutter");
    expect(text).toContain(paths.tmp);
    expect(sessionContext(base, registry)).not.toContain("本机可用的编译环境");
  });

  it("清理过期的临时文件", () => {
    const old = path.join(paths.tmp, "old");
    fs.writeFileSync(old, "");
    fs.utimesSync(old, new Date(0), new Date(0));
    fs.writeFileSync(path.join(paths.tmp, "new"), "");
    cleanTmp();
    expect(fs.readdirSync(paths.tmp)).toEqual(["new"]);
  });
});

describe("环境任务", () => {
  const ticketOf = (prompt: string) => /--ticket ([0-9a-f]+)/.exec(prompt)![1]!;

  function service(agent: (ticket: string, self: EnvService) => Promise<void>, allow: boolean) {
    const confirmed: string[] = [];
    let runs = 0;
    const host: EnvHost = {
      runAgent: async (prompt) => {
        runs += 1;
        await agent(ticketOf(prompt), self);
      },
      canConfirm: () => true,
      confirm: async (_title, detail) => {
        confirmed.push(detail);
        return allow;
      },
      env: async () => env,
      refreshEnv: () => undefined,
      shared: () => [project],
      changed: () => undefined,
      progress: () => undefined,
      log: () => undefined,
    };
    const self: EnvService = new EnvService(host);
    return { self, confirmed, runs: () => runs };
  }

  it("确认后安装、登记，同名请求只跑一次 agent", async () => {
    saveRegistry({ scannedAt: null, tools: [] });
    const target = path.join(bin, "zig");
    script(path.join(bin, "installer"), `printf '#!/bin/sh\\necho 0.13.0\\n' > "${target}" && chmod +x "${target}"`);
    const { self, confirmed, runs } = service(async (ticket, env) => {
      expect((await env.handle(["install", "--ticket", ticket, "--", "installer"], () => undefined)).code).toBe(0);
      await env.handle(["save", "--ticket", ticket, JSON.stringify({ tools: [{ name: "zig", path: target }] })], () => undefined);
    }, true);
    const replies = await Promise.all([1, 2].map(() => self.handle(["need", "zig"], () => undefined)));
    expect(replies.map((item) => item.code)).toEqual([0, 0]);
    expect(replies[0]!.out).toContain("zig 0.13.0 可用");
    expect(runs()).toBe(1);
    expect(confirmed).toHaveLength(1);
  });

  it("拒绝安装后记下结果，不再重复询问；票据不对时拒绝执行", async () => {
    saveRegistry({ scannedAt: null, tools: [] });
    const { self, confirmed, runs } = service(async (ticket, env) => {
      await env.handle(["install", "--ticket", ticket, "--", "true"], () => undefined);
    }, false);
    expect((await self.handle(["need", "dart"], () => undefined)).out).toContain("用户拒绝安装");
    expect((await self.handle(["need", "dart"], () => undefined)).out).toContain("此前拒绝");
    expect(runs()).toBe(1);
    expect(confirmed).toHaveLength(1);
    await expect(self.handle(["install", "--ticket", "x", "--", "true"], () => undefined)).rejects.toThrow("环境 agent");
  });
});
