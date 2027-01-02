// 设置页的分组导航、搜索和各页的分发。
import { CircleUserRound, FolderTree, Globe, Hammer, MessagesSquare, MonitorSmartphone, Plug, Server, Settings, Unplug, Zap, type IconNode } from "lucide";
import type { Status } from "../core/daemon";
import { renderAccounts } from "./accountsTab";
import { renderBuildTab } from "./buildTab";
import { renderDevicesTab } from "./devicesTab";
import { $, dismissDialog, h, keyed } from "./dom";
import { renderGeneralTab } from "./generalTab";
import { lucide } from "./lucideIcon";
import { mcpAttention, renderMcpTab } from "./mcpTab";
import { renderNetworkTab } from "./networkTab";
import { renderProjectsTab } from "./projectsTab";
import { renderQuickTab } from "./quickTab";
import { renderSessionTab } from "./sessionTab";
import { card, empty, openFold, revealSlot, saveVisible, searchBox } from "./settingsUi";
import { changed, showSettings, state, type SettingsTab } from "./store";
import { renderVmTab } from "./vmTab";

interface Tab {
  id: SettingsTab;
  label: string;
  icon: IconNode;
  /** 目标分区当前不显示时退回到这里。 */
  fallback?: string;
  /** 可搜索的设置项：[名称, 分区, 关键词, 要展开的折叠块]。 */
  items: [string, string, string, string?][];
}

const groups: [string, Tab[]][] = [
  [
    "",
    [
      {
        id: "general",
        label: "通用",
        icon: Settings,
        items: [
          ["外观主题", "theme", "深色 浅色 暗色 跟随系统 配色 颜色 theme dark"],
          ["对话发送快捷键", "input", "输入 回车 换行 enter 键盘"],
          ["运行日志", "logs", "诊断 日志目录 log"],
        ],
      },
    ],
  ],
  [
    "Agent",
    [
      {
        id: "accounts",
        label: "账号",
        icon: CircleUserRound,
        items: [
          ["工具账号", "", "登录 claude codex cursor grok 额度"],
          ["额度耗尽", "limit", "额度用完 切换账号 等待恢复"],
          ["接力顺序", "limit", "跨工具 轮换 handoff", "handoff"],
        ],
      },
      {
        id: "session",
        label: "会话",
        icon: MessagesSquare,
        items: [
          ["只用 Cagemate 对话", "mode", "acp 会话方式 终端 转换"],
          ["通用说明", "context", "系统提示 要求 上下文 context"],
        ],
      },
      {
        id: "quick",
        label: "快捷任务",
        icon: Zap,
        items: [
          ["执行工具和模型", "tool", "执行方式 model"],
          ["快捷任务提示词", "prompt", "prompt 提交 推送 git 启动服务"],
        ],
      },
      { id: "mcp", label: "MCP 服务", icon: Plug, items: [["MCP 服务", "", "mcp 插件 工具"]] },
    ],
  ],
  [
    "开发",
    [
      {
        id: "projects",
        label: "项目与目录",
        icon: FolderTree,
        items: [
          ["项目目录", "list", "新建项目 添加项目 克隆 clone git 仓库 分组 别名 共享目录 工作区"],
          ["缓存目录", "cache", "依赖 挂载 maven gradle sdk"],
        ],
      },
      {
        id: "build",
        label: "编译与部署",
        icon: Hammer,
        fallback: "host",
        items: [
          ["在 Mac 上编译和安装", "host", "本机编译 构建 build gradle xcode"],
          ["本机编译环境", "env", "扫描 工具链 jdk sdk"],
          ["扫描用的工具", "env", "环境 agent 模型", "env-agent"],
          ["部署环境", "envs", "k8s kubeconfig kubectl 集群 服务端"],
        ],
      },
      {
        id: "devices",
        label: "设备与 Docker",
        icon: MonitorSmartphone,
        items: [
          ["Android 设备", "android", "安卓 adb 模拟器 真机 手机"],
          ["iOS 模拟器", "ios", "苹果 xcrun simctl 真机 手机"],
          ["Docker", "docker", "容器 镜像"],
        ],
      },
    ],
  ],
  [
    "系统",
    [
      {
        id: "network",
        label: "网络",
        icon: Globe,
        items: [
          ["上游网络", "upstream", "代理 proxy socks5"],
          ["绑定网卡 IP", "upstream", "网卡 高级", "bind"],
          ["出口规则", "rule", "网络与出口 固定 ip 动态 ip 国家 地区 城市 重新绑定"],
          ["端口映射", "ports", "端口 转发 port"],
        ],
      },
      {
        id: "vm",
        label: "虚拟机",
        icon: Server,
        fallback: "resources",
        items: [
          ["资源分配", "resources", "cpu 内存 硬盘 磁盘 交换区 swap"],
          ["附加组件", "extras", "安装 虚拟机内组件 kubectl"],
        ],
      },
    ],
  ],
];

const tabs = groups.flatMap(([, items]) => items);

const renderers: Record<Exclude<SettingsTab, "general">, (body: HTMLElement, status: Status) => void> = {
  accounts: renderAccounts,
  session: renderSessionTab,
  quick: renderQuickTab,
  mcp: renderMcpTab,
  projects: renderProjectsTab,
  build: renderBuildTab,
  devices: renderDevicesTab,
  network: renderNetworkTab,
  vm: renderVmTab,
};

addEventListener("keydown", (event) => {
  if (state.view !== "settings" || !event.metaKey || document.querySelector(".dialog")) return;
  if (event.key === "s") {
    event.preventDefault();
    saveVisible($("settings-body"));
  } else if (event.key === "f") {
    event.preventDefault();
    search.querySelector("input")?.select();
  }
});

let query = "";
let shownTab: SettingsTab | undefined;

const search = searchBox("搜索设置", "", (value) => {
  query = value;
  changed();
});
search.title = "⌘F";
search.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing || !query) return;
  const first = find(query)[0];
  if (first) open(first);
});

interface Hit {
  tab: Tab;
  label: string;
  focus: string;
  fold?: string;
}

/** 名称命中的排在前面，其次是关键词。 */
function find(text: string): Hit[] {
  const words = text.split(/\s+/);
  const hits: { hit: Hit; rank: number }[] = [];
  for (const tab of tabs) {
    for (const [label, focus, keywords, fold] of tab.items) {
      const name = label.toLowerCase();
      const all = `${name} ${keywords.toLowerCase()} ${tab.label.toLowerCase()}`;
      if (!words.every((word) => all.includes(word))) continue;
      hits.push({ hit: { tab, label, focus, fold }, rank: words.every((word) => name.includes(word)) ? 0 : 1 });
    }
  }
  return hits.sort((a, b) => a.rank - b.rank).map((item) => item.hit);
}

function open(hit: Hit): void {
  dismissDialog();
  query = "";
  const input = search.querySelector("input")!;
  input.value = "";
  input.blur();
  if (hit.fold) openFold($("settings-body"), hit.fold);
  showSettings(hit.tab.id, hit.focus);
}

function navItems(current: SettingsTab, attention: number): (HTMLElement | false | "")[] {
  if (query) {
    const hits = find(query);
    if (!hits.length) return [h("div", { class: "settings-nav-empty", textContent: "没有找到相关设置" })];
    return hits.map((hit) =>
      h(
        "button",
        { type: "button", class: "settings-hit", title: `${hit.tab.label} → ${hit.label}`, onclick: () => open(hit) },
        lucide(hit.tab.icon),
        h("span", { class: "settings-hit-text" }, h("span", { textContent: hit.label }), h("small", { textContent: hit.tab.label })),
      ),
    );
  }
  return groups.flatMap(([group, items]) => [
    group && h("div", { class: "settings-nav-group", textContent: group }),
    ...items.map(({ id, label, icon }) =>
      h(
        "button",
        {
          type: "button",
          class: id === current ? "active" : "",
          onclick: () => {
            dismissDialog();
            showSettings(id);
          },
        },
        lucide(icon),
        h("span", { class: "settings-nav-label", textContent: label }),
        id === "mcp" && attention > 0 && h("span", { class: "settings-nav-badge", textContent: String(attention), title: `${attention} 个服务待处理` }),
      ),
    ),
  ]);
}

export function renderSettings(): void {
  const { status, settingsTab: tab } = state;
  const attention = mcpAttention(status);
  keyed($("settings-tabs"), "nav", () => [search, h("div", { class: "settings-nav-list" })]);
  keyed($("settings-tabs").lastElementChild as HTMLElement, [tab, attention, query], () => navItems(tab, attention));

  const body = $("settings-body");
  if (shownTab !== tab) {
    shownTab = tab;
    body.scrollTop = 0;
  }
  if (tab === "general") renderGeneralTab(body, status);
  else if (status) renderers[tab](body, status);
  else {
    keyed(body, "offline", () => [h("div", { class: "set-page" }, card(empty(Unplug, "守护进程未连接", "连接恢复后这里会自动显示")))]);
    return;
  }
  if (state.settingsFocus) {
    const focus = state.settingsFocus;
    state.settingsFocus = "";
    revealSlot(body, focus, tabs.find((item) => item.id === tab)?.fallback);
  }
}
