// 右侧内容页：首页。
import { groupLabelOfProject, projectDisplayName, syncProjectTree } from "../core/projectGroups";
import { openChat } from "./chatView";
import { $, h, icon, keyed, menu } from "./dom";
import { openNewProject } from "./newProjectDialog";
import { chatOnly, openSession, phaseName, sessionKinds, show, start, state, terminalKinds, toolName } from "./store";

const button = (textContent: string, onclick: () => void, options: { class?: string; disabled?: boolean; title?: string } = {}) =>
  h("button", { type: "button", textContent, onclick, ...options });

export function renderHome(): void {
  const { status } = state;
  keyed($("home"), [status?.phase, status?.message, status?.config.workspaces, status?.config.projectTree, chatOnly()], () => {
    if (!status) return [h("p", { textContent: "守护进程未连接" })];
    const { phase } = status;
    const ready = phase === "ready";
    const headline = ready ? "Cagemate 环境已就绪" : phaseName[phase];
    const onlyChat = chatOnly();
    const newTerminal = button(
      onlyChat ? "新建对话" : "新建终端",
      () => {
        const kinds = terminalKinds();
        const tree = syncProjectTree(status.config.projectTree, status.config.workspaces);
        const place = (dir: string) => {
          const group = groupLabelOfProject(tree, dir);
          const project = projectDisplayName(tree, dir);
          return group ? `${group} / ${project}` : project;
        };
        if (onlyChat && sessionKinds().length) {
          const [only, ...rest] = status.config.workspaces;
          if (only && !rest.length) openChat(only);
          else menu(newTerminal, status.config.workspaces.map((dir) => ({ label: place(dir), action: () => openChat(dir) })));
          return;
        }
        const items = kinds.length
          ? status.config.workspaces.flatMap((dir) =>
              kinds.map(({ agent, cli }) => ({
                label: `${toolName(agent, cli)} · ${place(dir)}`,
                action: () => openSession(agent, dir, undefined, undefined, cli),
              })),
            )
          : sessionKinds().length
            ? [{ label: "没有已安装的工具", action: () => show("network"), disabled: true }]
            : [{ label: "请先添加账号", action: () => show("settings"), disabled: true }];
        menu(newTerminal, items);
      },
      { class: "primary" },
    );
    const action = ready
      ? status.config.workspaces.length
        ? newTerminal
        : button("新建项目", () => openNewProject(), { class: "primary" })
      : phase === "stopped"
        ? button("启动环境", () => start("/up"), { class: "primary" })
        : phase === "paused"
          ? button("恢复网络", () => start("/up"), { class: "primary" })
          : button("查看网络检查", () => show("network"));
    return [
      h("div", { class: "logo" }, icon("cage")),
      h("h1", { textContent: headline }),
      h(
        "div",
        { class: "hero-card" },
        h("div", { textContent: `Cagemate 隔离环境 • ${ready ? "外网已放行" : "外网未放行"}` }),
        action,
      ),
      !ready && h("p", { class: "muted", textContent: status.message }),
    ];
  });
}
