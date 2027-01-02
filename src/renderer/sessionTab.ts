// 设置页“会话”：会话方式和通用说明。
import { MessagesSquare } from "lucide";
import type { Status } from "../core/daemon";
import { askConfirm, h, keyed } from "./dom";
import { apply, button, card, chip, editor, frame, glyph, notice, page, row, section, slot, spinner, toggle } from "./settingsUi";
import { chatOnly, conversion, convertAllSessions, convertibleSessions, putConfig, start, state, toolName } from "./store";

let contextDraft: string | undefined;

async function switchChatOnly(on: boolean): Promise<boolean> {
  if (!on) return apply(() => putConfig({ sessionTypes: "both" }));
  const pending = convertibleSessions();
  if (pending.length) {
    const running = !!state.status?.vm.running;
    const ids = new Set(pending.map((item) => item.id));
    const busy = state.terminals.filter((item) => item.busy && ids.has(item.sessionId)).length;
    const lines = [
      `现有的 ${pending.length} 个终端会话会转成 Cagemate 对话，之前的记录保留。`,
      "Claude Code、Codex 和 Grok 会接着原来的会话继续；Cursor 会在下次发消息时把记录交给新会话。",
      ...(busy ? [`其中 ${busy} 个正在执行，转换会中断当前任务。`] : []),
      ...(running ? [] : ["虚拟机还没启动，启动后需要在这里再点一次“立即转换”。"]),
      "之后关闭这个开关，已转换的会话仍是对话。",
    ];
    if (!(await askConfirm("只用 Cagemate 对话", lines, "开启并转换"))) return false;
  }
  if (!(await apply(() => putConfig({ sessionTypes: "chat" })))) return false;
  if (pending.length && state.status?.vm.running) void convertAllSessions();
  return true;
}

function modeCard(status: Status): HTMLElement {
  const only = chatOnly();
  const pending = convertibleSessions();
  const failed = conversion.failed.filter((item) => pending.some((record) => record.id === item.id));
  const convert = status.vm.running
    ? button(failed.length ? "重试" : "立即转换", () => void convertAllSessions(), { small: true, primary: true })
    : button("启动环境", () => start("/up"), { small: true, disabled: status.phase !== "stopped" });
  return card(
    row({
      icon: glyph(MessagesSquare, only ? "on" : ""),
      title: "只用 Cagemate 对话",
      badges: [chip("ACP")],
      info: "开启后点 + 直接打开新对话，已有的终端会话会转成对话。回收站里的终端会话在恢复时转换。快捷任务和 MCP 安装等内置任务仍在终端里运行。",
      desc: only ? "新建会话直接打开对话，已有的终端会话转为对话" : "新建会话时可以选择对话或终端",
      controls: [toggle("只用 Cagemate 对话", only, switchChatOnly, conversion.running)],
    }),
    conversion.running &&
      h("div", { class: "set-row sub" }, spinner(), h("span", { class: "set-desc", textContent: pending.length ? `正在转换终端会话，还剩 ${pending.length} 个…` : "正在转换终端会话…" })),
    only &&
      !conversion.running &&
      pending.length > 0 &&
      h(
        "div",
        { class: "set-inset" },
        failed.length
          ? notice(
              "error",
              `${pending.length} 个终端会话没有转换`,
              failed.slice(0, 3).map((item) => {
                const record = pending.find((entry) => entry.id === item.id)!;
                return `${item.title || `${toolName(record.agent, record.cli)} 会话`}：${item.error}`;
              }),
              convert,
            )
          : notice("warn", `还有 ${pending.length} 个终端会话没有转换`, [status.vm.running ? "" : "启动环境后才能读取会话记录"], convert),
      ),
  );
}

function contextCard(status: Status): HTMLElement {
  return section(
    "通用说明",
    {
      note: "对新开或重新接入的会话生效",
      info: "Cagemate 会自动告诉每个会话接入了哪些目录、各项目怎么编译安装。这里填写要额外告诉所有会话的内容。",
    },
    card(
      editor({
        saved: status.config.sessionContext ?? "",
        draft: contextDraft,
        placeholder: "希望每个会话都遵守的要求，例如：始终用中文回复。",
        max: 20_000,
        rows: 7,
        ondraft: (value) => (contextDraft = value),
        save: async (value) => void (await putConfig({ sessionContext: value })),
      }),
    ),
  );
}

export function renderSessionTab(body: HTMLElement, status: Status): void {
  const at = frame(body, "session", () => page("会话", "会话的打开方式，以及每个会话都要遵守的要求", [], slot("mode"), slot("context")));
  const { config } = status;
  keyed(at("mode"), [config.sessionTypes, conversion, convertibleSessions().map((item) => item.id), status.vm.running, status.phase === "stopped"], () => [
    section("会话方式", {}, modeCard(status)),
  ]);
  keyed(at("context"), config.sessionContext, () => [contextCard(status)]);
}
