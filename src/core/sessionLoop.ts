// 一条会话链：启动、额度耗尽后由用户确认再换账号或换工具、取消则等原账号恢复。命令行和界面共用。
import { AGENT_LABEL } from "../guest/common";
import type { ContinueRequest, LimitChoice, LimitProposal, ResumeLimitResult, Run, SessionRequest } from "./daemon";
import type { LimitWait } from "./sessions";

export const EXIT_RATE_LIMIT = 75;

export type Api = <T>(method: "GET" | "POST" | "PUT", route: string, body?: unknown) => Promise<T>;

export type LimitDecision = { action: "continue"; choice: LimitChoice } | { action: "cancel" } | { action: "timeout" };

export interface LoopHooks {
  /** 在终端里执行虚拟机内命令，返回退出码。 */
  exec(run: Run): Promise<number>;
  /** 弹框或命令行征求选择。signal 中止时应当取消并返回。 */
  choose(proposal: LimitProposal, signal: AbortSignal): Promise<LimitDecision>;
  /** 等到可以再查额度。返回 false 表示放弃等待。 */
  pause(ms: number, signal?: AbortSignal): Promise<boolean>;
  /** 进入等待原账号恢复，或离开等待。 */
  hold?(proposal: LimitProposal | null): void;
  note(text: string): void;
  /** 终端标题（CLI 通过 OSC 设置的会话摘要）。 */
  title?(): string;
  owner?: LimitWait["owner"];
  /** 账号切换等外部原因要求立刻结束当前循环，不再按额度耗尽处理。 */
  aborted?(): boolean;
}

const vendor = { claude: "Anthropic", cursor: "Cursor", codex: "OpenAI" } as const;

export function confirmText(choice: LimitChoice, proposal: LimitProposal): string {
  const account = proposal.agents.flatMap((item) => item.accounts).find((item) => item.id === choice.accountId);
  const name = account?.name ?? choice.accountId;
  if (choice.target === "current" && choice.agent === proposal.agent) return `切换到账号 ${name} 继续当前会话？`;
  if (choice.agent !== proposal.agent) {
    return `改用 ${AGENT_LABEL[choice.agent]} 账号 ${name} 接手？当前会话记录会发送给 ${vendor[choice.agent]}。`;
  }
  return `改用账号 ${name} 在所选会话继续？`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => resolve(true), ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve(false);
      },
      { once: true },
    );
  });
}

async function waitForQuota(api: Api, proposal: LimitProposal, hooks: LoopHooks): Promise<Run | null> {
  if (!proposal.canResume) {
    hooks.note(proposal.reason || "无法续接原会话，请手动处理");
    return null;
  }
  hooks.hold?.(proposal);
  const when = proposal.resetAt ? `，预计 ${new Date(proposal.resetAt).toLocaleString()} 恢复` : "";
  hooks.note(`停留在原会话，等待原账号额度恢复${when}`);
  for (;;) {
    const waitMs = proposal.resetAt && proposal.resetAt > Date.now() ? Math.min(proposal.resetAt - Date.now(), 60_000) : 15_000;
    if (hooks.aborted?.() || !(await hooks.pause(Math.max(1_000, waitMs)))) {
      await api("POST", "/sessions/abandon-wait", { sessionId: proposal.sessionId }).catch(() => undefined);
      return null;
    }
    const result = await api<ResumeLimitResult>("POST", "/sessions/resume-limit", { sessionId: proposal.sessionId });
    if (result.ready) {
      hooks.hold?.(null);
      return result.run;
    }
    if (result.resetAt) proposal = { ...proposal, resetAt: result.resetAt };
    hooks.note(result.reason);
  }
}

async function afterLimit(api: Api, proposal: LimitProposal, hooks: LoopHooks): Promise<Run | null> {
  if (proposal.action === "wait" || !proposal.suggested) {
    if (proposal.reason) hooks.note(proposal.reason);
    return waitForQuota(api, proposal, hooks);
  }
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout =
    proposal.canResume && proposal.resetAt
      ? new Promise<LimitDecision>((resolve) => {
          timer = setTimeout(() => {
            abort.abort();
            resolve({ action: "timeout" });
          }, Math.max(0, proposal.resetAt! - Date.now()));
        })
      : undefined;
  const decision = timeout ? await Promise.race([hooks.choose(proposal, abort.signal), timeout]) : await hooks.choose(proposal, abort.signal);
  if (timer) clearTimeout(timer);
  abort.abort();
  if (decision.action === "continue") {
    const body: ContinueRequest = { sessionId: proposal.sessionId, ...decision.choice };
    const run = await api<Run>("POST", "/sessions/continue", body);
    hooks.hold?.(null);
    return run;
  }
  return waitForQuota(api, proposal, hooks);
}

export async function runSessionLoop(
  api: Api,
  request: SessionRequest,
  hooks: LoopHooks,
  waitSessionId?: string,
  continueRequest?: ContinueRequest,
): Promise<number> {
  const owner = hooks.owner ?? "desktop";
  let run: Run;
  if (waitSessionId) {
    const proposal = await api<LimitProposal>("POST", "/sessions/wait", { sessionId: waitSessionId, owner });
    hooks.note(`账号：${proposal.accountName}`);
    const next = await afterLimit(api, proposal, hooks);
    if (hooks.aborted?.() || !next) return EXIT_RATE_LIMIT;
    run = next;
  } else if (continueRequest) {
    run = await api<Run>("POST", "/sessions/continue", continueRequest);
  } else {
    run = await api<Run>("POST", "/sessions", { ...request, owner });
  }
  for (;;) {
    if (hooks.aborted?.()) return 0;
    hooks.note(run.handoffFrom ? `${AGENT_LABEL[run.agent]} 账号：${run.accountName}` : `账号：${run.accountName}`);
    let code = await hooks.exec(run);
    if (hooks.aborted?.()) {
      await api("POST", "/sessions/end", {
        agent: run.agent,
        runId: run.runId,
        sessionId: run.sessionId,
        title: hooks.title?.() ?? "",
        resumed: run.resumed,
        fresh: run.fresh,
      }).catch(() => undefined);
      return code;
    }
    if (code !== EXIT_RATE_LIMIT) {
      const limited = await api<boolean>("POST", "/sessions/limited", {
        runId: run.runId,
        sessionId: run.sessionId,
        accountId: run.accountId,
      }).catch(() => false);
      if (limited) code = EXIT_RATE_LIMIT;
    }
    if (code !== EXIT_RATE_LIMIT) {
      const ended = {
        agent: run.agent,
        runId: run.runId,
        sessionId: run.sessionId,
        title: hooks.title?.() ?? "",
        resumed: run.resumed,
        fresh: run.fresh,
      };
      await api("POST", "/sessions/end", ended).catch(() => undefined);
      return code;
    }
    const result = await api<{ sessionId: string; resetAt: number | null }>("POST", "/sessions/result", {
      runId: run.runId,
      sessionId: run.sessionId,
    });
    hooks.note("当前账号额度已用完");
    const proposal = await api<LimitProposal>("POST", "/sessions/limit", {
      agent: run.agent,
      cwd: run.cwd,
      args: run.args,
      chain: run.chain,
      accountId: run.accountId,
      sessionId: result.sessionId,
      recordId: run.sessionId,
      resetAt: result.resetAt,
      owner,
    });
    const next = await afterLimit(api, proposal, hooks);
    if (hooks.aborted?.() || !next) return code;
    const previous = run;
    const crossed = next.agent !== previous.agent || next.sessionId !== previous.sessionId;
    run = crossed ? next : { ...next, resumed: previous.resumed, fresh: previous.fresh };
    if (next.handoffFrom) hooks.note(`改由 ${AGENT_LABEL[run.agent]} 接手，会话记录会发送给 ${vendor[run.agent]}`);
    else if (next.accountId !== proposal.accountId) hooks.note("已切换账号，继续当前会话");
    else hooks.note("额度已恢复，继续当前会话");
  }
}

export { sleep };
