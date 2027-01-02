import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exportScript, importTranscript, type Transcript } from "../src/core/chatImport";
import { defaultConfig, saveConfig } from "../src/core/config";
import { Daemon } from "../src/core/daemon";
import { Gate } from "../src/core/gateway/gate";
import { ensureDirs } from "../src/core/paths";
import { NoopPortForwarder } from "../src/core/ports";
import { EXIT_IP, FakeVm, location, tempDir } from "./helpers";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

describe("终端记录转成对话条目", () => {
  it("整理消息、工具调用、失败和改动", () => {
    const bash = { command: "npm test", description: "跑测试" };
    const result = importTranscript(
      {
        entries: [
          { kind: "message", role: "user", time: at(0), text: "修一下\n细节" },
          { kind: "tool_call", time: at(1), tool: "Read", input: { file_path: "/a/b.ts" } },
          { kind: "tool_call", time: at(1), tool: "Edit", input: { file_path: "/a/b.ts", old_string: "x", new_string: "y" } },
          { kind: "tool_call", time: at(2), tool: "Bash", input: bash },
          { kind: "failure", role: "tool", time: at(2), tool: "Bash", input: bash, text: "Exit code 2\nboom" },
          { kind: "tool_call", time: at(3), tool: "Agent", input: { description: "查资料", subagent_type: "Explore", prompt: "去查" } },
          { kind: "compact", time: at(4), text: "" },
          { kind: "message", role: "assistant", time: at(5), text: "好了" },
        ],
      },
      { agent: "claude" },
      "s",
      0,
    );
    const items = result.segments[0]!.items;
    expect(result.title).toBe("修一下");
    expect(items.map((item) => item.type)).toEqual(["user", "tool", "tool", "tool", "tool", "notice", "assistant", "changes"]);
    expect(items[1]).toMatchObject({ kind: "read", locations: ["/a/b.ts"], at: Date.parse(at(1)) });
    expect(items[3]).toMatchObject({ kind: "execute", status: "failed", input: "npm test", exitCode: 2 });
    expect(items[4]).toMatchObject({ subagent: { kind: "Explore" }, input: "去查" });
    expect(items[7]).toMatchObject({ files: [{ path: "/a/b.ts", added: 1, removed: 1 }] });
  });

  it("识别 Codex 的命令并去掉交接内容", () => {
    const result = importTranscript(
      {
        entries: [
          { kind: "message", role: "user", text: "[cage-handoff] 接手" },
          { kind: "tool_call", tool: "exec", input: 'text(await tools.exec_command({cmd:"git status"}))' },
          { kind: "failure", tool: "CommandExecution", input: ["/bin/bash", "-lc", "false"], text: "x" },
          { kind: "message", role: "user", text: "[Cagemate 交接] …\n接下来是用户的新消息。\n继续" },
        ],
      },
      { agent: "codex" },
      "s",
      0,
    );
    expect(result.segments).toHaveLength(2);
    expect(result.segments[0]!.items).toMatchObject([{ input: "git status" }, { input: "false" }]);
    expect(result.segments[1]!.items).toMatchObject([{ type: "user", text: "继续" }]);
  });

  it("导出脚本截短过长内容，找不到会话时返回空记录", () => {
    const lib = tempDir();
    const fake = (body: string) => fs.writeFileSync(path.join(lib, "catchup"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const run = () => JSON.parse(execFileSync(process.execPath, ["-", "cage-export"], { input: exportScript(lib, "grok", "abc", "acc"), encoding: "utf8" })) as Transcript;
    fs.writeFileSync(path.join(lib, "out.json"), JSON.stringify({ entries: [{ kind: "message", role: "user", text: "x".repeat(200_000) }] }));
    fake(`cat "${lib}/out.json"`);
    expect(run().entries![0]!.text!.length).toBeLessThan(101_000);
    fake(`echo 'catchup: grok: no session with id "abc"' >&2; exit 1`);
    expect(run()).toEqual({ missing: true, entries: [] });
  });
});

describe("守护进程转换会话", () => {
  let workspace: string;
  let daemon: Daemon;
  let accountId: string;
  let transcripts: Record<string, Transcript | Error>;
  let purged: string[];

  beforeEach(async () => {
    process.env.CAGEMATE_HOME = tempDir();
    ensureDirs();
    workspace = tempDir("ws-");
    saveConfig({ ...defaultConfig(), workspaces: [workspace] });
    transcripts = {};
    purged = [];
    const gate = new Gate();
    daemon = new Daemon({
      gate,
      vm: new FakeVm(gate),
      probes: {
        sampleExit: async () => EXIT_IP,
        locate: async (_dialer, ip) => location(ip),
        sampleTarget: async (_dialer, host) => ({ url: `https://${host}/`, ip: EXIT_IP, country: "US" }),
      },
      exec: async (command, options) => {
        if (command.includes("cage-export")) {
          const id = (JSON.parse(/account\] = (.*);/.exec(String(options?.input))![1]!) as string[])[2]!;
          const found = transcripts[id] ?? { missing: true, entries: [] };
          if (found instanceof Error) throw found;
          return JSON.stringify(found);
        }
        const purge = /purge\.js '([^']+)'/.exec(command)?.[1];
        if (purge) {
          const payload = JSON.parse(Buffer.from(purge, "base64").toString("utf8")) as { sessions: { id: string }[] };
          purged.push(...payload.sessions.map((item) => item.id));
          return JSON.stringify({ results: payload.sessions.map((item) => ({ id: item.id, ok: true })) });
        }
        return JSON.stringify({ loggedIn: true, identity: "a", windows: [] });
      },
      ports: new NoopPortForwarder(),
    });
    accountId = daemon.accounts.add("claude", "A").id;
    daemon.accounts.update(accountId, { loggedIn: true, identity: "a" });
    await daemon.up();
  });
  afterEach(() => daemon.dispose());

  const talk = (text: string, minute: number): Transcript => ({
    entries: [
      { kind: "message", role: "user", time: at(minute), text },
      { kind: "message", role: "assistant", time: at(minute), text: `回复${text}` },
    ],
  });

  it("合并接力链，保留原生会话，跳过内置任务和回收站", async () => {
    const base = { cwd: workspace, accountId };
    daemon.sessions.add({ ...base, id: "c1", agent: "claude", title: "原标题", chainId: "c1", stopped: true }, 1000);
    daemon.sessions.add({ ...base, id: "u1", agent: "cursor", title: "原标题", chainId: "c1", receivedHandoff: true }, 2000);
    daemon.sessions.add({ ...base, id: "b1", agent: "claude", title: "提交", action: "commit" }, 3000);
    daemon.sessions.add({ ...base, id: "t1", agent: "claude", title: "旧的" }, 500);
    daemon.sessions.close("t1", 600);
    transcripts.c1 = talk("一", 0);
    transcripts.u1 = talk("二", 5);
    transcripts.t1 = talk("三", 9);

    const result = await daemon.convertToChat();
    expect(result.failed).toEqual([]);
    expect(result.converted.map((item) => item.chainId)).toEqual(["c1", "c1"]);
    const items = daemon.chatItems("c1").map((entry) => entry.item);
    expect(items.map((item) => item.type)).toEqual(["user", "assistant", "user", "assistant", "notice"]);
    expect(daemon.sessions.get("c1")).toMatchObject({ ui: "chat", nativeId: "c1", seenSeq: 2, title: "原标题", updatedAt: 1000 });
    expect(daemon.sessions.get("c1")?.stopped).toBeUndefined();
    expect(daemon.sessions.get("u1")).toMatchObject({ ui: "chat", cli: "cursor", terminalId: "u1", seenSeq: 0 });
    expect(daemon.sessions.get("u1")?.nativeId).toBeUndefined();
    expect(daemon.sessions.get("b1")?.ui).toBeUndefined();
    expect(daemon.sessions.get("t1")?.ui).toBeUndefined();
    expect((await daemon.startChat({ agent: "claude", cwd: workspace, chainId: "c1" })).nativeId).toBe("c1");

    await daemon.convertToChat("t1");
    expect(daemon.sessions.get("t1")).toMatchObject({ ui: "chat", open: true });

    daemon.updateChatSession("u1", { nativeId: "acp-1" });
    daemon.setChatOpen("c1", false);
    expect((await daemon.purgeChat("c1")).purged.sort()).toEqual(["c1", "u1"]);
    expect(purged.sort()).toEqual(["acp-1", "c1", "u1"]);
  });

  it("旧版 Cursor CLI 的对话由新的 Grok 会话接手，并要求先登录", async () => {
    daemon.sessions.add({ cwd: workspace, accountId, id: "u1", agent: "cursor", cli: "cursor", ui: "chat", title: "", chainId: "u1" });
    daemon.updateChatSession("u1", { nativeId: "old" });
    const grok = daemon.accounts.add("cursor", "G");
    await expect(daemon.startChat({ agent: "cursor", cli: "cursor", cwd: workspace, chainId: "u1" })).rejects.toThrow(/Grok/);
    daemon.accounts.update(grok.id, { loggedIn: true, identity: "g" });
    const start = await daemon.startChat({ agent: "cursor", cli: "cursor", cwd: workspace, chainId: "u1" });
    expect(start).toMatchObject({ cli: "grok", seenSeq: 0 });
    expect(start.nativeId).toBeUndefined();
    expect(start.sessionId).not.toBe("u1");
    expect((await daemon.startChat({ agent: "cursor", cwd: workspace, chainId: "u1" })).sessionId).toBe(start.sessionId);
    expect((await daemon.startSession({ agent: "cursor", cwd: workspace, args: [] })).cli).toBe("grok");
  });

  it("读取失败的会话保持原样", async () => {
    daemon.sessions.add({ cwd: workspace, accountId, id: "c1", agent: "claude", title: "坏的" });
    daemon.sessions.add({ cwd: workspace, accountId, id: "c2", agent: "claude", title: "" });
    transcripts.c1 = new Error("读不到");
    const result = await daemon.convertToChat();
    expect(result.failed).toEqual([{ id: "c1", title: "坏的", error: "读不到" }]);
    expect(daemon.sessions.get("c1")?.ui).toBeUndefined();
    expect(daemon.sessions.get("c2")?.ui).toBe("chat");
  });
});
