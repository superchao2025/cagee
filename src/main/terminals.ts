// 应用内终端：本机伪终端里跑 ssh，进程本身在虚拟机内。关掉窗口不结束会话。
import { randomUUID } from "node:crypto";
import * as pty from "node-pty";
import type { ContinueRequest, LimitProposal, Run } from "../core/daemon";
import type { Agent } from "../core/gateway/policy";
import type { DeployTarget, QuickAction } from "../core/quickActions";
import type { SessionCli } from "../core/sessions";
import { runSessionLoop, type Api, type LimitDecision } from "../core/sessionLoop";
import { AUTO_RESUME_PROMPT } from "../guest/common";
import { quote, sshArgs, sshExec } from "../core/vm/ssh";
import { extractLoginCode, extractLoginUrl, loginPageReady, readBrowserPage, waitingForLoginCode } from "./loginAssist";
import { SessionScreen } from "./sessionScreen";
import { sessionWorking, storableTitle } from "./sessionTitle";

export interface TerminalRequest {
  kind: "session" | "login";
  agent: Agent;
  /** Cursor 会话启动 Cursor CLI 或 Grok。 */
  cli?: SessionCli;
  /** 会话的项目目录；登录时不用。 */
  cwd?: string;
  /** 续接的回收站会话。 */
  resume?: string;
  /** 从另一个工具的这个回收站会话接力。 */
  from?: string;
  /** 项目快捷按钮开的会话。 */
  action?: QuickAction;
  /** 部署到服务端的目标。 */
  target?: DeployTarget;
  /** 设置页用 Agent 方式添加 MCP 时，用户粘贴的安装说明。 */
  mcpInstall?: string;
  /** 按确认框的选择接手，作为本次启动。 */
  continue?: ContinueRequest;
  /** 重启后接着等额度恢复，不重新启动 CLI。 */
  waitLimit?: boolean;
  /** 登录时的账号名称。 */
  account?: string;
  cols: number;
  rows: number;
}

export interface TerminalInfo {
  id: string;
  kind: "session" | "login";
  agent: Agent;
  cli?: SessionCli;
  cwd: string;
  action?: QuickAction;
  sessionId: string;
  account: string;
  accountId: string;
  title: string;
  running: boolean;
  /** CLI 正在执行当前回合。 */
  busy: boolean;
  exitCode: number | null;
  /** 额度用完后的选择建议；有值时界面弹出确认框。 */
  limit: LimitProposal | null;
  /** 用户取消后正在等原账号额度恢复。 */
  limitWait: boolean;
  /** 登录 CLI 正在等待授权码。 */
  waitingForCode: boolean;
}

interface Terminal {
  info: TerminalInfo;
  output: string;
  /** 会话画面，用来判断是否正在执行。 */
  screen?: SessionScreen;
  cols: number;
  rows: number;
  pty?: pty.IPty;
  decide?: (decision: LimitDecision) => void;
  closed: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** 已经看不到执行中的标记，正在等确认后判为空闲。 */
  settling: boolean;
  /** 正在把会话切到新账号，当前循环应立刻退出。 */
  rebinding: boolean;
  /** 为了转成对话而结束，当前循环写完结束状态后退出。 */
  halting?: boolean;
  /** 当前这一轮循环。 */
  done?: Promise<void>;
  abortWait?: () => void;
  runId: string;
  /** 输入框里可能有用户还没提交的内容。 */
  draft: boolean;
  /** 已经处理过的那次中断。 */
  handledInterrupt: number;
  /** 每次回合结束加一，让上一轮还在等网络的续接作废。 */
  resumeToken: number;
}

export type TerminalEvent = { type: "data"; id: string; data: string } | { type: "list"; terminals: TerminalInfo[] };

const SCROLLBACK = 200_000;
const SESSION_RETRY_LIMIT = 6;
const HALT_WAIT_MS = 25_000;
const TRANSIENT_SESSION_FAILURE =
  /account\/read failed|workspace routing discovery (failed|timed out)|mkfifo|网络未放行|拒绝启动|ファイルが存在します|File exists/i;

const AUTO_RESUME_LIMIT = 3;
const AUTO_RESUME_WAIT_MS = 10 * 60_000;
/** 回合结束后稍等再读运行状态，让 hook 先写完。 */
const INTERRUPT_CHECK_MS = 2_000;
/** 执行中的 CLI 会一直刷新转圈和计时；这么久没有任何输出就不可能还在执行。 */
const QUIET_MS = 10_000;
/** 重绘到一半时状态行可能暂时缺失，稍等再判为空闲。 */
const SETTLE_MS = 1_000;

/** 按键之后输入框里是否还有没提交的内容。 */
export function draftAfter(draft: boolean, data: string): boolean {
  // 回车提交，Ctrl+C、Ctrl+U 清空。
  if (data === "\r" || data === "\x03" || data === "\x15") return false;
  // 上下键会把历史提示词调回输入框。
  if (/^\x1b(\[|O)[AB]$/.test(data)) return true;
  // 其他控制序列（方向、焦点、终端查询应答）不算打字；括号粘贴除外。
  if (data.startsWith("\x1b") && !data.startsWith("\x1b[200~")) return draft;
  // 空输入框里单按数字是在选确认框的选项。
  if (!draft && /^[1-9]$/.test(data)) return false;
  return true;
}

/** 网络放行且该工具没有受限或暂停。 */
async function networkOpen(api: Api, agent: Agent): Promise<boolean> {
  const status = await api<{
    phase?: string;
    gate?: { mode?: string; suspended?: Record<string, string> };
    blocked?: Record<string, string>;
  }>("GET", "/status");
  const suspended = status.gate?.suspended ?? {};
  return status.phase === "ready" && status.gate?.mode === "open" && !suspended.all && !suspended[agent] && !status.blocked?.[agent];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** CLI 因残留 FIFO 或启动时网络中断退出时，可以自动再续接。正常退出不重试。 */
export function shouldRetrySession(code: number, output: string): boolean {
  return code !== 0 && TRANSIENT_SESSION_FAILURE.test(output);
}

export class Terminals {
  private items = new Map<string, Terminal>();
  /** 用户刚删除、关闭请求还没写进记录的会话，避免重启恢复逻辑立刻再打开。 */
  private closedSessions = new Set<string>();

  constructor(
    private api: Api,
    private emit: (event: TerminalEvent) => void,
  ) {}

  list(): TerminalInfo[] {
    return [...this.items.values()].map((item) => item.info);
  }

  output(id: string): string {
    return this.items.get(id)?.output ?? "";
  }

  open(request: TerminalRequest): string {
    const info: TerminalInfo = {
      id: randomUUID(),
      kind: request.kind,
      agent: request.agent,
      cli: request.cli,
      cwd: request.cwd ?? "",
      action: request.action,
      sessionId: request.resume ?? request.continue?.sessionId ?? request.from ?? "",
      account: request.account ?? "",
      accountId: "",
      title: "",
      running: true,
      busy: false,
      exitCode: null,
      limit: null,
      limitWait: false,
      waitingForCode: false,
    };
    const item: Terminal = {
      info,
      output: "",
      cols: request.cols,
      rows: request.rows,
      closed: false,
      settling: false,
      rebinding: false,
      runId: "",
      draft: false,
      handledInterrupt: 0,
      resumeToken: 0,
    };
    if (request.resume) this.closedSessions.delete(request.resume);
    if (request.continue?.sessionId) this.closedSessions.delete(request.continue.sessionId);
    this.items.set(info.id, item);
    this.changed();
    item.done = this.drive(item, request);
    return info.id;
  }

  input(id: string, data: string): void {
    const item = this.items.get(id);
    if (!item) return;
    item.draft = draftAfter(item.draft, data);
    item.pty?.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const item = this.items.get(id);
    if (!item || cols < 2 || rows < 2) return;
    item.cols = cols;
    item.rows = rows;
    item.pty?.resize(cols, rows);
    item.screen?.resize(cols, rows);
  }

  decide(id: string, decision: LimitDecision): void {
    const item = this.items.get(id);
    item?.decide?.(decision);
  }

  reopenLimit(id: string): void {
    const item = this.items.get(id);
    if (!item?.info.limit) return;
    item.info.limitWait = false;
    this.changed();
  }

  /** 会话已结束时重新接入；保留原终端输出。 */
  reconnect(id: string): boolean {
    const item = this.items.get(id);
    if (!item || item.info.kind !== "session" || item.info.running) return false;
    const switching = item.rebinding;
    // 旧循环已经退出；不清掉的话，新循环在启动 CLI 前就会退出并再次续接。
    item.rebinding = false;
    // CLI 启动前账号未定。留着旧账号会被定时的账号比对当成又切换了一次。
    item.info.accountId = "";
    item.closed = false;
    item.abortWait = undefined;
    item.info.running = true;
    item.info.busy = false;
    item.info.exitCode = null;
    item.info.limit = null;
    item.info.limitWait = false;
    if (item.info.sessionId) this.closedSessions.delete(item.info.sessionId);
    this.changed();
    this.note(item, switching ? "正在用新账号续接" : "正在重新连接");
    item.done = this.drive(item, {
      kind: "session",
      agent: item.info.agent,
      cwd: item.info.cwd,
      resume: item.info.sessionId || undefined,
      cols: item.cols,
      rows: item.rows,
    });
    return true;
  }

  /** 当前账号已切换：结束旧 CLI，再用新账号续接同一会话。 */
  rebind(id: string): boolean {
    const item = this.items.get(id);
    if (!item || item.info.kind !== "session" || item.closed) return false;
    if (item.rebinding) return true;
    if (!item.info.running) return this.reconnect(id);
    item.rebinding = true;
    item.decide?.({ action: "cancel" });
    item.abortWait?.();
    item.pty?.kill("SIGHUP");
    this.note(item, "账号已切换，正在用新账号续接");
    this.changed();
    return true;
  }

  rebindAgent(agent: Agent, accountId: string): void {
    for (const item of this.items.values()) {
      if (item.info.kind !== "session" || item.info.agent !== agent || !item.info.running) continue;
      if (item.info.accountId && item.info.accountId === accountId) continue;
      this.rebind(item.info.id);
    }
  }

  /** 停止 CLI，记录仍留在列表，不进入回收站。 */
  stop(id: string): void {
    const item = this.items.get(id);
    if (!item) return;
    item.closed = true;
    item.decide?.({ action: "cancel" });
    this.clearIdle(item);
    item.pty?.kill("SIGHUP");
    this.items.delete(id);
    this.changed();
    if (item.info.kind === "session" && item.info.sessionId) {
      // 停止请求写进记录之前，恢复逻辑不能又把它打开。
      this.closedSessions.add(item.info.sessionId);
      void this.api("POST", "/sessions/stop", { id: item.info.sessionId }).catch(() => undefined);
    }
  }

  /** 结束这些会话的终端，等结束状态写进记录。记录保持进行中，恢复逻辑不会再打开它们。 */
  async halt(sessionIds: string[]): Promise<void> {
    const wanted = new Set(sessionIds);
    for (const id of wanted) this.closedSessions.add(id);
    const items = [...this.items.values()].filter((item) => item.info.kind === "session" && wanted.has(item.info.sessionId));
    for (const item of items) {
      item.halting = true;
      item.rebinding = false;
      this.release(item.info.id);
      item.abortWait?.();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(items.map((item) => item.done)),
      new Promise((resolve) => (timer = setTimeout(resolve, HALT_WAIT_MS))),
    ]);
    clearTimeout(timer);
  }

  /** 把会话交给另一个终端继续，不把记录放进回收站。 */
  release(id: string): void {
    const item = this.items.get(id);
    if (!item) return;
    item.closed = true;
    item.decide?.({ action: "cancel" });
    this.clearIdle(item);
    item.pty?.kill("SIGHUP");
    this.items.delete(id);
    this.changed();
  }

  close(id: string): void {
    const item = this.items.get(id);
    if (!item) return;
    item.closed = true;
    item.decide?.({ action: "cancel" });
    this.clearIdle(item);
    item.pty?.kill("SIGHUP");
    this.items.delete(id);
    this.changed();
    if (item.info.kind === "session" && item.info.sessionId) this.archive(item.info.sessionId);
  }

  archive(sessionId: string): void {
    if (!sessionId) return;
    this.closedSessions.add(sessionId);
    void this.api("POST", "/sessions/close", { id: sessionId }).catch(() => undefined);
  }

  closed(sessionId: string): boolean {
    return this.closedSessions.has(sessionId);
  }

  private changed(): void {
    this.emit({ type: "list", terminals: this.list() });
  }

  private write(item: Terminal, data: string): void {
    item.output = (item.output + data).slice(-SCROLLBACK);
    this.emit({ type: "data", id: item.info.id, data });
  }

  private note(item: Terminal, text: string): void {
    this.write(item, `\r\n\x1b[90m[cagemate] ${text}\x1b[0m\r\n`);
  }

  private exec(item: Terminal, remoteCommand: string): Promise<number> {
    if (item.closed) return Promise.resolve(0);
    return new Promise((resolve) => {
      const child = pty.spawn("/usr/bin/ssh", [...sshArgs(["-tt", "-o", "BatchMode=yes"]), remoteCommand], {
        name: "xterm-256color",
        cols: item.cols,
        rows: item.rows,
        env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "", TERM: "xterm-256color" },
      });
      item.pty = child;
      const screen = item.info.kind === "session" ? new SessionScreen(item.cols, item.rows) : undefined;
      item.screen = screen;
      item.draft = false;
      this.setBusy(item, false);
      child.onData((data) => {
        this.write(item, data);
        screen?.write(data, () => {
          // 解析完成时这个进程可能已经退出或被替换。
          if (item.closed || item.pty !== child) return;
          this.readTitle(item, screen.title);
          this.syncBusy(item, screen);
        });
      });
      child.onExit(({ exitCode }) => {
        item.pty = undefined;
        this.setBusy(item, false);
        resolve(exitCode);
      });
    });
  }

  /** CLI 用终端标题写会话摘要；前缀符号表示忙碌或空闲。名称一出现就写入会话记录。 */
  private readTitle(item: Terminal, raw: string): void {
    const title = storableTitle(raw, item.info.cwd);
    if (!title || title === item.info.title) return;
    item.info.title = title;
    this.changed();
    if (item.info.kind === "session" && item.info.sessionId) {
      void this.api("POST", "/sessions/auto-title", { id: item.info.sessionId, title }).catch(() => undefined);
    }
  }

  /** 同一终端换到另一个会话时丢掉旧名称，避免串到新会话。 */
  private bindSession(item: Terminal, sessionId: string): void {
    if (item.info.sessionId && item.info.sessionId !== sessionId) item.info.title = "";
    item.info.sessionId = sessionId;
  }

  private syncBusy(item: Terminal, screen: SessionScreen): void {
    if (!item.info.running) return;
    if (sessionWorking(item.info.agent, screen.title, screen.lines())) {
      this.idleAfter(item, QUIET_MS);
      this.setBusy(item, true);
    } else if (item.info.busy && !item.settling) {
      this.idleAfter(item, SETTLE_MS);
      item.settling = true;
    }
  }

  private idleAfter(item: Terminal, ms: number): void {
    this.clearIdle(item);
    item.idleTimer = setTimeout(() => this.setBusy(item, false), ms);
  }

  private setBusy(item: Terminal, busy: boolean): void {
    if (item.info.busy === busy) return;
    item.info.busy = busy;
    if (!busy) this.clearIdle(item);
    this.changed();
    if (!busy && item.pty && item.info.kind === "session" && item.info.agent === "claude") void this.resumeInterrupted(item);
  }

  /** 回合因连接中断结束时，等网络放行后替用户输入“继续”。 */
  private async resumeInterrupted(item: Terminal): Promise<void> {
    const token = ++item.resumeToken;
    const child = item.pty;
    const runId = item.runId;
    // 新回合、会话重启或关闭后，这次续接作废。
    const stale = () => item.closed || item.rebinding || item.resumeToken !== token || item.pty !== child || item.info.busy;
    try {
      await sleep(INTERRUPT_CHECK_MS);
      if (stale()) return;
      const found = await this.api<{ at: number; count: number } | null>("POST", "/sessions/interrupted", { runId });
      if (stale() || !found || found.at === item.handledInterrupt) return;
      if (found.count > AUTO_RESUME_LIMIT) return;
      const deadline = Date.now() + AUTO_RESUME_WAIT_MS;
      while (!(await networkOpen(this.api, item.info.agent).catch(() => false))) {
        if (stale() || Date.now() >= deadline) return;
        await sleep(1_000);
      }
      if (stale()) return;
      item.handledInterrupt = found.at;
      // 用户已经在打字时由用户自己处理。
      if (item.draft) return;
      child?.write(AUTO_RESUME_PROMPT);
      // 文本和回车分开发送，避免被当成粘贴。
      await sleep(200);
      if (item.pty === child && !item.draft) child?.write("\r");
    } catch {
      // 读不到运行状态时不自动续接。
    }
  }

  private clearIdle(item: Terminal): void {
    item.settling = false;
    if (!item.idleTimer) return;
    clearTimeout(item.idleTimer);
    item.idleTimer = undefined;
  }

  private async drive(item: Terminal, request: TerminalRequest): Promise<void> {
    let attempt = 0;
    for (;;) {
      let code = 1;
      let detail = "";
      const started = item.output.length;
      try {
        code = request.kind === "login" ? await this.login(item, request) : await this.session(item, request);
      } catch (err) {
        detail = (err as Error).message;
        this.note(item, detail);
        if (item.rebinding) item.rebinding = false;
      }
      if (item.closed) return;
      if (item.rebinding && request.kind === "session") {
        item.info.running = false;
        this.reconnect(item.info.id);
        return;
      }
      if (request.kind === "session" && attempt < SESSION_RETRY_LIMIT && shouldRetrySession(code, `${item.output.slice(started)}\n${detail}`)) {
        attempt += 1;
        this.note(item, "会话启动中断，正在重新连接");
        if (await this.waitForNetwork(item, attempt)) continue;
      }
      item.info.running = false;
      item.info.busy = false;
      item.info.exitCode = code;
      item.info.limit = null;
      item.info.limitWait = false;
      this.clearIdle(item);
      this.note(item, request.kind === "login" ? `登录${code === 0 ? "完成" : `未完成（退出码 ${code}）`}` : `会话已结束（退出码 ${code}）`);
      this.changed();
      return;
    }
  }

  /** 等到网络重新放行；超时后仍交回调用方再试一次。 */
  private async waitForNetwork(item: Terminal, attempt: number): Promise<boolean> {
    const waitMs = Math.min(20_000, 1_000 * 2 ** Math.min(attempt, 4));
    const deadline = Date.now() + Math.max(waitMs, 12_000);
    while (!item.closed && Date.now() < deadline) {
      try {
        const status = await this.api<{ phase?: string; gate?: { mode?: string } }>("GET", "/status");
        if (status.phase === "ready" && status.gate?.mode === "open") {
          await new Promise((resolve) => setTimeout(resolve, 500));
          return !item.closed;
        }
      } catch {
        // 守护进程暂时不可达时继续等。
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    return !item.closed;
  }

  private async login(item: Terminal, request: TerminalRequest): Promise<number> {
    const { account, remoteCommand } = await this.api<{ account: { id: string }; remoteCommand: string }>("POST", "/login-command", {
      agent: request.agent,
      name: request.account,
      cli: request.cli,
    });
    item.info.accountId = account.id;
    this.changed();
    const running = this.exec(item, remoteCommand);
    void this.assistLogin(item);
    const code = await running;
    item.info.waitingForCode = false;
    await this.api("POST", "/accounts/usage", { id: account.id }).catch((err: Error) => this.note(item, err.message));
    return code;
  }

  /** 登录页不展示终端：自动打开登录链接，必要时把授权码填回 CLI。 */
  private async assistLogin(item: Terminal): Promise<void> {
    let submitted = "";
    let opened = "";
    let stale = 0;
    while (!item.closed && item.info.running) {
      const url = extractLoginUrl(item.output);
      let pageUrl = "";
      let pageKnown = false;
      try {
        pageUrl = (await readBrowserPage()).url;
        pageKnown = true;
      } catch {
        // 浏览器调试端口尚未就绪时下一轮再试。
      }
      if (pageKnown && !loginPageReady(pageUrl)) stale += 1;
      else stale = 0;
      if (url && item.info.accountId && (url !== opened || stale >= 3)) {
        try {
          await sshExec(openCommand(url, item.info.accountId, true), { timeoutMs: 25_000 });
          opened = url;
          stale = 0;
        } catch {
          // 浏览器还没就绪时下一轮再打开。
        }
      }
      const waiting = waitingForLoginCode(item.output);
      if (waiting !== item.info.waitingForCode) {
        item.info.waitingForCode = waiting;
        this.changed();
      }
      if (waiting) {
        try {
          const page = await readBrowserPage();
          const code = extractLoginCode(page.url, page.text);
          if (code && code !== submitted) {
            submitted = code;
            item.pty?.write(`${code}\r`);
          }
        } catch {
          // 浏览器调试端口尚未就绪时下一轮再试。
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }

  private session(item: Terminal, request: TerminalRequest): Promise<number> {
    if (request.resume || request.continue) {
      this.bindSession(item, request.resume ?? request.continue?.sessionId ?? item.info.sessionId);
      item.info.cwd = request.cwd ?? "";
    }
    return runSessionLoop(
      this.api,
      {
        agent: request.agent,
        cli: request.cli,
        cwd: request.cwd ?? "",
        args: [],
        resume: request.resume,
        from: request.from,
        action: request.action,
        target: request.target,
        mcpInstall: request.mcpInstall,
      },
      {
        owner: "desktop",
        exec: (run: Run) => {
          item.info.agent = run.agent;
          item.info.cli = run.cli;
          item.runId = run.runId;
          this.bindSession(item, run.sessionId);
          // 换到之前停止过的会话继续时，它重新算作进行中。
          if (!item.closed) this.closedSessions.delete(run.sessionId);
          item.info.account = run.accountName;
          item.info.accountId = run.accountId;
          item.rebinding = false;
          item.info.limit = null;
          item.info.limitWait = false;
          this.changed();
          return this.exec(item, run.remoteCommand);
        },
        choose: (proposal, signal) =>
          new Promise<LimitDecision>((resolve) => {
            const finish = (decision: LimitDecision) => {
              if (!item.decide) return;
              item.decide = undefined;
              item.info.limit = proposal;
              item.info.limitWait = decision.action !== "continue";
              this.changed();
              resolve(decision);
            };
            item.info.limit = proposal;
            item.info.limitWait = false;
            this.bindSession(item, proposal.sessionId);
            item.info.account = proposal.accountName;
            item.info.accountId = proposal.accountId;
            item.decide = finish;
            signal.addEventListener("abort", () => finish({ action: "timeout" }), { once: true });
            item.abortWait = () => finish({ action: "cancel" });
            this.changed();
          }),
        hold: (proposal) => {
          item.info.limit = proposal;
          item.info.limitWait = !!proposal;
          if (proposal) {
            this.bindSession(item, proposal.sessionId);
            item.info.account = proposal.accountName;
            item.info.accountId = proposal.accountId;
          }
          this.changed();
        },
        pause: (ms, signal) =>
          new Promise<boolean>((resolve) => {
            if (item.closed || item.rebinding) {
              resolve(false);
              return;
            }
            item.info.limitWait = true;
            this.changed();
            const timer = setTimeout(() => resolve(!item.closed && !item.rebinding), ms);
            const stop = () => {
              clearTimeout(timer);
              resolve(false);
            };
            item.abortWait = stop;
            signal?.addEventListener("abort", stop, { once: true });
          }),
        note: (text) => this.note(item, text),
        title: () => item.info.title,
        aborted: () => item.rebinding || !!item.halting,
      },
      request.waitLimit ? request.resume : undefined,
      request.continue,
    );
  }
}

const launch = (accountId: string) => `CAGE_ACCOUNT=${quote(accountId || "default")} /usr/local/bin/cage-open`;

/** 方括号写法避免 pgrep 匹配到执行它的 shell；检查用的无头浏览器不带这个目录。 */
export function ensureCommand(accountId = ""): string {
  const account = quote(accountId || "default");
  return [
    `pgrep -f 'user-data-dir=[/]home/cage/.cage/browsers' >/dev/null || ${launch(accountId)}`,
    `CAGE_ACCOUNT=${account} setsid -f /usr/local/bin/cage-keep-tab >/dev/null 2>&1`,
  ].join("; ");
}

/** 终端里点链接时在虚拟机浏览器打开，绝不交给本机浏览器。登录时 fresh 会丢掉上次留下的标签。 */
export function openCommand(url: string, accountId = "", fresh = false): string {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("只能打开 http/https 链接");
  return `${fresh ? "CAGE_FRESH=1 " : ""}${launch(accountId)} ${quote(parsed.href)}`;
}
