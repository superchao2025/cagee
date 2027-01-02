// 设置页“会话”：会话方式、通用说明和额度耗尽后的处理。
import { BatteryLow, ChevronDown, ChevronUp, GripVertical, Keyboard, MessagesSquare } from "lucide";
import type { SwitchMode } from "../core/config";
import type { Status } from "../core/daemon";
import { AGENTS, type Agent } from "../core/gateway/agents";
import { newlineKeyLabel, sendKeyLabel, type SendKey } from "../core/sendKey";
import { askConfirm, h, keyed } from "./dom";
import { lucide, lucideButton } from "./lucideIcon";
import { apply, button, card, chip, editor, frame, glyph, notice, page, row, section, segmented, slot, spinner, toggle, toolGlyph } from "./settingsUi";
import { agentName, chatOnly, conversion, convertAllSessions, convertibleSessions, hasLogin, putConfig, start, state, toolName } from "./store";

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

function sendKeyCard(status: Status): HTMLElement {
  const current = status.config.sendKey ?? "enter";
  const choice = segmented<SendKey>(
    current,
    [
      { value: "enter", label: "Enter" },
      { value: "modifier", label: "功能键+Enter" },
    ],
    (value) => apply(() => putConfig({ sendKey: value })),
  );
  return section(
    "对话输入",
    {},
    card(
      row({
        icon: glyph(Keyboard),
        title: "发送快捷键",
        desc: `${sendKeyLabel(current)} 发送，${newlineKeyLabel(current)} 换行`,
        controls: [choice.node],
        wide: true,
      }),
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

function orderList(initial: Agent[]): HTMLElement {
  let order = [...initial];
  let dragging: Agent | undefined;
  const list = h("div", { class: "set-order" });
  const move = (from: number, to: number) => {
    if (from < 0 || to < 0 || to >= order.length || from === to) return;
    const before = order;
    order = [...order];
    order.splice(to, 0, ...order.splice(from, 1));
    paint();
    void apply(() => putConfig({ handoffOrder: order })).then((ok) => {
      if (ok) return;
      order = before;
      paint();
    });
  };
  const paint = () =>
    list.replaceChildren(
      ...order.map((agent, index) => {
        const up = lucideButton(ChevronUp, "上移", () => move(index, index - 1));
        const down = lucideButton(ChevronDown, "下移", () => move(index, index + 1));
        up.disabled = index === 0;
        down.disabled = index === order.length - 1;
        const grip = lucide(GripVertical);
        grip.classList.add("set-grip");
        const node = row({
          icon: h("span", { class: "set-order-lead" }, grip, h("span", { class: "set-rank", textContent: String(index + 1) }), toolGlyph(agent)),
          title: agentName[agent],
          badges: [!hasLogin(agent) && chip("未登录，会跳过")],
          controls: [up, down],
          class: "set-order-row",
        });
        node.draggable = true;
        node.addEventListener("dragstart", (event) => {
          dragging = agent;
          event.dataTransfer?.setData("text/plain", agent);
          node.classList.add("dragging");
        });
        node.addEventListener("dragend", () => {
          dragging = undefined;
          node.classList.remove("dragging");
        });
        node.addEventListener("dragover", (event) => {
          if (!dragging) return;
          event.preventDefault();
          if (dragging !== agent) node.classList.add("over");
        });
        node.addEventListener("dragleave", () => node.classList.remove("over"));
        node.addEventListener("drop", (event) => {
          event.preventDefault();
          node.classList.remove("over");
          if (dragging) move(order.indexOf(dragging), index);
        });
        return node;
      }),
    );
  paint();
  return list;
}

function limitCard(status: Status): HTMLElement {
  const { config } = status;
  const mode = segmented<SwitchMode>(
    config.switchMode,
    [
      { value: "ask", label: "询问是否切换" },
      { value: "off", label: "等待恢复" },
    ],
    (value) => apply(() => putConfig({ switchMode: value })),
  );
  return section(
    "额度耗尽",
    { note: chatOnly() ? "只影响内置任务的终端会话" : "只影响终端会话" },
    card(
      row({
        icon: glyph(BatteryLow),
        title: "账号额度用完时",
        info: "额度用完后会结束当前 CLI，并弹出确认框。默认按规则选好工具和账号；取消或没处理则停留在原会话，等原账号额度恢复后继续。确认改到其他会话时，原会话停止并留在列表，之后不会自动继续。Cagemate 对话里会直接给出可换用的账号和工具。",
        desc: config.switchMode === "ask" ? "弹出确认框，可以换账号或换工具继续" : "留在原会话，等额度恢复后继续",
        controls: [mode.node],
        wide: true,
      }),
      config.switchMode === "ask" &&
        row({
          title: "接力顺序",
          info: "同一工具的账号都用完后，从当前工具往后依次找接手的工具，到末尾再回到开头；未登录、无额度、未安装或当前受限的工具会跳过。",
          desc: "同一工具的账号都用完后，按这个顺序轮换。可拖动调整",
        }),
      config.switchMode === "ask" && orderList(config.handoffOrder ?? [...AGENTS]),
    ),
  );
}

export function renderSessionTab(body: HTMLElement, status: Status): void {
  const at = frame(body, "session", () => page("会话", "会话的打开方式、通用要求和额度耗尽后的处理", [], slot("mode"), slot("input"), slot("context"), slot("limit")));
  const { config } = status;
  keyed(at("mode"), [config.sessionTypes, conversion, convertibleSessions().map((item) => item.id), status.vm.running, status.phase === "stopped"], () => [
    section("会话方式", {}, modeCard(status)),
  ]);
  keyed(at("input"), config.sendKey, () => [sendKeyCard(status)]);
  keyed(at("context"), config.sessionContext, () => [contextCard(status)]);
  keyed(at("limit"), [config.switchMode, config.handoffOrder, config.sessionTypes, AGENTS.map(hasLogin)], () => [limitCard(status)]);
}
