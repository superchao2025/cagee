// 测试用的假 ACP agent：--kind=claude|codex|grok|cursor 分别模仿各家的 Plan 模式和提问。
import { readFileSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk";

const arg = (name) => process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3);
const kind = arg("kind");
const file = arg("file");
const MODES = { claude: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"], codex: ["default", "plan"], grok: ["default", "plan", "ask"], cursor: ["agent", "plan", "ask"] }[kind];
let mode = process.argv.includes("--no-mode") ? "plan" : MODES[0];
let turn = 0;
let capabilities;

const select = (id, category, currentValue, values) => ({ id, name: id, category, type: "select", currentValue, options: values.map((value) => ({ value, name: value })) });
const state = () => {
  const modes = { currentModeId: mode, availableModes: MODES.map((id) => ({ id, name: id })) };
  if (kind === "claude") return { modes, configOptions: [select("mode", "mode", mode, MODES)] };
  if (kind === "codex") return { configOptions: [select("mode", "mode", "auto", ["read-only", "auto"]), select("collaboration_mode", "collaboration_mode", mode, MODES)] };
  if (kind === "cursor") return { modes, configOptions: [select("mode", "mode", mode, MODES)] };
  return { modes };
};
const planFile = (body) => `---\nname: 登录改造\noverview: "分两步: 稳妥"\ntodos:\n  - id: a\n    content: 改接口\n    status: pending\nisProject: false\n---\n\n# 登录改造\n\n${body}`;

agent({ name: "fake" })
  .onRequest(methods.agent.initialize, ({ params }) => {
    capabilities = params.clientCapabilities;
    return { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] };
  })
  .onRequest(methods.agent.session.new, () => ({ sessionId: "s1", ...state() }))
  .onRequest(methods.agent.session.load, () => state())
  .onRequest(methods.agent.session.setMode, ({ params }) => {
    if (process.argv.includes("--no-mode")) throw new Error("nope");
    mode = params.modeId;
    return {};
  })
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    if (process.argv.includes("--no-mode")) throw new Error("nope");
    mode = params.value;
    return { configOptions: state().configOptions };
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const { sessionId } = params;
    const text = params.prompt.map((block) => block.text).join("\n");
    const id = `t${process.pid}-${++turn}`;
    const send = (update) => client.notify(methods.client.session.update, { sessionId, update });
    const say = (reply) => send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
    const switchTo = async (next) => {
      mode = next;
      if (kind === "codex") await send({ sessionUpdate: "config_option_update", configOptions: state().configOptions });
      else await send({ sessionUpdate: "current_mode_update", currentModeId: next });
    };
    const review = async (toolCall, options) => {
      const { outcome } = await client.request(methods.client.session.requestPermission, { sessionId, toolCall, options });
      return outcome.outcome === "selected" ? outcome.optionId : outcome.outcome;
    };
    const run = params._meta?.executePlan;
    if (run) {
      await switchTo("default");
      await say(`原生执行 ${run.planFileUri} ${run.planFileContent}`);
      return { stopReason: "end_turn" };
    }
    if (text === "enter") {
      await switchTo("plan");
      await say("先规划");
    } else if (text === "plan") {
      if (kind === "claude") {
        const toolCall = { toolCallId: id, title: "Approve Plan", kind: "switch_mode", status: "pending", rawInput: { plan: "# 方案\n\n第一步" }, _meta: { claudeCode: { toolName: "ExitPlanMode" } } };
        await send({ sessionUpdate: "tool_call", ...toolCall });
        const picked = await review(toolCall, [
          { optionId: "exit-plan-bypass", name: "bypass", kind: "allow_always" },
          { optionId: "exit-plan-accept-edits", name: "edits", kind: "allow_always" },
          { optionId: "exit-plan-default", name: "manual", kind: "allow_once" },
          { optionId: "reject", name: "No", kind: "reject_once" },
        ]);
        if (picked === "reject") {
          await send({ sessionUpdate: "tool_call_update", toolCallId: id, status: "failed", content: [{ type: "content", content: { type: "text", text: "User rejected" } }] });
          return { stopReason: "cancelled" };
        }
        await send({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
        await switchTo(picked === "exit-plan-accept-edits" ? "acceptEdits" : "default");
        await say(`执行 ${picked}`);
      } else if (kind === "codex") {
        if (!capabilities.plan) throw new Error("no plan capability");
        await send({ sessionUpdate: "plan_update", plan: { type: "markdown", planId: id, content: "# 方案" } });
        await send({ sessionUpdate: "plan_update", plan: { type: "markdown", planId: id, content: "# 方案\n\n第一步" } });
        const toolCall = { toolCallId: `plan-review:${id}`, title: "Implement this plan?", kind: "switch_mode", status: "pending", rawInput: { plan: "# 方案\n\n第一步" } };
        const picked = await review(toolCall, [
          { optionId: "implement_plan", name: "Yes", kind: "allow_once" },
          { optionId: "revise_plan", name: "No", kind: "reject_once" },
        ]);
        await send({ sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: "completed" });
        if (picked === "implement_plan") {
          await switchTo("default");
          await say("执行");
        }
      } else if (kind === "cursor") {
        const reply = await client.request("cursor/create_plan", { toolCallId: id, name: "方案", plan: "第一步", todos: [{ id: "1", content: "做", status: "pending" }] });
        await send({ sessionUpdate: "plan", entries: [{ content: "做", priority: "medium", status: "pending" }] });
        await say(reply.outcome.outcome);
      } else {
        const content = planFile("第一步");
        await send({ sessionUpdate: "tool_call", toolCallId: id, title: "CreatePlan" });
        const refused = await client.request("_x.ai/exit_plan_mode", { sessionId, toolCallId: id, planContent: content }).then(() => false, (err) => err.code === -32601);
        const again = await client.request("cursor/create_plan", { toolCallId: id, name: "登录改造", plan: "第一步", todos: [] }).then(() => false, (err) => err.code === -32601);
        if (!refused || !again) throw new Error("should refuse");
        writeFileSync(file, content);
        const uri = pathToFileURL(file).href;
        await send({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", rawOutput: { planUri: uri } });
        await client.notify("_x.ai/session_notification", { sessionId, update: { sessionUpdate: "plan_kept", plan_uri: uri, content } });
      }
    } else if (text === "revise") {
      const toolCall = { toolCallId: id, title: "Edit", kind: "edit", rawInput: { file_path: file } };
      await send({ sessionUpdate: "tool_call", ...toolCall, locations: [{ path: file }] });
      const picked = await review(toolCall, [
        { optionId: "always", name: "always", kind: "allow_always" },
        { optionId: "once", name: "once", kind: "allow_once" },
      ]);
      writeFileSync(file, readFileSync(file, "utf8").replace("第一步", "第二步"));
      await send({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
      await say(`改好 ${picked}`);
    } else if (text === "ask") {
      await send({ sessionUpdate: "tool_call", toolCallId: id, title: "Ask", kind: "other", status: "pending" });
      let reply;
      if (kind === "grok") {
        reply = await client.request("_x.ai/ask_user_question", {
          sessionId,
          toolCallId: id,
          questions: [
            { question: "用哪个？", options: [{ label: "甲", description: "" }, { label: "乙", description: "" }], multiSelect: false },
            { question: "要哪些？", options: [{ label: "A" }, { label: "B" }], multiSelect: true },
          ],
        });
      } else if (kind === "cursor") {
        reply = await client.request("cursor/ask_question", { toolCallId: id, title: "选择", questions: [{ id: "q", prompt: "用哪个？", options: [{ id: "a", label: "甲" }] }] });
      } else {
        if (!capabilities.elicitation?.form) throw new Error("no form capability");
        const properties =
          kind === "codex"
            ? { token: { type: "string", title: "口令", _meta: { codex: { isOther: false, isSecret: true } } } }
            : { question_0: { type: "string", title: "库", oneOf: [{ const: "甲", title: "甲" }, { const: "乙", title: "乙" }] }, question_0_custom: { type: "string", title: "Other" } };
        reply = await client.request("elicitation/create", { sessionId, toolCallId: id, mode: "form", message: kind === "codex" ? "Codex needs your input to continue." : "用哪个？", requestedSchema: { type: "object", properties } });
      }
      await send({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
      await say(kind === "codex" ? reply.action : JSON.stringify(reply));
    } else await say(`${mode}:${text}`);
    return { stopReason: "end_turn" };
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
