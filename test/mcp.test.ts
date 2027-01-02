import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Daemon, type Run } from "../src/core/daemon";
import { Gate } from "../src/core/gateway/gate";
import { handleBuild } from "../src/core/hostBridge/build";
import {
  agentCommand,
  maskMcp,
  MAX_PENDING,
  MCP_INSTALL_TITLE,
  mcpInstallError,
  mcpInstallPrompt,
  mcpPayload,
  readMcpInput,
  saveServer,
  setServerEnabled,
  validateMcp,
  type McpServer,
} from "../src/core/mcp";
import { rewriteEvent } from "../src/core/mcpProxy";
import { ensureDirs } from "../src/core/paths";
import { NoopPortForwarder } from "../src/core/ports";
import { builtinFlags, GENERAL_AGENT_DIR } from "../src/core/quickActions";
import { requiredExtras } from "../src/core/vm/bridgeGuest";
import { checkWorkspace, defaultConfig, saveConfig } from "../src/core/config";
import { mergeJsonServers, mergeTomlServers, syncMcp, tomlServer, type McpEntry } from "../src/guest/mcp";
import { parseSseMessages, toolsOf } from "../src/guest/mcpTools";
import { EXIT_IP, FakeVm, location, tempDir } from "./helpers";

// 不读写本机真实的 ~/.cagemate。
process.env.CAGEMATE_HOME = tempDir("mcp-");

const input = (patch: Record<string, unknown> = {}) =>
  readMcpInput({ name: "demo", transport: "http", url: "https://mcp.example.com/mcp", ...patch });

const entry = (patch: Partial<McpEntry> = {}): McpEntry => ({
  name: "demo",
  transport: "http",
  url: "https://mcp.example.com/mcp",
  command: "",
  args: [],
  env: {},
  headers: {},
  targets: ["claude", "codex", "grok"],
  ...patch,
});

describe("MCP 校验与存储", () => {
  it("旧的 cursor 目标并入 grok", () => {
    expect(input().targets).toEqual(["claude", "codex", "grok"]);
    expect(input({ targets: ["cursor", "grok", "claude"] }).targets).toEqual(["grok", "claude"]);
  });

  it("检查名称和地址", () => {
    expect(() => validateMcp(input())).not.toThrow();
    expect(() => validateMcp(input({ url: "http://127.0.0.1:8080/mcp", auth: "bearer" }))).not.toThrow();
    for (const bad of [
      { name: "1abc" },
      { name: "a b" },
      { name: "workspace" },
      { url: "ftp://example.com" },
      { url: "http://192.168.1.2/mcp" },
      { url: "http://[fd00::1]/mcp" },
      { url: "http://nas.local/mcp" },
      { url: "https://user:pass@example.com/mcp" },
      { url: "http://mcp.example.com/mcp", auth: "bearer" },
      { auth: "apikey", header: "bad header" },
      { targets: [] },
      { transport: "stdio" },
    ]) {
      expect(() => validateMcp(input(bad)), JSON.stringify(bad)).toThrow();
    }
    expect(() => input({ token: "a\nb" })).toThrow("控制字符");
    expect(() => input({ env: { "A B": "1" } })).toThrow("环境变量名");
  });

  it("修改时留空的密钥保持不变，换认证方式则清掉", () => {
    let list = saveServer([], input({ auth: "bearer", token: "secret-1" }));
    list = saveServer(list, input({ auth: "bearer", url: "https://mcp.example.com/v2" }), "demo");
    expect(list[0]).toMatchObject({ token: "secret-1", url: "https://mcp.example.com/v2", state: "enabled", source: "user" });
    expect(() => saveServer(list, input({ auth: "basic", username: "u" }), "demo")).toThrow("密码");
    list = saveServer(list, input(), "demo");
    expect(list[0]!.token).toBe("");
    expect(() => saveServer(list, input({ name: "DEMO" }))).toThrow("已经有");

    let local = saveServer([], input({ transport: "stdio", command: "npx", args: ["-y", "pkg"], env: { KEY: "v" } }));
    local = saveServer(local, input({ transport: "stdio", command: "npx", env: { KEY: "" } }), "demo");
    expect(local[0]).toMatchObject({ env: { KEY: "v" }, url: "" });
  });

  it("界面内容不含密钥，公网服务下发代理地址和本地密钥", () => {
    const list = [
      ...saveServer([], input({ name: "a", auth: "bearer", token: "tok-a" })),
      ...saveServer([], input({ name: "b", url: "http://127.0.0.1:8080/mcp", auth: "apikey", header: "X-API-Key", token: "tok-b" })),
      ...saveServer([], input({ name: "c", auth: "basic", username: "u", password: "pw-c" })),
      ...saveServer([], input({ name: "d", transport: "stdio", command: "uvx", env: { TOKEN: "env-d" } })),
    ];
    const masked = JSON.stringify(list.map((server) => maskMcp(server)));
    for (const secret of ["tok-a", "tok-b", "pw-c", "env-d"]) expect(masked).not.toContain(secret);
    expect(maskMcp(list[3]!).env).toEqual([{ name: "TOKEN", set: true }]);
    expect(list.map((server) => maskMcp(server).proxied)).toEqual([true, false, true, false]);

    const payload = mcpPayload(setServerEnabled(list, "d", false), "local-key");
    expect(payload.servers.map((server) => [server.url, server.headers])).toEqual([
      ["http://127.0.0.1:1085/mcp/a", { Authorization: "Bearer local-key" }],
      ["http://127.0.0.1:8080/mcp", { "X-API-Key": "tok-b" }],
      ["http://127.0.0.1:1085/mcp/c", { Authorization: "Bearer local-key" }],
    ]);
  });

  it("换了站点不沿用密钥，agent 改站点后要重新启用", () => {
    const list = saveServer([], input({ auth: "bearer", token: "secret-1" }));
    expect(() => saveServer(list, input({ auth: "bearer", url: "https://other.example.com/mcp" }), "demo")).toThrow("Bearer 令牌");

    const moved = agentCommand(list, ["update", "demo", "--url", "https://other.example.com/mcp"], "/");
    expect(moved.servers[0]).toMatchObject({ token: "", state: "pending" });
    expect(moved.output).toContain("重新确认");
    expect(() => validateMcp(input({ url: "http://127.0.0.1:8080/mcp", auth: "oauth" }))).toThrow("公网");
  });
});

describe("Agent 方式添加", () => {
  it("检查说明并生成安装指令", () => {
    expect(mcpInstallError("")).toBe("请填写安装说明");
    expect(mcpInstallError("装 github")).toBe("");
    expect(mcpInstallError("a".repeat(8001))).toContain("最多");
    expect(mcpInstallError("ok\u0001")).toContain("控制字符");
    const prompt = mcpInstallPrompt("npx -y @modelcontextprotocol/server-github\n");
    expect(prompt).toContain("cagemate-mcp add");
    expect(prompt).toContain("npx -y @modelcontextprotocol/server-github");
    expect(prompt.startsWith("-")).toBe(false);
  });
});

describe("cagemate-mcp", () => {
  const add = (list: McpServer[], args: string[]) => agentCommand(list, ["add", ...args], "/Users/me/app");

  it("可以新增、修改和直接删除，但不能自行启用或读到密钥", () => {
    const remote = add([], ["search", "--url", "https://mcp.example.com/mcp?key=in-query", "--token", "tok-agent"]);
    expect(remote.servers[0]).toMatchObject({ auth: "bearer", state: "pending", source: "agent", project: "/Users/me/app" });
    expect(remote.log).toBe("add search");
    expect(mcpPayload(remote.servers, "local-key").servers).toEqual([]);

    const local = add(remote.servers, ["files", "--env", "API_KEY", "--target", "claude,codex", "--", "npx", "-y", "pkg", "--url", "x"]);
    expect(local.servers[1]).toMatchObject({ transport: "stdio", command: "npx", args: ["-y", "pkg", "--url", "x"], targets: ["claude", "codex"] });
    expect(local.output).toContain("API_KEY");
    expect(() => setServerEnabled(local.servers, "files", true)).toThrow("API_KEY");

    const listed = agentCommand(local.servers, ["list"], "/").output;
    expect(listed).toContain("https://mcp.example.com/mcp");
    for (const hidden of ["tok-agent", "in-query", "pkg"]) expect(listed).not.toContain(hidden);
    expect(() => add(local.servers, ["SEARCH", "--url", "https://other.example.com"])).toThrow("cagemate-mcp update");
    expect(() => agentCommand(local.servers, ["enable", "search"], "/")).toThrow("用法");

    const updated = agentCommand(local.servers, ["update", "search", "--url", "https://mcp.example.com/v2"], "/");
    expect(updated.servers[0]).toMatchObject({ url: "https://mcp.example.com/v2", token: "tok-agent", state: "pending" });
    expect(updated.log).toBe("update search");
    expect(() => agentCommand(updated.servers, ["update", "search"], "/")).toThrow("要修改的内容");

    const enabled = setServerEnabled(updated.servers, "search", true);
    const rotated = agentCommand(enabled, ["update", "search", "--token", "tok-next"], "/");
    expect(rotated.servers[0]).toMatchObject({ token: "tok-next", url: "https://mcp.example.com/v2", state: "enabled" });
    expect(mcpPayload(rotated.servers, "local-key").servers[0]?.headers).toEqual({ Authorization: "Bearer local-key" });

    const removed = agentCommand(rotated.servers, ["remove", "search"], "/");
    expect(removed.servers.map((server) => server.name)).toEqual(["files"]);
    expect(removed.output).toContain("已删除 search");
  });

  it("识别请求头写法，并限制待启用数量", () => {
    const keyed = add([], ["k", "--url=https://mcp.example.com/mcp", "--header", "X-Key: abc"]);
    expect(keyed.servers[0]).toMatchObject({ auth: "apikey", header: "X-Key", token: "abc" });
    expect(() => add([], ["x"])).toThrow("二者只能选一个");
    expect(() => add([], ["x", "--url", "https://a.example.com", "--", "npx"])).toThrow("二者只能选一个");
    let list: McpServer[] = [];
    for (let i = 0; i < MAX_PENDING; i++) list = add(list, [`s${i}`, "--url", "https://mcp.example.com"]).servers;
    expect(() => add(list, ["more", "--url", "https://mcp.example.com"])).toThrow("待启用");
  });

  it("本机构建没开启时也能通过通道安装", async () => {
    const socketPath = path.join(tempDir("mcps-"), "build.sock");
    const server = net.createServer((client) =>
      handleBuild(client, {
        blocked: () => "没有开启",
        shared: () => [],
        log: () => undefined,
        mcp: (args, cwd) => `${args.join(" ")} @ ${cwd}`,
      }),
    );
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const call = (tool: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = net.connect(socketPath);
        let text = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => (text += chunk));
        socket.on("end", () => resolve(text));
        socket.on("error", reject);
        socket.write(`${JSON.stringify({ tool, args: ["list"], cwd: "/x" })}\n`);
      });
    const decode = (text: string) =>
      text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { out?: string; err?: string })
        .map((frame) => Buffer.from(frame.out ?? frame.err ?? "", "base64").toString("utf8"))
        .join("");
    expect(decode(await call("mcp"))).toBe("list @ /x\n");
    expect(decode(await call("gradle"))).toContain("没有开启");
    server.close();
  });
});

describe("MCP 工具列表", () => {
  it("从 SSE 和 tools/list 结果里取出名称和说明", () => {
    const messages = parseSseMessages('event: message\ndata: {"id":1,"result":{"tools":[{"name":"search","description":"查资料"}]}}\n\n');
    expect(messages).toHaveLength(1);
    expect(toolsOf({ tools: [{ name: "search", description: " 查资料 " }, { name: "" }, null], nextCursor: "n2" })).toEqual({
      tools: [{ name: "search", description: "查资料" }],
      nextCursor: "n2",
    });
  });
});

describe("虚拟机内同步", () => {
  it("JSON 只改自己管理的条目，解析不了的文件不动", () => {
    const text = JSON.stringify({ theme: "dark", mcpServers: { mine: { url: "u" }, old: { url: "o" } } });
    const merged = JSON.parse(mergeJsonServers(text, { demo: { url: "d" } }, ["old"])!);
    expect(merged).toEqual({ theme: "dark", mcpServers: { mine: { url: "u" }, demo: { url: "d" } } });
    expect(mergeJsonServers("{broken", { demo: {} }, [])).toBeUndefined();
    expect(mergeJsonServers("", {}, ["demo"])).toBe("");
  });

  it("TOML 替换自己的表，保留用户内容", () => {
    const text = [
      'model = "x"',
      "",
      "[mcp_servers.demo]",
      'command = "old"',
      "args = [",
      '  "[not a table]",',
      "]",
      "",
      "[mcp_servers.demo.env]",
      'A = "1"',
      "",
      "# 用户的服务",
      "[mcp_servers.mine]",
      'url = "https://mine.example.com"',
      "",
      '[projects."/a"]',
      'trust_level = "trusted"',
      "",
    ].join("\n");
    const block = tomlServer(entry({ headers: { Authorization: 'Bearer a"b' } }), "codex");
    const merged = mergeTomlServers(text, { demo: block }, ["demo"]);
    expect(merged).not.toContain("old");
    expect(merged).not.toContain("not a table");
    expect(merged).not.toContain("[mcp_servers.demo.env]");
    expect(merged).toContain('# 用户的服务\n[mcp_servers.mine]\nurl = "https://mine.example.com"');
    expect(merged).toContain('[projects."/a"]\ntrust_level = "trusted"');
    expect(merged).toContain('http_headers = { "Authorization" = "Bearer a\\"b" }');
    expect(merged.match(/\[mcp_servers\.demo\]/g)).toHaveLength(1);
    expect(mergeTomlServers(merged, { demo: block }, ["demo"])).toBe(merged);
    expect(mergeTomlServers(merged, {}, ["demo"])).not.toContain("mcp_servers.demo");
  });

  it("用户用内联写法定义过同名服务时不写入", () => {
    for (const text of ['mcp_servers.demo.url = "x"\n', '[mcp_servers]\ndemo = { url = "x" }\n']) {
      expect(mergeTomlServers(text, { demo: tomlServer(entry(), "codex") }, [])).toBe(text);
    }
  });

  it("按适用工具写入三份配置，并在删除时清掉", () => {
    const home = tempDir("cage-");
    const cursorFile = path.join(home, "cursor", "mcp.json");
    const claude = path.join(home, "accounts", "claude", "a1", "config", ".claude.json");
    const grok = path.join(home, "accounts", "cursor", "c1", "grok", "config.toml");
    const codex = path.join(home, "shared", "codex", "config.toml");
    for (const file of [claude, grok, codex]) fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(claude, JSON.stringify({ projects: {} }));
    const paths = { cage: home, cursorFile };
    const payload = {
      servers: [
        entry({ name: "all" }),
        entry({ name: "events", transport: "sse", targets: ["claude", "codex", "grok"] }),
        entry({ name: "onlycursor", transport: "stdio", url: "", command: "npx", args: ["pkg"], targets: ["cursor"] }),
      ],
    };

    expect(syncMcp(payload, paths)).toEqual([]);
    const read = (file: string) => fs.readFileSync(file, "utf8");
    expect(Object.keys(JSON.parse(read(claude)).mcpServers)).toEqual(["all", "events"]);
    expect(fs.existsSync(cursorFile)).toBe(false);
    expect(read(codex)).toContain("[mcp_servers.all]");
    expect(read(codex)).not.toContain("events");
    expect(read(grok)).toContain('[mcp_servers.events]\ntype = "sse"');
    expect(read(grok)).toContain("[mcp_servers.onlycursor]");
    expect(read(grok)).not.toContain("enabled = false");
    expect((fs.statSync(claude).mode & 0o777).toString(8)).toBe("600");

    syncMcp({ servers: [] }, paths);
    expect(JSON.parse(read(claude))).toEqual({ projects: {}, mcpServers: {} });
    expect(read(codex)).not.toContain("mcp_servers");
    expect(read(grok)).not.toContain("mcp_servers");
  });

  it("清掉以前写给 Cursor CLI 的条目，保留用户自己的", () => {
    const home = tempDir("cage-");
    const cursorFile = path.join(home, "mcp.json");
    fs.writeFileSync(cursorFile, JSON.stringify({ mcpServers: { demo: { url: "x" }, mine: { command: "y" } } }));
    fs.writeFileSync(path.join(home, "mcp-managed.json"), JSON.stringify({ cursor: ["demo"] }));
    expect(syncMcp({ servers: [entry()] }, { cage: home, cursorFile })).toEqual([]);
    expect(JSON.parse(fs.readFileSync(cursorFile, "utf8")).mcpServers).toEqual({ mine: { command: "y" } });
  });

});

describe("MCP 代理", () => {
  it("SSE 消息地址改走代理，指向别的站点的丢掉", () => {
    const service = "https://mcp.example.com/sse";
    expect(rewriteEvent("event: endpoint\ndata: /messages?id=1", "demo", service)).toBe(
      `event: endpoint\ndata: /mcp/demo/message?to=${encodeURIComponent("/messages?id=1")}`,
    );
    expect(rewriteEvent("event: endpoint\ndata: https://evil.example.com/x", "demo", service)).toBeUndefined();
    expect(rewriteEvent("event: message\ndata: {}", "demo", service)).toBe("event: message\ndata: {}");
  });
});

describe("守护进程的 MCP 管理", () => {
  it("密钥只经标准输入下发，状态里只给脱敏内容", async () => {
    ensureDirs();
    const vm = new FakeVm(new Gate());
    const calls: { command: string; input?: string }[] = [];
    const daemon = new Daemon({
      gate: new Gate(),
      vm,
      exec: async (command, options) => {
        calls.push({ command, input: options?.input as string | undefined });
        return "";
      },
      ports: new NoopPortForwarder(),
    });
    try {
      vm.running = true;
      await daemon.saveMcp({ name: "demo", transport: "http", url: "https://mcp.example.com", auth: "bearer", token: "tok-x" }, "");
      expect(calls.at(-1)!.command).not.toContain("tok-x");
      expect(calls.at(-1)!.input).not.toContain("tok-x");
      expect(calls.at(-1)!.input).toContain("http://127.0.0.1:1085/mcp/demo");
      expect(JSON.stringify(daemon.status())).not.toContain("tok-x");

      expect(await daemon.agentMcp(["add", "local", "--", "npx", "pkg"], "/p")).toContain("待启用");
      expect(daemon.status().mcp.map((server) => server.state)).toEqual(["enabled", "pending"]);
      expect(await daemon.agentMcp(["update", "demo", "--url", "https://mcp.example.com/v2"], "/p")).toContain("已更新 demo");
      expect(daemon.status().mcp[0]?.url).toBe("https://mcp.example.com/v2");
      expect(await daemon.agentMcp(["remove", "demo"], "/p")).toContain("已删除 demo");
      await daemon.removeMcp("local");
      expect(JSON.parse(calls.at(-1)!.input!)).toEqual({ servers: [] });
    } finally {
      await daemon.dispose();
    }
  });

  it("查看服务列表时密钥只走标准输入", async () => {
    ensureDirs();
    const vm = new FakeVm(new Gate());
    const calls: { command: string; input?: string }[] = [];
    const daemon = new Daemon({
      gate: new Gate(),
      vm,
      exec: async (command, options) => {
        calls.push({ command, input: options?.input as string | undefined });
        if (command.includes("mcpTools.js") && !command.includes("install")) {
          return JSON.stringify([{ name: "search", description: "查资料" }]);
        }
        return "";
      },
      ports: new NoopPortForwarder(),
    });
    try {
      vm.running = true;
      await daemon.saveMcp({ name: "demo", transport: "http", url: "https://mcp.example.com", auth: "bearer", token: "tok-x" }, "");
      expect(await daemon.listMcpTools("demo")).toEqual([{ name: "search", description: "查资料" }]);
      const listed = calls.find((item) => item.command.includes("mcpTools.js") && !item.command.includes("install"));
      expect(listed!.command).not.toContain("tok-x");
      expect(listed!.input).not.toContain("tok-x");
      expect(listed!.input).toContain("http://127.0.0.1:1085/mcp/demo");
      await daemon.removeMcp("demo");
    } finally {
      await daemon.dispose();
    }
  });

  it("有启用的本地命令服务才安装运行环境", () => {
    const bridge = defaultConfig().hostBridge;
    expect(requiredExtras(bridge)).not.toContain("mcp");
    expect(requiredExtras(bridge, true)).toContain("mcp");
  });
});

describe("设置页用 Agent 安装 MCP", () => {
  let workspace: string;
  let daemon: Daemon;

  beforeEach(async () => {
    ensureDirs();
    workspace = checkWorkspace(tempDir("mcp-ws-"));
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
    const account = daemon.accounts.find("claude", "A") ?? daemon.accounts.add("claude", "A");
    daemon.accounts.update(account.id, { loggedIn: true, identity: "a" });
    await daemon.up();
  });

  afterEach(async () => {
    await daemon.dispose();
  });

  const argsOf = (run: Run): string[] =>
    JSON.parse(Buffer.from(/'--args' '([^']*)'/.exec(run.remoteCommand)![1]!, "base64").toString("utf8")) as string[];

  it("按说明启动内置会话，续接时保留权限参数", async () => {
    const text = "安装 github mcp，命令是 npx -y @modelcontextprotocol/server-github";
    await expect(daemon.startSession({ agent: "claude", cwd: workspace, args: [], mcpInstall: "" })).rejects.toThrow("安装说明");
    const run = await daemon.startSession({ agent: "claude", cwd: workspace, args: [], mcpInstall: text });
    const flags = builtinFlags("claude", daemon.config.quickTasks);
    expect(argsOf(run)).toEqual([...flags, mcpInstallPrompt(text)]);
    // 固定在通用 Agent 的目录里，与传入的项目无关。
    expect(daemon.sessions.get(run.sessionId)).toMatchObject({ mcpInstall: true, title: MCP_INSTALL_TITLE, titleLocked: true, cwd: GENERAL_AGENT_DIR });
    expect(run.remoteCommand.startsWith(`cd '${GENERAL_AGENT_DIR}' && `)).toBe(true);

    const resumed = await daemon.startSession({ agent: "claude", cwd: GENERAL_AGENT_DIR, args: [], resume: run.sessionId });
    expect(argsOf(resumed)).toEqual([...flags, "--resume", run.sessionId]);
  });

  it("没有任何项目也能在通用 Agent 里安装", async () => {
    await daemon.updateConfig({ workspaces: [] });
    const run = await daemon.startSession({ agent: "claude", cwd: GENERAL_AGENT_DIR, args: [], mcpInstall: "装 github" });
    expect(daemon.sessions.get(run.sessionId)?.cwd).toBe(GENERAL_AGENT_DIR);
  });
});
