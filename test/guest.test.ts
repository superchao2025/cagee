import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { configPatch, takeOption } from "../src/cli/index";
import { exhausted, linkShared, parseClaudeUsage, parseCodexUsage, parseCursorUsage, parseGrokUsage, trustClaudeProject } from "../src/guest/common";
import { findCursorCliBinary, findGrokCliBinary, isGrokCli, pinCliLinks, prepareCursorEnv, resolveCursorLaunch } from "../src/guest/cursorCli";
import { applyHook } from "../src/guest/hook";
import { QUOTA_RESUME_PROMPT } from "../src/guest/common";
import {
  buildCommand,
  cleanupDeadFifos,
  CODEX_LIMIT,
  CURSOR_LIMIT,
  codexOmitsAddDirOnResume,
  commandUsesCodexResume,
  commandUsesCursorResume,
  filterResumeArgs,
  grokOmitsAddDirOnResume,
  prepareRunFifo,
  stripAddDir,
  withDependencyDirs,
} from "../src/guest/run";
import { oscClipboardText } from "../src/main/oscClipboard";
import { hostImagePath, pasteFileName } from "../src/main/pastePath";
import { extractLoginCode, extractLoginUrl, loginPageReady, waitingForLoginCode } from "../src/main/loginAssist";
import type { Api } from "../src/core/sessionLoop";
import { draftAfter, openCommand, shouldRetrySession, Terminals } from "../src/main/terminals";
import { cleanTitle, oscTitles, screenBusy, screenIdle, titleBusy } from "../src/main/sessionTitle";
import { tempDir } from "./helpers";

describe("会话监督", () => {
  it("新会话注入会话 ID，子命令与续接参数原样透传", () => {
    expect(buildCommand("claude", "s1", false, ["fix it"])).toEqual(["claude", "--session-id", "s1", "fix it"]);
    expect(buildCommand("cursor", "s1", false, [])).toEqual(["agent", "--resume", "s1"]);
    expect(buildCommand("codex", "s1", false, ["fix it"])).toEqual(["codex", "fix it"]);
    expect(buildCommand("codex", "s1", true, ["--model", "x"], false, undefined, "native-1")).toEqual([
      "codex", "--model", "x", "resume", "native-1",
    ]);
    expect(buildCommand("codex", "s1", true, ["--model", "x"], false, undefined, "native-1", true)).toEqual([
      "codex", "--model", "x", "resume", "native-1", QUOTA_RESUME_PROMPT,
    ]);
    expect(buildCommand("codex", "s1", false, ["exec", "fix it"])).toEqual(["codex", "exec", "fix it"]);
    expect(buildCommand("claude", "s1", false, ["mcp", "list"])).toEqual(["claude", "mcp", "list"]);
    expect(buildCommand("claude", "s1", false, ["--continue"])).toEqual(["claude", "--continue"]);
  });

  it("续接时只保留与会话无关的参数，不重放原提示词", () => {
    const args = ["--model", "opus", "帮我修 bug", "--dangerously-skip-permissions"];
    expect(filterResumeArgs("claude", args)).toEqual(["--model", "opus", "--dangerously-skip-permissions"]);
    expect(buildCommand("claude", "s1", true, args)).toEqual([
      "claude", "--model", "opus", "--dangerously-skip-permissions", "--resume", "s1",
    ]);
    expect(buildCommand("claude", "s1", true, args, false, undefined, "", true)).toEqual([
      "claude", "--model", "opus", "--dangerously-skip-permissions", "--resume", "s1", QUOTA_RESUME_PROMPT,
    ]);
  });

  it("把已挂载的依赖目录加进 Claude / Cursor 的可读范围", () => {
    expect(withDependencyDirs(["claude", "--session-id", "s1"], ["/Users/me/.m2/repository"])).toEqual([
      "claude",
      "--add-dir",
      "/Users/me/.m2/repository",
      "--session-id",
      "s1",
    ]);
  });

  it("残留 FIFO 会先删掉再重建，已退出进程的 FIFO 也会清掉", () => {
    const dir = tempDir("fifo-");
    const stale = path.join(dir, `${process.pid}.fifo`);
    fs.writeFileSync(stale, " leftover");
    prepareRunFifo(stale);
    expect(fs.statSync(stale).isFIFO()).toBe(true);
    const dead = path.join(dir, "999999.fifo");
    fs.writeFileSync(dead, "dead");
    const live = path.join(dir, `${process.pid}.fifo`);
    cleanupDeadFifos(dir);
    expect(fs.existsSync(dead)).toBe(false);
    expect(fs.existsSync(live)).toBe(true);
  });

  it("判断输入框里是否有没提交的内容", () => {
    expect(draftAfter(false, "a")).toBe(true);
    expect(draftAfter(true, "\r")).toBe(false);
    expect(draftAfter(true, "\x03")).toBe(false);
    expect(draftAfter(false, "\x1b[I")).toBe(false);
    expect(draftAfter(false, "\x1b[A")).toBe(true);
    expect(draftAfter(false, "\x1b[200~粘贴\x1b[201~")).toBe(true);
    expect(draftAfter(false, "1")).toBe(false);
    expect(draftAfter(true, "1")).toBe(true);
  });

  it("中断后网络放行时自动输入继续：同一次只发一次，打字或超过次数时不发", async () => {
    vi.useFakeTimers();
    try {
      let found = { at: 1, count: 1 };
      let suspended: Record<string, string> = { all: "出口超时" };
      const api = (async (_method: string, route: string) =>
        route === "/status" ? { phase: "ready", gate: { mode: "open", suspended }, blocked: {} } : found) as Api;
      const terminals = new Terminals(api, () => undefined);
      const written: string[] = [];
      const item = {
        info: { kind: "session", agent: "claude", busy: false },
        pty: { write: (data: string) => written.push(data) },
        closed: false,
        rebinding: false,
        runId: "r",
        draft: false,
        handledInterrupt: 0,
        resumeToken: 0,
      };
      const run = async () => {
        void terminals["resumeInterrupted"](item as never);
        await vi.advanceTimersByTimeAsync(5_000);
      };

      await run();
      expect(written).toEqual([]);
      suspended = {};
      await run();
      expect(written).toEqual(["继续", "\r"]);
      await run();
      expect(written).toHaveLength(2);

      found = { at: 2, count: 2 };
      item.draft = true;
      await run();
      expect(written).toHaveLength(2);

      found = { at: 3, count: 4 };
      item.draft = false;
      await run();
      expect(written).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("切换账号后只续接一次，启动完成前不保留旧账号", async () => {
    let calls = 0;
    let account = "old";
    let release = () => {};
    let gate = Promise.resolve();
    const api = (async (_method: string, route: string) => {
      // 回归时会无限续接，超过上限直接让请求失败。
      if ((calls += 1) > 20) throw new Error("请求次数过多");
      if (route !== "/sessions") return false;
      await gate;
      return { agent: "cursor", runId: "r", sessionId: "s1", accountId: account, accountName: account, remoteCommand: "", chain: "s1", args: [] };
    }) as Api;
    let output = "";
    const terminals = new Terminals(api, (event) => {
      if (event.type === "data") output += event.data;
    });
    const launched: string[] = [];
    const exits: ((code: number) => void)[] = [];
    terminals["exec"] = (item) => {
      launched.push(item.info.accountId);
      return new Promise<number>((resolve) => exits.push(resolve));
    };

    const id = terminals.open({ kind: "session", agent: "cursor", cwd: "/p", resume: "s1", cols: 80, rows: 24 });
    await vi.waitFor(() => expect(exits).toHaveLength(1));

    account = "new";
    gate = new Promise<void>((resolve) => (release = resolve));
    terminals.rebind(id);
    exits[0]!(129);
    await vi.waitFor(() => expect(output).toContain("[cage] 正在用新账号续接"));
    expect(terminals.list()[0]!.accountId).toBe("");

    release();
    await vi.waitFor(() => expect(exits).toHaveLength(2));
    expect(launched).toEqual(["old", "new"]);
    expect(output.split("[cage] 正在用新账号续接")).toHaveLength(2);
  });

  it("Codex 启动时的瞬时失败会重试，正常退出不会", () => {
    expect(shouldRetrySession(1, "Error: account/read failed: account/read failed: workspace routing discovery failed (code -32603)")).toBe(true);
    expect(shouldRetrySession(1, "mkfifo: fifo '/home/cage/.cage/runs/1574.fifo' を作成できません: ファイルが存在します")).toBe(true);
    expect(shouldRetrySession(1, "网络未放行，拒绝启动：正在执行关键检查")).toBe(true);
    expect(shouldRetrySession(0, "account/read failed")).toBe(false);
    expect(shouldRetrySession(1, "会话已结束")).toBe(false);
  });

  it("Codex 0.178 起续接时去掉 --add-dir，新建会话仍保留", () => {
    const resume = withDependencyDirs(["codex", "resume", "native-1"], ["/Users/me/.m2/repository"]);
    expect(commandUsesCodexResume(resume)).toBe(true);
    expect(commandUsesCodexResume(["codex", "--model", "x", "exec", "resume", "native-1"])).toBe(true);
    expect(commandUsesCodexResume(["codex", "--add-dir", "/dep", "fix it"])).toBe(false);
    expect(codexOmitsAddDirOnResume("codex-cli 0.180.0")).toBe(true);
    expect(codexOmitsAddDirOnResume("codex-cli 0.177.4")).toBe(false);
    expect(codexOmitsAddDirOnResume("")).toBe(true);
    expect(stripAddDir(["codex", "--add-dir=/handoff", "--add-dir", "/Users/me/.m2/repository", "resume", "native-1"])).toEqual([
      "codex",
      "resume",
      "native-1",
    ]);
  });

  it("识别 Grok Build，并在切换后找回原来的 Cursor CLI", () => {
    expect(isGrokCli("grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]")).toBe(true);
    expect(isGrokCli("2026.12.23-045d656")).toBe(false);
    expect(isGrokCli("", "/home/cage/.grok/bin/agent-host")).toBe(true);
    const home = tempDir("cursor-cli-");
    const previous = path.join(home, "cursor-agent");
    fs.writeFileSync(previous, "#!/bin/sh\necho 2026.12.23-045d656\n", { mode: 0o755 });
    const config = path.join(home, "cursor-config");
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, "grok-switch.json"), JSON.stringify({ state: "active", previous: { cursorAgentTarget: previous } }));
    expect(findCursorCliBinary(home, { PATH: "" }, config)).toBe(previous);
  });

  it("沿用 Cursor CLI 时阻止它在终端里转交给 Grok", () => {
    const env: NodeJS.ProcessEnv = {};
    prepareCursorEnv(env, "a1", "cursor");
    expect(env).toEqual({ CURSOR_AGENT_GROK_HANDOFF: "1" });
  });

  it("Cursor 与 Grok 同时安装时按会话指定的 CLI 启动，互不回退", () => {
    const home = tempDir("dual-cli-");
    const cursor = path.join(home, ".local", "share", "cursor-agent", "versions", "2026.12.23-045d656", "cursor-agent");
    const grok = path.join(home, ".grok", "bin", "agent-host");
    fs.mkdirSync(path.dirname(cursor), { recursive: true });
    fs.mkdirSync(path.dirname(grok), { recursive: true });
    fs.writeFileSync(cursor, "#!/bin/sh\necho 2026.12.23-045d656\n", { mode: 0o755 });
    fs.writeFileSync(grok, "#!/bin/sh\necho grok 2.0.25\n", { mode: 0o755 });
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    fs.symlinkSync(grok, path.join(home, ".local", "bin", "agent"));
    const env = { PATH: path.join(home, ".local", "bin") };
    pinCliLinks(home, env);
    expect(fs.realpathSync(path.join(home, ".local", "bin", "agent"))).toBe(fs.realpathSync(cursor));
    expect(fs.realpathSync(path.join(home, ".local", "bin", "grok"))).toBe(fs.realpathSync(grok));
    expect(fs.realpathSync(findCursorCliBinary(home, env))).toBe(fs.realpathSync(cursor));
    expect(findGrokCliBinary(home, env)).toBe(fs.realpathSync(grok));
    expect(fs.realpathSync(resolveCursorLaunch(env, home, "cursor").binary)).toBe(fs.realpathSync(cursor));
    expect(resolveCursorLaunch(env, home, "cursor").dialect).toBe("cursor");
    expect(resolveCursorLaunch(env, home, "grok")).toEqual({ binary: fs.realpathSync(grok), dialect: "grok" });
  });

  it("指定 Cursor 会话时，即使只剩 Grok 也不改去启动 Grok", () => {
    const home = tempDir("cursor-only-");
    const grok = path.join(home, ".grok", "bin", "agent-host");
    fs.mkdirSync(path.dirname(grok), { recursive: true });
    fs.writeFileSync(grok, "#!/bin/sh\necho grok 2.0.25\n", { mode: 0o755 });
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    fs.symlinkSync(grok, path.join(home, ".local", "bin", "agent"));
    expect(() => resolveCursorLaunch({ PATH: path.join(home, ".local", "bin") }, home, "cursor")).toThrow(/Cursor CLI/);
  });

  it("Grok 新建会话用 --session-id，续接时去掉 --add-dir", () => {
    expect(buildCommand("cursor", "s1", false, [], false, undefined, "", false, "grok")).toEqual(["agent", "--session-id", "s1"]);
    expect(buildCommand("cursor", "", false, [], true, undefined, "", false, "grok")).toEqual(["agent", "login", "--oauth"]);
    expect(buildCommand("cursor", "s1", true, ["--model", "x", "--add-dir", "/dep"], false, undefined, "", false, "grok")).toEqual([
      "agent",
      "--model",
      "x",
      "--resume",
      "s1",
    ]);
    const resume = withDependencyDirs(["agent", "--resume", "s1"], ["/Users/me/.m2/repository"]);
    expect(commandUsesCursorResume(resume)).toBe(true);
    expect(commandUsesCursorResume(["agent", "--session-id", "s1"])).toBe(false);
    expect(grokOmitsAddDirOnResume(resume, "grok")).toBe(true);
    expect(grokOmitsAddDirOnResume(resume, "cursor")).toBe(false);
    expect(stripAddDir(resume)).toEqual(["agent", "--resume", "s1"]);
    expect(parseGrokUsage({ usedPercent: 12, resetsAt: "2026-12-27T00:00:00.000Z" })).toEqual([
      { name: "plan", used: 12, resetsAt: "2026-12-27T00:00:00.000Z" },
    ]);
  });

  it("预先信任依赖目录，避免启动时再确认 --add-dir", () => {
    const dir = tempDir("trust-");
    const file = path.join(dir, ".claude.json");
    const dep = path.join(dir, "npm-cache");
    fs.mkdirSync(dep);
    fs.writeFileSync(file, JSON.stringify({ projects: { [dep]: { allowedTools: ["Read"] } } }));
    trustClaudeProject(file, [dep, "relative", "/missing/dep"]);
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as {
      projects: Record<string, { hasTrustDialogAccepted?: boolean; allowedTools?: string[] }>;
    };
    expect(saved.projects[dep]).toEqual({ allowedTools: ["Read"], hasTrustDialogAccepted: true });
    expect(saved.projects["/missing/dep"]?.hasTrustDialogAccepted).toBe(true);
    expect(saved.projects.relative).toBeUndefined();
    trustClaudeProject(file, [dep]);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).projects[dep].hasTrustDialogAccepted).toBe(true);
  });

  it("登录走官方登录命令", () => {
    expect(buildCommand("claude", "", false, [], true)).toEqual(["claude", "auth", "login", "--claudeai"]);
    expect(buildCommand("cursor", "", false, [], true)).toEqual(["agent", "login"]);
    expect(buildCommand("codex", "", false, [], true)).toEqual(["codex", "login"]);
  });

  it("登录等待授权码时能从页面取出代码，回调地址交给 CLI 自己处理", () => {
    expect(waitingForLoginCode("Paste code here if prompted >")).toBe(true);
    expect(extractLoginCode("https://claude.ai/oauth/code", "Authentication Code\nabcdefghijklmnopqrstuvwxyz012345#ABCDEFGH")).toBe(
      "abcdefghijklmnopqrstuvwxyz012345#ABCDEFGH",
    );
    expect(extractLoginCode("http://localhost:34777/callback?code=from-browser&state=xyz", "ok")).toBe("");
    expect(extractLoginUrl("Open a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=abc&mode=login\n")).toBe(
      "https://cursor.com/loginDeepControl?challenge=abc&mode=login",
    );
    expect(
      extractLoginUrl("Starting local login server on http://localhost:1455.\nOpen https://auth.openai.com/oauth/authorize?client_id=x\n"),
    ).toBe("https://auth.openai.com/oauth/authorize?client_id=x");
    expect(loginPageReady("https://cursor.com/loginDeepControl?challenge=abc")).toBe(true);
    expect(loginPageReady("chrome://newtab/")).toBe(false);
    expect(loginPageReady("chrome-error://chromewebdata/")).toBe(false);
    expect(openCommand("https://cursor.com/loginDeepControl?challenge=abc", "acc1", true)).toContain("CAGE_FRESH=1");
    expect(openCommand("https://cursor.com/loginDeepControl?challenge=abc", "acc1")).not.toContain("CAGE_FRESH=1");
    expect(fs.readFileSync(path.resolve("guest/cage-open"), "utf8")).toContain("about:blank");
    expect(fs.readFileSync(path.resolve("guest/cage-open"), "utf8")).toContain("--disable-gpu");
    expect(fs.readFileSync(path.resolve("guest/cage-open"), "utf8")).toContain("--disable-gpu-compositing");
    expect(fs.readFileSync(path.resolve("guest/chromium-blank.json"), "utf8")).toContain("about:blank");
    expect(fs.readFileSync(path.resolve("guest/setup-swap.sh"), "utf8")).toContain('size_gb="${1:-16}"');
    expect(fs.readFileSync(path.resolve("guest/setup-tunnel.sh"), "utf8")).toContain('swap_gb="${2:-16}"');
    expect(fs.readFileSync(path.resolve("guest/setup-disk.sh"), "utf8")).toContain("growpart");
    expect(fs.readFileSync(path.resolve("guest/setup-tunnel.sh"), "utf8")).toContain("setup-disk.sh");
    expect(fs.readFileSync(path.resolve("guest/setup-tunnel.sh"), "utf8")).toContain("setup-swap.sh");
  });

  it("识别本机图片路径，并生成虚拟机内的粘贴文件名", () => {
    const dir = tempDir("paste-");
    const file = path.join(dir, "shot.png");
    fs.writeFileSync(file, "png");
    expect(hostImagePath(file)).toBe(fs.realpathSync(file));
    expect(hostImagePath(`file://${file}`)).toBe(fs.realpathSync(file));
    expect(hostImagePath(path.join(dir, "note.txt"))).toBeUndefined();
    expect(hostImagePath("看看这张图")).toBeUndefined();
    expect(pasteFileName(".png", 1)).toMatch(/^paste-1-[0-9a-f]{8}\.png$/);
  });

  it("从 OSC 52 取出要复制的文本", () => {
    const payload = Buffer.from("已经复制了 m2-jtc", "utf8").toString("base64");
    expect(oscClipboardText(`c;${payload}`)).toBe("已经复制了 m2-jtc");
    expect(oscClipboardText(`;${payload}`)).toBe("已经复制了 m2-jtc");
    expect(oscClipboardText("c;?")).toBeUndefined();
    expect(oscClipboardText("p;" + payload)).toBeUndefined();
  });

  it("从终端标题判断会话是否正在执行", () => {
    expect(titleBusy("◐ Cage 迁移")).toBe(true);
    expect(titleBusy("◑ Cage 迁移")).toBe(true);
    expect(titleBusy("✳ Cursor 会话交接记录")).toBe(false);
    expect(titleBusy("⠹ Cursor Agent")).toBe(true);
    expect(titleBusy("⏳ Working… · demo")).toBe(true);
    expect(titleBusy("✅ Ready · demo")).toBe(false);
    expect(titleBusy("Cage 迁移")).toBeUndefined();
    expect(titleBusy("Claude Code Handoff - ✅ Ready")).toBe(false);
    expect(titleBusy("Claude Code Handoff - ⏳ Working ...")).toBe(true);
    expect(cleanTitle("◑ Cage 迁移")).toBe("Cage 迁移");
    expect(oscTitles("\x1b]0;◐ 任务\x07\x1b]0;✳ 任务\x07")).toEqual(["◐ 任务", "✳ 任务"]);
    expect(screenBusy("7 tasks\nRunning 1 agent…\nRunning in background")).toBe(true);
    expect(screenBusy("Running 1 agent…\n1 agent completed\n7 tasks")).toBe(false);
    expect(screenBusy("7 tasks\nClaude-Sonnet 5.6")).toBe(false);
    expect(screenBusy("→ Add a follow-up")).toBe(false);
    expect(screenIdle("→ Add a follow-up")).toBe(true);
    expect(screenBusy("Working  32 tokens\n→ Add a follow-up                    ctrl+c to stop")).toBe(true);
    expect(screenIdle("Working  32 tokens\n→ Add a follow-up                    ctrl+c to stop")).toBe(false);
    expect(screenBusy("ctrl+c to stop\n→ Add a follow-up")).toBe(false);
    expect(screenIdle("ctrl+c to stop\n→ Add a follow-up")).toBe(true);
    expect(screenBusy("Running 1 agent…\nRunning in background\n→ Add a follow-up")).toBe(true);
    expect(screenIdle("Running 1 agent…\nRunning in background\n→ Add a follow-up")).toBe(false);
    expect(titleBusy("⠋ pos")).toBe(true);
    expect(titleBusy("Thinking | pos")).toBe(true);
    expect(titleBusy("pos")).toBeUndefined();
    expect(screenBusy("Working (12s • Esc to interrupt)\n› Ask Codex to do anything")).toBe(true);
    expect(screenIdle("Working (12s • Esc to interrupt)\n› Ask Codex to do anything")).toBe(false);
    expect(screenBusy("Worked for 3m 48s\n› Ask Codex to do anything\n? for shortcuts")).toBe(false);
    expect(screenIdle("Worked for 3m 48s\n› Ask Codex to do anything\n? for shortcuts")).toBe(true);
    expect(screenBusy("› Ask a follow-up question\nesc to interrupt")).toBe(true);
    expect(screenIdle("esc to interrupt\n› Ask a follow-up question")).toBe(true);
  });

  it("只有限流错误记为限流", () => {
    expect(applyHook({}, { hook_event_name: "StopFailure", error: "rate_limit" }).rateLimitedAt).toBeTruthy();
    expect(applyHook({}, { hook_event_name: "StopFailure", error: "overloaded" }).rateLimitedAt).toBeUndefined();
    expect(applyHook({ rateLimitedAt: 1 }, { hook_event_name: "UserPromptSubmit" }).rateLimitedAt).toBeUndefined();
    expect(applyHook({ rateLimitedAt: 1 }, { hook_event_name: "Stop" }).rateLimitedAt).toBe(1);

    const lost = {
      hook_event_name: "StopFailure",
      error: "server_error",
      last_assistant_message: "API Error: Connection lost mid-response. The response above may be incomplete.",
    };
    const first = applyHook({}, lost, 5);
    expect(first).toMatchObject({ interruptedAt: 5, interruptions: 1 });
    // 紧跟着的 Stop 带的还是报错文字，不能清掉。
    expect(applyHook(first, { hook_event_name: "Stop", last_assistant_message: lost.last_assistant_message }).interruptedAt).toBe(5);
    // 自动输入的“继续”保留连续次数，用户自己的提示词清零。
    const resumed = applyHook(first, { hook_event_name: "UserPromptSubmit", prompt: "继续" });
    expect(resumed.interruptedAt).toBeUndefined();
    expect(applyHook(resumed, lost, 9)).toMatchObject({ interruptedAt: 9, interruptions: 2 });
    expect(applyHook(first, { hook_event_name: "UserPromptSubmit", prompt: "换个问题" }).interruptions).toBeUndefined();
    expect(applyHook(first, { hook_event_name: "Stop", last_assistant_message: "完成了" }).interruptedAt).toBeUndefined();
    expect(applyHook({}, { ...lost, last_assistant_message: "API Error: 400 invalid_request_error" }).interruptedAt).toBeUndefined();
    expect(applyHook({}, { ...lost, error: "rate_limit" }).interruptedAt).toBeUndefined();
    expect(CURSOR_LIMIT.test("You've hit your usage limit")).toBe(true);
    expect(CODEX_LIMIT.test("You've hit your usage limit")).toBe(true);
  });
});

describe("额度", () => {
  it("未重置的满额窗口才算耗尽，取最晚重置时间", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    const windows = [
      { name: "5h", used: 100, resetsAt: "2026-01-01T02:00:00Z" },
      { name: "7d", used: 100, resetsAt: now / 1000 + 86_400 },
    ];
    expect(exhausted(windows, now)).toEqual({ full: true, resetAt: now + 86_400_000 });
    expect(exhausted([{ name: "5h", used: 100, resetsAt: "2025-12-31T00:00:00Z" }], now).full).toBe(false);
    expect(exhausted([{ name: "5h", used: 80 }], now).full).toBe(false);
    expect(
      exhausted(
        [
          { name: "auto", used: 100, resetsAt: "2026-01-02T00:00:00Z" },
          { name: "api", used: 20, resetsAt: "2026-01-02T00:00:00Z" },
        ],
        now,
      ).full,
    ).toBe(false);
    expect(
      exhausted(
        [
          { name: "auto", used: 100, resetsAt: "2026-01-02T00:00:00Z" },
          { name: "api", used: 100, resetsAt: "2026-01-02T00:00:00Z" },
        ],
        now,
      ),
    ).toEqual({ full: true, resetAt: Date.parse("2026-01-02T00:00:00Z") });
  });

  it("解析两种 CLI 的额度返回", () => {
    expect(parseClaudeUsage({ rate_limits: { five_hour: { utilization: 42, resets_at: "x" } } })).toEqual([
      { name: "5h", used: 42, resetsAt: "x" },
    ]);
    expect(parseCursorUsage({ planUsage: { includedSpend: 50, limit: 200 } })[0].used).toBe(25);
    expect(parseCursorUsage({})).toEqual([]);
    expect(
      parseCursorUsage({
        billingCycleEnd: "1798008636000",
        planUsage: { autoPercentUsed: 8.2, apiPercentUsed: "46.4", totalPercentUsed: 17.3 },
      }),
    ).toEqual([
      { name: "auto", used: 8.2, resetsAt: "2026-12-23T06:50:36.000Z" },
      { name: "api", used: 46.4, resetsAt: "2026-12-23T06:50:36.000Z" },
    ]);
    expect(parseCursorUsage({ planUsage: { apiPercentUsed: 12 }, billingCycleEnd: "2026-12-27T08:50:36.000Z" })).toEqual([
      { name: "auto", used: 0, resetsAt: "2026-12-27T08:50:36.000Z" },
      { name: "api", used: 12, resetsAt: "2026-12-27T08:50:36.000Z" },
    ]);
    expect(
      parseCodexUsage({
        rateLimits: {
          primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: "2026-12-23T10:00:00Z" },
          secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: "2026-12-30T10:00:00Z" },
        },
      }),
    ).toEqual([
      { name: "5h", used: 40, resetsAt: "2026-12-23T10:00:00Z" },
      { name: "7d", used: 12, resetsAt: "2026-12-30T10:00:00Z" },
    ]);
  });
});

describe("账号目录", () => {
  it("已有内容并入共享目录后替换为链接", () => {
    const base = tempDir();
    const link = path.join(base, "account", "projects");
    const shared = path.join(base, "shared");
    fs.mkdirSync(link, { recursive: true });
    fs.writeFileSync(path.join(link, "s.jsonl"), "1");
    linkShared(link, shared);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(shared, "s.jsonl"), "utf8")).toBe("1");
  });
});

describe("命令行", () => {
  it("提取 cage 自己的参数，其余透传", () => {
    expect(takeOption(["--model", "x", "--cage-account", "work"], "--cage-account")).toEqual({ value: "work", rest: ["--model", "x"] });
  });

  it("解析配置命令", () => {
    expect(configPatch(["upstream", "proxy", "socks5://127.0.0.1:7890"])).toEqual({
      upstream: { mode: "proxy", url: "socks5://127.0.0.1:7890" },
    });
    expect(configPatch(["exit", "static"]).exitRule).toMatchObject({ mode: "static", scope: "any" });
    expect(configPatch(["ports", "off"])).toEqual({ forwardPorts: false });
    expect(configPatch(["env-agent", "cursor"])).toEqual({ envAgent: "cursor" });
    expect(configPatch(["env-agent", "claude", "haiku"])).toEqual({ envAgent: "claude", envModel: "haiku" });
    expect(() => configPatch(["env-agent", "claude", "--yolo"])).toThrow(/模型名无效/);
    expect(configPatch(["handoff", "cursor,claude,codex"])).toEqual({ handoffOrder: ["cursor", "claude", "codex"] });
    expect(configPatch(["switch", "auto"])).toEqual({ switchMode: "ask" });
    expect(configPatch(["switch", "off"])).toEqual({ switchMode: "off" });
    expect(configPatch(["vm", "cpus", "4"])).toEqual({ vm: { cpus: 4 } });
    expect(configPatch(["vm", "memory", "6"])).toEqual({ vm: { memoryMiB: 6144 } });
    expect(configPatch(["vm", "disk", "60"])).toEqual({ vm: { diskGiB: 60 } });
    expect(configPatch(["vm", "swap", "16"])).toEqual({ vm: { swapGiB: 16 } });
    expect(() => configPatch(["nope"])).toThrow();
  });
});
