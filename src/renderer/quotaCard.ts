// 账号页底部：额度耗尽后的处理和跨工具接力顺序。
import { BatteryLow, ChevronDown, ChevronUp, GripVertical } from "lucide";
import type { SwitchMode } from "../core/config";
import type { Status } from "../core/daemon";
import { AGENTS, type Agent } from "../core/gateway/agents";
import { h, keyed } from "./dom";
import { lucide, lucideButton } from "./lucideIcon";
import { apply, card, chip, fold, glyph, row, section, segmented, toolGlyph } from "./settingsUi";
import { agentName, chatOnly, hasLogin, putConfig } from "./store";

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
  const order = config.handoffOrder ?? [...AGENTS];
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
        fold("handoff", `接力顺序：${order.map((agent) => agentName[agent]).join(" → ")}`, () => [
          h("div", { class: "set-desc set-pad", textContent: "同一工具的账号都用完后，从当前工具往后依次找接手的工具，到末尾再回到开头。未登录、无额度、未安装或当前受限的工具会跳过。可拖动调整。" }),
          orderList(order),
        ]),
    ),
  );
}

export function renderQuotaCard(node: HTMLElement, status: Status): void {
  const { config } = status;
  keyed(node, [config.switchMode, config.handoffOrder, config.sessionTypes, AGENTS.map(hasLogin)], () => [limitCard(status)]);
}
