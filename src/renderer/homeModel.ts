// 启动页的数据整理：角色姿态、台词、步骤和最近项目。不碰 DOM。
import type { Check } from "../core/checks/report";
import type { Status } from "../core/daemon";
import { checkInfo, groupChecks, isBusy, overview, type CheckFix, type Overview } from "./networkModel";

/** work 忙碌，cheer 庆祝，sleep 休息，worry 着急。 */
export type Pose = "work" | "cheer" | "sleep" | "worry";
export const POSES: Pose[] = ["work", "cheer", "sleep", "worry"];
export const MASCOTS = ["orange", "blue", "white"] as const;
export type Mascot = (typeof MASCOTS)[number];

export type Scene = "connecting" | "offline" | "stopped" | "closing" | "paused" | "starting" | "installing" | "checking" | "ready" | "shaky" | "blocked";

export interface HomeView extends Overview {
  scene: Scene;
  pose: Pose;
}

const poseOf: Record<Scene, Pose> = {
  connecting: "work",
  offline: "worry",
  stopped: "sleep",
  closing: "sleep",
  paused: "sleep",
  starting: "work",
  installing: "work",
  checking: "work",
  ready: "cheer",
  shaky: "worry",
  blocked: "worry",
};

/** waited：页面打开后等了多久。刚打开时还没拿到状态，先当作正在连接。 */
export function homeView(status: Status | undefined, waited: number): HomeView {
  const make = (scene: Scene, view: Overview): HomeView => ({ ...view, scene, pose: poseOf[scene] });
  if (!status) {
    return waited < 4_000
      ? make("connecting", { tone: "busy", title: "正在连接", desc: "正在连接 Cagemate 后台服务" })
      : make("offline", { tone: "bad", title: "连不上后台服务", desc: "正在自动重连，连上后这里会恢复" });
  }
  const view = overview(status);
  if (status.channel?.state === "lost") return make(status.channel.action === "restart" ? "starting" : "blocked", view);
  if (status.gate.suspended?.all) return make("shaky", view);
  if (status.phase === "stopped" && status.message === "正在关闭虚拟机") return make("closing", { ...view, tone: "busy", title: "正在关闭环境", desc: "虚拟机关闭后可以重新启动" });
  if (status.phase === "ready") return make("ready", { ...view, title: "准备好了，开工吧" });
  if (status.phase === "stopped" && status.message.includes("意外")) return { ...make("stopped", view), tone: "warn", pose: "worry", title: "环境意外停止" };
  if (view.fromChecks) return make("blocked", { ...view, desc: `${issuesOf(status).length} 项关键检查没有通过，外网保持断开。处理后重新检查。` });
  return make(status.phase, view);
}

// ---------- 步骤 ----------

export interface Step {
  label: string;
  state: "done" | "active" | "todo";
}

/** 安装组件只在首次启动时出现，装完后这一步留着。 */
export function stepsOf(phase: Status["phase"], installed: boolean): Step[] {
  const order: [Status["phase"], string][] = [
    ["starting", "启动虚拟机"],
    ...(installed || phase === "installing" ? [["installing", "安装组件"] as [Status["phase"], string]] : []),
    ["checking", "网络检查"],
    ["ready", "放行外网"],
  ];
  const at = order.findIndex(([item]) => item === phase);
  return order.map(([, label], index) => ({ label, state: index < at ? "done" : index === at ? "active" : "todo" }));
}

export const waiting = (status: Status | undefined): boolean => !!status && (isBusy(status.phase) || (status.channel?.state === "lost" && status.channel.action === "restart"));

export function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** 没通过的关键检查，失败的在前。 */
export const issuesOf = (status: Status): Check[] => groupChecks((status.report?.checks ?? []).filter((item) => item.critical), true)[0]?.checks ?? [];

/** 除重新检查外，最值得先试的处理办法。 */
export function fixOf(issues: Check[]): { fix: CheckFix; id: string } | undefined {
  for (const { id } of issues) {
    const fix = checkInfo[id]?.fixes.find((item) => item !== "check");
    if (fix) return { fix, id };
  }
  return undefined;
}

// ---------- 台词 ----------

type Lines = Record<Mascot, string[]>;

const lines: Record<Pose, Lines> = {
  work: {
    orange: ["让我仔细看看…", "一个角落都不放过", "这里没问题！"],
    blue: ["逐项打勾中", "清单马上核对完", "再确认一遍"],
    white: ["正在敲命令", "稍等，快好了", "代码跑起来了"],
  },
  cheer: {
    orange: ["检查完毕，一切正常！", "今天写点什么？", "交给我们吧"],
    blue: ["全部通过啦！", "网络我来守着", "随时可以开始"],
    white: ["开工开工", "环境已经备好", "今天也一起加油"],
  },
  sleep: {
    orange: ["再睡五分钟…", "唔…要开工了吗", "呼…"],
    blue: ["有事叫我…", "梦里也在核对清单", "Zzz…"],
    white: ["待机中…", "叫我的时候再醒", "好困…"],
  },
  worry: {
    orange: ["诶？出问题了", "我再查查原因", "别急，能修好的"],
    blue: ["先停一下！", "安全第一，暂时不放行", "看看下面的提示"],
    white: ["哪里不对呢…", "要不再试一次？", "我去翻翻日志"],
  },
};

const sceneLines: Partial<Record<Scene, string[]>> = {
  starting: ["正在叫醒虚拟机", "开机开机", "把工具都摆好"],
  installing: ["第一次要多装点东西", "安装需要几分钟", "装好就能用啦"],
  checking: ["出口对不对得上？", "确认没有绕过网关", "核对时区和语言", "看看隔离边界牢不牢", "模拟一下代理故障", "DNS 也要查仔细"],
  paused: ["网络先歇一会儿", "点恢复我就回来"],
};

/** 第 n 句台词。等待时夹着当前阶段的说明。 */
export function lineFor(scene: Scene, pose: Pose, mascot: Mascot, n: number): string {
  const own = lines[pose][mascot];
  const shared = sceneLines[scene];
  if (shared && n % 2 === 0) return shared[(Math.floor(n / 2) * MASCOTS.length + MASCOTS.indexOf(mascot)) % shared.length]!;
  return own[(shared ? Math.floor(n / 2) : n) % own.length]!;
}

/** 等待时轮播的小知识。 */
export const tips: string[] = [
  "等待时可以先去设置里看看账号和项目。",
  ...Object.values(checkInfo).map((item) => item.about),
];

// ---------- 项目 ----------

/** 上次打开的项目排第一，其余按最近使用时间。 */
export function recentProjects(projects: string[], last: string, used: { project: string | undefined; at: number }[]): { project: string; at: number }[] {
  const latest = new Map<string, number>();
  for (const { project, at } of used) if (project && at > (latest.get(project) ?? 0)) latest.set(project, at);
  return projects
    .map((project, index) => ({ project, at: latest.get(project) ?? 0, index }))
    .sort((a, b) => Number(b.project === last) - Number(a.project === last) || b.at - a.at || a.index - b.index)
    .map(({ project, at }) => ({ project, at }));
}
