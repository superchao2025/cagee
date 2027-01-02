import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { describe, expect, it, vi } from "vitest";
import {
  agentDetail,
  chatBlocks,
  chatViews,
  duration,
  excerpt,
  runningTasks,
  shownState,
  stepLabel,
  subagentDetail,
  subagentName,
  subagentReport,
  subagentTimeline,
  subagentUsage,
  teamSummary,
  workflowDetail,
  workflowPhases,
  type ChatTool,
  type SubagentBlock,
} from "../src/core/chatGroups";
import { deleteChatItems, handoffText, loadChatText, mergeUpdate, saveChatTexts, type ChatItem } from "../src/core/chats";
import { mergeSessionMessage, mergeSubagent } from "../src/core/chatSubagents";
import { applySavedRun, journalScript, pendingRuns, resumedBy, savedRunsScript, TaskTracker, unfilledRuns, type JournalQuery } from "../src/core/chatTaskEvents";
import { JournalFollower, stash, stashJournal, stashRun, TextStash } from "../src/core/chatTexts";
import { cleanReport, fillTexts, mergeProgress, mergeSavedRun, parseCutJson, resultText, scriptMeta, workflowOf } from "../src/core/chatTasks";
import { tempDir } from "./helpers";

const origin = { agent: "claude" } as const;
const text = (value: string) => [{ type: "content", content: { type: "text", text: value } }];

function chat() {
  const items: ChatItem[] = [{ ...origin, at: 0, type: "user", text: "开始" }];
  const tracker = new TaskTracker();
  const send = (update: object, now = 1_000) => mergeUpdate(items, update as SessionUpdate, origin, now);
  const call = (id: string, tool: string, rawInput: object, parent?: string, title = tool) =>
    send({ sessionUpdate: "tool_call", toolCallId: id, title, kind: "other", status: "in_progress", rawInput, _meta: { claudeCode: { toolName: tool, parentToolUseId: parent } } });
  const done = (id: string, tool: string, output: string, toolResponse?: object) => {
    if (toolResponse) send({ sessionUpdate: "tool_call_update", toolCallId: id, _meta: { claudeCode: { toolName: tool, toolResponse } } });
    return send({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", rawOutput: output, content: text(output), _meta: { claudeCode: { toolName: tool } } });
  };
  const say = (parent: string, value: string) => send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value }, _meta: { claudeCode: { parentToolUseId: parent } } });
  const task = (subtype: string, fields: object, now = 1_000) => tracker.apply(items, { type: "system", subtype, task_id: "a1", run_id: "01", ...fields }, origin, now);
  const tool = (id: string) => items.find((item) => item.type === "tool" && item.toolCallId === id) as ChatTool;
  const blocks = () => chatBlocks(items.map((item, seq) => ({ seq, item })));
  const block = (id: string) => blocks().find((item) => item.type === "subagent" && item.item.toolCallId === id) as SubagentBlock;
  const launch = (id = "t1", agent = "a1") => {
    call(id, "Agent", { description: "排查登录", prompt: "查一下登录", subagent_type: "Explore" }, undefined, "排查登录");
    task("task_started", { task_id: agent, tool_use_id: id, task_type: "local_agent", subagent_type: "Explore", description: "排查登录", is_backgrounded: true });
    done(id, "Agent", `Async agent launched successfully.\nagentId: ${agent} (internal ID)`, { status: "async_launched", agentId: agent, resolvedModel: "claude-x" });
  };
  return { items, tracker, send, call, done, say, task, tool, blocks, block, launch };
}

describe("后台子代理", () => {
  it("调用返回后仍在运行，结局和用量来自任务事件", () => {
    const c = chat();
    c.launch();
    expect(c.tool("t1")).toMatchObject({ status: "completed", input: "查一下登录", task: { id: "a1", state: "running" }, subagent: { model: "claude-x" } });
    expect(c.tool("t1").subagent?.report).toBeUndefined();
    expect(shownState(c.tool("t1"), [], { turnLive: false, tasks: c.tracker.active(c.items) })).toBe("running");
    // 进程没了，记录里还停在运行中的算中断。
    expect(shownState(c.tool("t1"), [], { turnLive: false })).toBe("stopped");
    expect(runningTasks(c.blocks(), () => ({ turnLive: false, tasks: ["t1"] }))).toEqual([{ seq: 1, workflow: false, name: "排查登录", detail: "正在处理" }]);

    c.say("t1", "先看看配置");
    c.call("s1", "Read", { file_path: "/a" }, "t1");
    c.task("task_progress", { description: "Reading /a", usage: { total_tokens: 12_000, tool_uses: 1, duration_ms: 5_000 } });
    c.say("t1", "找到原因了");
    c.task("task_updated", { patch: { status: "completed" } }, 66_000);
    c.task("task_notification", { status: "completed", summary: "找到原因了", summary_is_report: true, usage: { total_tokens: 15_000, tool_uses: 1, duration_ms: 65_000 } }, 66_000);

    const { item, entries } = c.block("t1");
    expect(item.task).toMatchObject({ state: "completed", endedAt: 66_000 });
    expect(c.tracker.active(c.items)).toEqual([]);
    expect(runningTasks(c.blocks(), () => ({ turnLive: false, tasks: [] }))).toEqual([]);
    expect(runningTasks(c.blocks(), () => ({ turnLive: false, tasks: [] }), [1])).toEqual([{ seq: 1, workflow: false, name: "排查登录", detail: "已完成", ended: "completed" }]);
    expect(subagentReport(item, entries)).toBe("找到原因了");
    expect(subagentUsage(item, entries)).toBe("1 次调用 · 15k tokens · 1 分 5 秒");
    expect(subagentTimeline(c.block("t1"), false).map((part) => part.type)).toEqual(["note", "steps"]);
    expect(handoffText(c.items)).toContain("## Claude Code 的子代理：排查登录（completed）\n找到原因了");
  });

  it("SubagentHandback 交回的内容是结论，不算一步", () => {
    const c = chat();
    c.launch();
    c.call("h1", "SubagentHandback", { message: "正式结论" }, "t1");
    c.done("h1", "SubagentHandback", "ok");
    expect(subagentReport(c.tool("t1"), c.block("t1").entries)).toBe("正式结论");
    expect(subagentTimeline(c.block("t1"), false)).toEqual([]);
    c.task("task_notification", { status: "completed", summary: "This agent's report was delivered to you", handback: "send", handback_report: { text: "正式结论", warning: "未审查" } });
    expect(c.tool("t1").subagent).toMatchObject({ report: "正式结论", warning: "未审查" });
  });

  it("套话不当结论，失败记下原因", () => {
    const c = chat();
    c.launch();
    c.task("task_notification", { status: "completed", summary: 'Agent "排查登录" finished' });
    expect(c.tool("t1").subagent?.report).toBeUndefined();
    c.launch("t2", "a2");
    c.task("task_notification", { task_id: "a2", status: "failed", summary: "x", failure: { message: "连接断开" } });
    expect(c.tool("t2").task).toMatchObject({ state: "failed", error: "连接断开" });
  });

  it("等自己派出的代理时不算结束", () => {
    const c = chat();
    c.launch();
    c.call("n1", "Agent", { description: "内层", prompt: "p" }, "t1");
    c.task("task_started", { task_id: "a9", tool_use_id: "n1", task_type: "local_agent", parent_task_id: "a1" });
    c.task("task_updated", { patch: { status: "completed" } });
    c.task("task_notification", { status: "completed", summary: "等一下", waiting_on_agents: true });
    expect(c.tool("t1").task?.state).toBe("waiting");
    expect(subagentDetail(c.tool("t1"), [], true)).toBe("等待它派出的子代理");
    c.task("task_started", { run_id: "02", tool_use_id: "t1", task_type: "local_agent" });
    expect(c.tool("t1").task).toMatchObject({ state: "running", run: "02" });
    expect(c.task("task_notification", { status: "completed", summary: "迟到" })).toEqual([]);
    expect(subagentTimeline(c.block("t1"), true).map((part) => part.type)).toEqual(["subagent", "note"]);
  });

  it("SendMessage 让它接着做时另起一张卡片，步骤归到新的这次", () => {
    const c = chat();
    c.launch();
    c.call("s1", "Read", {}, "t1");
    c.task("task_notification", { status: "completed", summary: "第一次的结论" });
    c.call("m1", "SendMessage", { to: "a1", summary: "再查一遍", message: "再查一遍日志" });
    expect(stepLabel(c.tool("m1"))).toEqual({ verb: "发消息", object: "再查一遍" });
    c.task("task_started", { run_id: "02", tool_use_id: "m1", task_type: "local_agent", description: "排查登录", prompt: "再查一遍日志" });
    c.done("m1", "SendMessage", '{"success":true,"resumedAgentId":"a1"}');
    c.call("s2", "Read", {}, "t1");
    c.send({ sessionUpdate: "tool_call_update", toolCallId: "s1", status: "completed", _meta: { claudeCode: { parentToolUseId: "t1" } } });
    c.say("t1", "第二次的结论");

    expect(subagentName(c.tool("m1"))).toBe("排查登录");
    expect(c.tool("m1")).toMatchObject({ description: "再查一遍", input: "再查一遍日志", subagent: { resumed: true, lane: "t1", kind: "Explore", report: "第二次的结论" } });
    expect(c.tool("t1").subagent?.report).toBe("第一次的结论");
    expect([c.tool("s1").parent, c.tool("s2").parent]).toEqual(["t1", "m1"]);
  });

  it("从终端导入的历史里接着做，靠重放内容认领步骤", () => {
    const c = chat();
    c.tracker.learn({ sessionUpdate: "tool_call", toolCallId: "old", title: "x", rawInput: { description: "旧任务", subagent_type: "Plan" }, _meta: { claudeCode: { toolName: "Agent" } } });
    c.tracker.learn({ sessionUpdate: "tool_call_update", toolCallId: "old", rawOutput: [{ type: "text", text: "Async agent launched successfully.\nagentId: a7 (x)" }], _meta: { claudeCode: { toolName: "Agent" } } });
    c.call("m1", "SendMessage", { to: "a7", summary: "继续", message: "接着做" });
    const index = c.done("m1", "SendMessage", '{"success":true,"resumedAgentId":"a7"}');
    expect(resumedBy(c.items[index])).toBe("a7");
    c.task("task_started", { task_id: "a7", tool_use_id: "m1", task_type: "local_agent" });
    c.call("s1", "Read", {}, "old");
    expect(c.tool("m1")).toMatchObject({ title: "旧任务", input: "接着做", subagent: { kind: "Plan", lane: "old" } });
    expect(c.tool("s1").parent).toBe("m1");
  });

  it("后台命令和隐藏任务不跟踪", () => {
    const c = chat();
    expect(c.task("task_started", { task_type: "local_bash", tool_use_id: "b" })).toEqual([]);
    expect(c.task("task_started", { task_type: "local_agent", ambient: true })).toEqual([]);
    expect(c.task("task_notification", { status: "stopped", reason: "worker_restart" })).toEqual([]);
  });

  it("连着派出的子代理并成一组", () => {
    const c = chat();
    c.launch();
    c.launch("t2", "a2");
    const views = chatViews(c.blocks());
    expect(views.map((view) => view.type)).toEqual(["item", "team"]);
    expect(teamSummary(["completed", "running", "failed"])).toBe("1/3 完成 · 1 个运行中 · 1 个失败");
  });

  it("Codex 交给子代理的任务记下来", () => {
    const items: ChatItem[] = [];
    const codex = { agent: "codex" } as const;
    mergeSubagent(items, { sessionId: "c", status: "in_progress" }, codex, 1);
    expect(mergeSessionMessage(items, { recipientSessionId: "root", content: [{ type: "text", text: "回复" }] }, codex)).toBe(-1);
    expect(mergeSessionMessage(items, { recipientSessionId: "c", content: [{ type: "text", text: "去查" }] }, codex)).toBe(0);
    expect(items[0]).toMatchObject({ input: "去查" });
  });

  it("文案整理", () => {
    expect(cleanReport("[Subagent hand-back] The text below ... The report follows:\n  结论\n    缩进\nagentId: abc (use SendMessage)\n<usage>x</usage>")).toBe("结论\n  缩进");
    expect(excerpt("## 标题\n\n- **修好了** `a.ts`")).toBe("修好了 a.ts");
    expect(excerpt('{"findings":[{"title":"越权"},{"title":"b"}]}')).toBe("findings 2 项：越权");
    expect(duration(3_900_000)).toBe("1 小时 5 分");
  });
});

const SCRIPT = `export const meta = {
  name: 'fix-all',
  description: "审查后修正 {全部}",
  phases: [
    { title: '审查', detail: '逐个模块' },
    { title: '修正' },
  ],
}
const x = { name: 'other' }`;

describe("动态工作流", () => {
  const rows = [
    { type: "workflow_phase", index: 1, title: "审查" },
    { type: "workflow_phase", index: 2, title: "修正" },
    { type: "workflow_agent", index: 1, label: "r1", phaseIndex: 1, state: "done", resultPreview: "没问题", tokens: 100 },
    { type: "workflow_agent", index: 2, label: "r2", phaseIndex: 1, state: "progress", lastToolName: "Bash", lastToolSummary: "npm test" },
    { type: "workflow_agent", index: 3, label: "r3", phaseIndex: 1, state: "start", queuedAt: 5 },
    { type: "something_new" },
  ];

  function started() {
    const c = chat();
    c.call("w", "Workflow", {});
    c.send({ sessionUpdate: "tool_call_update", toolCallId: "w", rawInput: { script: SCRIPT }, _meta: { claudeCode: { toolName: "Workflow" } } });
    c.task("task_started", { task_id: "w1", tool_use_id: "w", task_type: "local_workflow", workflow_name: "fix-all", description: "审查后修正 {全部}" });
    c.done("w", "Workflow", "Workflow launched in background. Task ID: w1", { status: "async_launched", taskId: "w1", runId: "wf_1", transcriptDir: "/x/projects/p/s/subagents/workflows/wf_1" });
    c.task("task_progress", { task_id: "w1", description: "审查: r2", workflow_progress: rows, usage: { total_tokens: 500, tool_uses: 3, duration_ms: 2_000 } });
    c.task("task_progress", { task_id: "w1", description: "审查: r2", workflow_agent_tool_calls: [{ index: 2, toolCalls: 3 }] });
    return c;
  }

  it("读出脚本里的名称和阶段", () => {
    expect(scriptMeta(SCRIPT)).toEqual({ name: "fix-all", description: "审查后修正 {全部}", phases: [{ index: 1, title: "审查", detail: "逐个模块" }, { index: 2, title: "修正" }] });
    expect(scriptMeta("nothing")).toEqual({ phases: [] });
  });

  it("按阶段显示进度", () => {
    const c = started();
    expect(c.blocks().map((block) => block.type)).toEqual(["item", "workflow"]);
    const item = c.tool("w");
    const workflow = item.workflow!;
    expect(workflow).toMatchObject({ name: "fix-all", runId: "wf_1", script: SCRIPT });
    expect(workflow.agents.map((agent) => [agent.state, agentDetail(agent)])).toEqual([["done", "没问题"], ["running", "Bash npm test"], ["queued", "排队中"]]);
    expect(workflow.agents[1]!.toolCalls).toBe(3);
    expect(workflowPhases(workflow, true).map((phase) => [phase.title, phase.detail, phase.state, phase.done])).toEqual([["审查", "逐个模块", "running", 1], ["修正", undefined, "pending", 0]]);
    expect(workflowDetail(item, workflow, "running")).toBe("阶段：审查 · 1/3 个代理完成");
    expect(pendingRuns(c.items, c.tracker)).toEqual([]);
  });

  it("结束后没跑完的算中断，再补上保存的结果", () => {
    const c = started();
    c.task("task_notification", { task_id: "w1", status: "stopped", summary: "stopped" });
    expect(c.tool("w").workflow!.agents.map((agent) => agent.state)).toEqual(["done", "stopped", "stopped"]);
    expect(pendingRuns(c.items, c.tracker, 1)).toMatchObject([{ key: 1, taskId: "w1", runId: "wf_1" }]);
    applySavedRun(c.items, 1, { status: "completed", result: { fixed: 2 }, logs: ["好了"], workflowProgress: rows.slice(0, 3), totalTokens: 900 });
    expect(c.tool("w")).toMatchObject({ task: { state: "completed", tokens: 900 }, workflow: { result: '{"fixed":2}', logs: ["好了"], saved: true } });
    expect(c.tool("w").workflow!.phases[0]).toEqual({ index: 1, title: "审查", detail: "逐个模块" });
    expect(pendingRuns(c.items, c.tracker)).toEqual([]);
    expect(handoffText(c.items)).toContain('## Claude Code 的工作流：fix-all（completed）\n审查后修正 {全部}\n代理完成 1/1\n{"fixed":2}');
  });

  it("重试清掉上次的错误，跳过不算失败", () => {
    let workflow = mergeProgress({ phases: [], agents: [] }, [{ type: "workflow_agent", index: 1, label: "a", state: "error", error: "坏了", attempt: 1 }]);
    workflow = mergeProgress(workflow, [{ type: "workflow_agent", index: 1, label: "a", state: "start", startedAt: 3, attempt: 2 }]);
    expect(workflow.agents[0]).toMatchObject({ state: "running", attempt: 2 });
    expect(workflow.agents[0]!.error).toBeUndefined();
    expect(mergeProgress(workflow, [{ type: "workflow_agent", index: 1, state: "error", skipped: true }]).agents[0]!.state).toBe("skipped");
  });

  it("启动失败显示原因", () => {
    const c = chat();
    c.call("w", "Workflow", { scriptPath: "/p/batches.workflow.js", resumeFromRunId: "wf_1" });
    c.send({ sessionUpdate: "tool_call_update", toolCallId: "w", status: "failed", content: text("```\n<tool_use_error>读不到脚本</tool_use_error>\n```"), _meta: { claudeCode: { toolName: "Workflow" } } });
    expect(c.tool("w")).toMatchObject({ task: { state: "failed", error: "读不到脚本" }, workflow: { name: "batches", resumedFrom: "wf_1" } });
  });

  it("旧记录从截断的输入里还原", () => {
    const item: ChatTool = { ...origin, at: 1, type: "tool", toolCallId: "o", title: "Workflow", kind: "other", status: "completed", content: [], locations: [], input: JSON.stringify({ script: SCRIPT }, null, 2).slice(0, -20) + "\\\n…（内容过长，已截断）" };
    expect(workflowOf(item)).toMatchObject({ name: "fix-all", phases: [{ title: "审查" }, { title: "修正" }] });
    expect(shownState(item, [], { turnLive: false })).toBe("unknown");
  });

  it("过大的结果截短后仍是 JSON", () => {
    const out = resultText({ list: Array.from({ length: 500 }, () => "x".repeat(500)) }, 10_000)!;
    expect(out.length).toBeLessThanOrEqual(10_000);
    expect(JSON.parse(out)).toHaveProperty("list");
  });

  it("在虚拟机里读运行记录，中断的从 journal 还原", () => {
    const home = tempDir();
    const dir = path.join(home, ".cage/shared/claude/projects/p/sess");
    const write = (file: string, body: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), body);
    };
    const journal = [{ type: "launched" }, { type: "started", key: "k1", agentId: "a1", label: "一", phase: "修正" }, { type: "started", key: "k2", agentId: "a2", label: "二", phase: "修正" }, { type: "result", key: "k1", agentId: "a1", result: { ok: true } }]
      .map((row) => JSON.stringify(row))
      .join("\n");
    write("workflows/wf_1.json", JSON.stringify({ runId: "wf_1", taskId: "w1", status: "completed", result: "完成", workflowProgress: [{ type: "workflow_agent", index: 1, agentId: "a1", state: "done", resultPreview: "{" }] }));
    write("subagents/workflows/wf_1/journal.jsonl", journal);
    write("subagents/workflows/wf_2/journal.jsonl", journal);
    write("workflows/scripts/fix-all-wf_2.js", SCRIPT);
    const run = (queries: Parameters<typeof savedRunsScript>[1]) =>
      JSON.parse(execFileSync(process.execPath, ["-"], { input: savedRunsScript("sess", queries), env: { ...process.env, HOME: home }, encoding: "utf8" }));
    const out = run([{ key: 1, runId: "wf_1", taskId: "w1", at: 0 }, { key: 2, name: "fix-all", at: 0 }, { key: 3, runId: "wf_1", taskId: "other", at: 0 }, { key: 4, runId: "wf_2", at: 0, complete: true }]);
    expect(Object.keys(out)).toEqual(["1", "2"]);
    expect(out[1].workflowProgress[0].result).toEqual({ ok: true });

    const items: ChatItem[] = [];
    mergeUpdate(items, { sessionUpdate: "tool_call", toolCallId: "w", title: "Workflow", status: "completed", _meta: { claudeCode: { toolName: "Workflow" } } }, origin, 1);
    applySavedRun(items, 0, out[2]);
    const item = items[0] as ChatTool;
    expect(item.task?.state).toBe("stopped");
    expect(workflowPhases(item.workflow!, false).map((phase) => [phase.title, phase.agents.map((agent) => agent.state)])).toEqual([["审查", []], ["修正", ["done", "stopped"]]]);
  });
});

describe("工作流全文", () => {
  const long = { batch: "T1", fixed: ["修好了登录页在弱网下重复提交的问题，补了防抖和回归测试，覆盖三种网络状况", "另一处"], extra: "补充".repeat(400) };
  const preview = `${JSON.stringify(long).slice(0, 400)}…`;
  const row = (fields: object) => ({ type: "workflow_agent", index: 1, agentId: "a1", label: "修:T1", state: "done", resultPreview: preview, promptPreview: "任务…", ...fields });

  function setup() {
    const home = tempDir();
    const dir = path.join(home, ".cage/shared/claude/projects/p/sess");
    const base = path.join(dir, "subagents/workflows/wf_1");
    fs.mkdirSync(base, { recursive: true });
    fs.mkdirSync(path.join(dir, "workflows"));
    const lines = (...rows: object[]) => rows.map((item) => `${JSON.stringify(item)}\n`).join("");
    const run = (script: string) => JSON.parse(execFileSync(process.execPath, ["-"], { input: script, env: { ...process.env, HOME: home }, encoding: "utf8" }));
    return { dir, base, lines, run };
  }

  it("截断的 JSON 读出还在的部分", () => {
    expect(parseCutJson('{"batch":"T1","fixed":["第一处","第二…')).toEqual({ batch: "T1", fixed: ["第一处", "第二…"] });
    expect(parseCutJson('{"a":"x\\u4e2d\\u4e…')).toEqual({ a: "x中…" });
    expect(parseCutJson('{"a":1,"b…')).toEqual({ a: 1 });
    expect(parseCutJson("[链接](http://x)")).toBeUndefined();
    expect(excerpt(preview)).toMatch(/^fixed：修好了登录页/);
    expect(excerpt(JSON.stringify(long))).toMatch(/^fixed 2 项：修好了登录页/);
  });

  it("长内容另存，条目里只留摘要，后续预览不会盖掉", async () => {
    const saved: Record<string, string> = {};
    const { value } = await stash((batch) => stashJournal({ offset: 9, results: { a1: long, a2: "短" }, prompts: { a1: "任务".repeat(500) } }, batch), async (texts) => Object.assign(saved, texts), () => undefined);
    let workflow = fillTexts(mergeProgress({ phases: [], agents: [] }, [row({}), row({ index: 2, agentId: "a2" })]), value.agents);
    const [first, second] = workflow.agents;
    expect(JSON.parse(saved[first!.resultRef!]!)).toEqual(long);
    expect(saved[first!.promptRef!]).toHaveLength(1_000);
    expect(first!.result!.length).toBeLessThan(500);
    expect(agentDetail(first!)).toMatch(/^fixed 2 项/);
    expect(second).toMatchObject({ result: "短" });
    expect(fillTexts(workflow, value.agents)).toBe(workflow);

    workflow = mergeProgress(workflow, [row({}), row({ index: 2, agentId: "a2", resultPreview: "短" })]);
    expect(workflow.agents[0]).toMatchObject({ resultRef: first!.resultRef, promptRef: first!.promptRef });
    const merged = mergeSavedRun(workflow, undefined, { status: "completed", workflowProgress: [row({})] }).workflow;
    expect(merged.agents[0]).toMatchObject({ resultRef: first!.resultRef, promptRef: first!.promptRef });

    const failed = await stash((batch) => stashRun({ full: true, result: long, workflowProgress: [row({ result: long })] }, batch), () => Promise.reject(new Error("未知接口")), () => undefined);
    expect(failed.stored).toBe(false);
    expect(failed.value.full).toBe(false);
    expect((failed.value.workflowProgress as object[])[0]).not.toHaveProperty("resultRef");
  });

  it("增量读 journal，没写完的一行留到下次", () => {
    const { dir, base, lines, run } = setup();
    const file = path.join(base, "journal.jsonl");
    const tail = lines({ type: "result", key: "k2", agentId: "a2", result: "二" });
    fs.writeFileSync(file, lines({ type: "result", key: "k1", agentId: "a1", result: long }) + tail.slice(0, 10));
    fs.writeFileSync(
      path.join(base, "agent-a1.jsonl"),
      lines(
        { type: "attachment" },
        { type: "user", message: { content: "[Workflow harness — user request] relayed:\n  继续" } },
        { type: "user", message: { content: "[Workflow harness — computed task] The computed task text follows:\n  第一行\n    缩进" } },
        { type: "assistant", message: { content: [] } },
      ),
    );
    const one = run(journalScript("sess", { runId: "wf_1", offset: 0, prompts: ["a1", "../x"] }));
    expect(one.results).toEqual({ a1: long });
    expect(one.prompts).toEqual({ a1: "第一行\n  缩进" });
    fs.appendFileSync(file, tail.slice(10));
    expect(run(journalScript("sess", { runId: "wf_1", offset: one.offset, prompts: [] })).results).toEqual({ a2: "二" });

    const big = { list: Array.from({ length: 200 }, () => "字".repeat(500)) };
    fs.writeFileSync(path.join(dir, "workflows/wf_1.json"), JSON.stringify({ runId: "wf_1", taskId: "w1", status: "completed", result: big, workflowProgress: [row({})] }));
    expect(run(journalScript("sess", { runId: "wf_1", offset: 0, prompts: [], total: "other" })).total).toBeUndefined();
    const out = run(savedRunsScript("sess", [{ key: 0, runId: "wf_1", taskId: "w1", at: 0 }]))[0];
    expect(out.result).toEqual(big);
    const batch = new TextStash();
    const { workflow } = mergeSavedRun({ phases: [], agents: [] }, undefined, stashRun(out, batch));
    expect(workflow.full).toBe(true);
    expect(JSON.parse(batch.texts[workflow.resultRef!]!)).toEqual(big);
    expect(workflow.result!.length).toBeLessThanOrEqual(4_000);
    expect(workflow.agents[0]!.prompt).toBe("第一行\n  缩进");
  });

  it("挨得近的合成一次读，晚到的结果再试", async () => {
    let workflow = mergeProgress({ phases: [], agents: [], runId: "wf_1" }, [row({ promptPreview: undefined }), row({ index: 2, agentId: "a2", state: "progress" })]);
    const asked: JournalQuery[] = [];
    const replies = [{ offset: 10, results: { a2: "先到" }, prompts: { a1: "一", a2: "二" } }, { offset: 20, results: { a1: "后到" }, prompts: {} }];
    const follower = new JournalFollower({
      read: async (query) => (asked.push(query), replies.shift()),
      save: async () => undefined,
      current: () => workflow,
      update: (next) => (workflow = next),
      log: () => undefined,
      waitMs: 5,
      retryMs: 10,
    });
    follower.poke();
    follower.poke();
    await vi.waitFor(() => expect(workflow.agents[0]!.result).toBe("后到"));
    expect(asked).toMatchObject([{ offset: 0, prompts: ["a1", "a2"] }, { offset: 10, prompts: [] }]);
    workflow = mergeProgress(workflow, [row({ index: 2, agentId: "a2", resultPreview: "先…" })]);
    follower.poke();
    expect(workflow.agents[1]!.result).toBe("先到");
    expect(asked).toHaveLength(2);
  });

  it("早先的记录补全文，删对话时一起删", () => {
    const c = chat();
    c.call("w", "Workflow", {});
    c.task("task_started", { task_id: "w1", tool_use_id: "w", task_type: "local_workflow" });
    c.done("w", "Workflow", "Workflow launched in background. Task ID: w1", { status: "async_launched", taskId: "w1", runId: "wf_1" });
    c.task("task_notification", { task_id: "w1", status: "completed" });
    applySavedRun(c.items, 1, { status: "completed", result: "总", workflowProgress: [row({})] });
    expect(unfilledRuns(c.items, c.tracker)).toEqual([{ key: 1, query: { runId: "wf_1", offset: 0, prompts: ["a1"], total: "w1" } }]);

    const file = path.join(tempDir(), "db");
    saveChatTexts("c1", { x: "全文" }, file);
    expect(loadChatText("c1", "x", file)).toBe("全文");
    expect(loadChatText("c2", "x", file)).toBeUndefined();
    deleteChatItems("c1", file);
    expect(loadChatText("c1", "x", file)).toBeUndefined();
  });
});
