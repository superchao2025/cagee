// 启动页：三个角色随环境状态换姿态，下方是启动进度、阻断原因或进入项目的入口。
import {
  ArrowRight,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  CircleQuestionMark,
  CircleX,
  FolderOpen,
  FolderPlus,
  Gauge,
  Globe,
  Lightbulb,
  MessageSquarePlus,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Timer,
  UserPlus,
  type IconNode,
} from "lucide";
import type { Check as CheckItem } from "../core/checks/report";
import type { Status } from "../core/daemon";
import { AGENTS } from "../core/gateway/agents";
import { groupLabelOfProject, syncProjectTree } from "../core/projectGroups";
import { GENERAL_AGENT_DIR } from "../core/quickActions";
import { conversations } from "./chatView";
import { $, askConfirm, h, keyed, menu, toast } from "./dom";
import { elapsedText, fixOf, homeView, issuesOf, lineFor, MASCOTS, POSES, recentProjects, stepsOf, tips, waiting, type HomeView, type Mascot, type Pose } from "./homeModel";
import { lucide } from "./lucideIcon";
import { evidenceOf, isBusy, nextText, parseLog, placeOf, stateName, toneOf, toolView } from "./networkModel";
import { revealCheck } from "./networkPage";
import { openNewProject } from "./newProjectDialog";
import { scopeLabel } from "./projectHome";
import { ago, newSessionMenu } from "./sessionActions";
import { button, errorText, progress, shortPath, spinner, toggle, toolGlyph, type Child } from "./settingsUi";
import { agentName, changed, chatOnly, post, refresh, sessionKinds, show, showSettings, state } from "./store";
import { scopeOf } from "./workspaceState";
import { currentProject, selectProject } from "./workspaceView";

const AUTO_KEY = "homeAutoEnter";
const AUTO_DELAY = 1_800;
const PROJECT_LIMIT = 4;
const ISSUE_LIMIT = 3;
const LOG_LIMIT = 8;

const openedAt = Date.now();
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

function keep<T extends HTMLElement>(node: T, key: string): T {
  node.dataset.focus = key;
  return node;
}

function redraw(node: HTMLElement, key: unknown, build: () => Child[]): void {
  keyed(node, key, () => {
    const active = document.activeElement as HTMLElement | null;
    const focus = active && node.contains(active) ? active.dataset.focus : undefined;
    if (focus) {
      queueMicrotask(() => [...node.querySelectorAll<HTMLElement>("[data-focus]")].find((item) => item.dataset.focus === focus)?.focus({ preventScroll: true }));
    }
    return build();
  });
}

const action = (key: string, text: string, onclick: (node: HTMLButtonElement) => void, options: { primary?: boolean; icon?: IconNode; disabled?: boolean; title?: string; small?: boolean } = {}) => {
  const node: HTMLButtonElement = keep(button(text, () => onclick(node), options), key);
  return node;
};

// ---------- 操作 ----------

let pending = "";

async function run(route: string): Promise<void> {
  if (pending) return;
  pending = route;
  changed();
  setTimeout(() => void refresh(), 300);
  try {
    await post(route);
  } catch (err) {
    toast(errorText(err));
  } finally {
    pending = "";
    await refresh();
  }
}

async function restart(): Promise<void> {
  if (await askConfirm("重启虚拟机", ["正在运行的会话会中断，重启后自动重新检查网络。"], "重启")) await run("/vm/restart");
}

const openNetwork = () => show("network");

let leaving = false;

/** 角色跳一下、页面淡出后再进项目。 */
function enter(scope: string): void {
  if (leaving) return;
  cancelAuto();
  const go = () => {
    leaving = false;
    $("home").classList.remove("leaving");
    if (state.view !== "home") return;
    selectProject(scope);
    show("workspace");
  };
  if (calm()) return go();
  leaving = true;
  ui?.mascots.forEach((item, index) => hop(item, index * 50));
  $("home").classList.add("leaving");
  setTimeout(go, 320);
}

// ---------- 就绪后自动进入 ----------

let autoEnter = localStorage.getItem(AUTO_KEY) === "1";
let autoTimer = 0;
/** 每次打开窗口只自动进入一次。 */
let autoDone = false;

function cancelAuto(): void {
  if (!autoTimer) return;
  clearTimeout(autoTimer);
  autoTimer = 0;
  autoDone = true;
}

function scheduleAuto(): void {
  if (!autoEnter || autoDone || autoTimer || !state.status?.config.workspaces.length) return;
  autoTimer = window.setTimeout(() => {
    autoTimer = 0;
    autoDone = true;
    if (state.view === "home" && view?.scene === "ready" && !document.querySelector(".menu, .dialog-mask")) enter(currentProject());
    else changed();
  }, AUTO_DELAY);
}

function autoSwitch(): HTMLElement {
  const label = `就绪后自动进入「${scopeLabel(currentProject())}」`;
  const control = keep(
    toggle(label, autoEnter, (next) => {
      autoEnter = next;
      localStorage.setItem(AUTO_KEY, next ? "1" : "0");
      // 已经就绪时打开开关，留到下次启动再生效。
      autoDone = view?.scene === "ready";
      if (!next) cancelAuto();
      changed();
    }),
    "auto",
  );
  return h("div", { class: "boot-auto" }, control, h("span", { textContent: label, title: label, onclick: () => control.click() }));
}

// ---------- 角色 ----------

interface Actor {
  name: Mascot;
  node: HTMLButtonElement;
  hopper: HTMLElement;
  bubble: HTMLElement;
  said: number;
}

const hops: Record<Pose, Keyframe[]> = {
  work: [{ transform: "none" }, { transform: "translateY(-7%) rotate(-3deg)", offset: 0.4 }, { transform: "scale(1.04, 0.96)", offset: 0.8 }, { transform: "none" }],
  cheer: [{ transform: "none" }, { transform: "scale(1.06, 0.93)", offset: 0.15 }, { transform: "translateY(-13%) scale(0.97, 1.04)", offset: 0.5 }, { transform: "scale(1.05, 0.95)", offset: 0.85 }, { transform: "none" }],
  sleep: [{ transform: "none" }, { transform: "translateY(-3%) rotate(3deg)", offset: 0.35 }, { transform: "rotate(-2deg)", offset: 0.7 }, { transform: "none" }],
  worry: [{ transform: "none" }, { transform: "translateX(-4%)" }, { transform: "translateX(4%)" }, { transform: "translateX(-2.5%)" }, { transform: "translateX(2%)" }, { transform: "none" }],
};

function hop(actor: Actor, delay = 0): void {
  if (calm() || !view) return;
  actor.hopper.animate(hops[view.pose], { duration: view.pose === "worry" ? 420 : 620, delay, easing: "ease-out" });
}

let hush = 0;
let spokeAt = 0;
let turn = 0;
let chatLeft = 0;

function say(actor: Actor): void {
  if (!ui || !view) return;
  for (const item of ui.mascots) item.bubble.classList.remove("on");
  actor.bubble.textContent = lineFor(view.scene, view.pose, actor.name, actor.said++);
  void actor.bubble.offsetWidth;
  actor.bubble.classList.add("on");
  spokeAt = Date.now();
  clearTimeout(hush);
  hush = window.setTimeout(() => actor.bubble.classList.remove("on"), 3_400);
}

function chatter(): void {
  if (!ui || !view) return;
  // 中间先说，再左右轮流。
  const actor = ui.mascots[[1, 0, 2][turn++ % 3]!]!;
  say(actor);
  if (view.pose !== "sleep") hop(actor);
}

function actorOf(name: Mascot, index: number): Actor {
  const body = h(
    "span",
    { class: "boot-body" },
    ...POSES.map((pose) => h("img", { class: pose, src: `mascots/${pose}-${name}.webp`, alt: "", draggable: false, width: 400, height: 480 })),
  );
  const hopper = h("span", { class: "boot-hop" }, body);
  const node = h("button", { type: "button", class: `boot-mascot ${name}`, ariaLabel: "和角色打个招呼" }, h("span", { class: "boot-shadow" }), hopper);
  const bubble = h("span", { class: "boot-bubble" });
  bubble.setAttribute("aria-hidden", "true");
  node.style.setProperty("--i", String(index));
  const actor: Actor = { name, node, hopper, bubble, said: 0 };
  node.onclick = () => {
    hop(actor);
    say(actor);
  };
  return actor;
}

function confetti(): void {
  if (!ui || calm()) return;
  const colors = ["#f08a3c", "#4f7fe8", "#b9a4f0", "#5fc593", "#f2c14e"];
  for (let i = 0; i < 36; i++) {
    const bit = h("i", { class: "boot-bit" });
    bit.style.background = colors[i % colors.length]!;
    ui.stage.append(bit);
    const angle = Math.PI * (0.08 + Math.random() * 0.84);
    const reach = 90 + Math.random() * 150;
    const x = Math.cos(angle) * reach * 1.4;
    const y = -Math.sin(angle) * reach;
    const spin = Math.random() * 720 - 360;
    bit
      .animate(
        [
          { transform: "translate(0, 0) scale(0.4)", opacity: 1 },
          { transform: `translate(${x}px, ${y}px) rotate(${spin / 2}deg)`, opacity: 1, offset: 0.45, easing: "ease-in" },
          { transform: `translate(${x * 1.15}px, ${y + 150}px) rotate(${spin}deg)`, opacity: 0 },
        ],
        { duration: 1_300 + Math.random() * 600, delay: Math.random() * 200, easing: "ease-out", fill: "both" },
      )
      .finished.finally(() => bit.remove());
  }
}

// ---------- 骨架 ----------

interface Ui {
  stage: HTMLElement;
  mascots: Actor[];
  head: HTMLElement;
  card: HTMLElement;
  below: HTMLElement;
  live: HTMLElement;
  log: HTMLElement;
  logList: HTMLElement;
  tip: HTMLElement;
}

let ui: Ui | undefined;
let view: HomeView | undefined;
let busySince = 0;
let sawInstall = false;
let logsOpen = false;
let tipAt = Math.floor(Math.random() * tips.length);
let tipSince = Date.now();

function nextTip(): void {
  if (!ui) return;
  tipAt = (tipAt + 1) % tips.length;
  tipSince = Date.now();
  ui.tip.textContent = tips[tipAt]!;
  if (!calm()) ui.tip.animate([{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 350 });
}

function ensure(): Ui {
  if (ui) return ui;
  const mascots = MASCOTS.map(actorOf);
  const effects = h(
    "span",
    { class: "boot-effects" },
    ...["Z", "z", "z"].map((text) => h("i", { class: "boot-z", textContent: text })),
    ...["{ }", "</>", "01", "=>"].map((text) => h("i", { class: "boot-code", textContent: text })),
    ...[0, 1, 2].map(() => h("i", { class: "boot-tick" }, lucide(Check))),
  );
  effects.setAttribute("aria-hidden", "true");
  const stage = h(
    "div",
    { class: "boot-stage" },
    h("span", { class: "boot-glow" }),
    h("span", { class: "boot-floor" }),
    effects,
    ...mascots.map((item) => h("div", { class: "boot-spot" }, item.bubble, item.node)),
  );
  const head = h("div", { class: "boot-head", role: "status" });
  const card = h("div", { class: "boot-card" });
  const below = h("div", { class: "boot-below" });
  const live = h("span", { class: "boot-live" });
  const logList = h("div", { class: "boot-log-list", hidden: true });
  const log = h("span", { class: "boot-log-line" });
  const tip = h("span", { textContent: tips[tipAt]! });
  $("home").replaceChildren(stage, head, card, below);
  // 倒计时期间用户自己动手操作，就不再自动跳走。
  $("home").addEventListener(
    "pointerdown",
    (event) => {
      if (!autoTimer || (event.target as HTMLElement).closest(".boot-countdown")) return;
      cancelAuto();
      setTimeout(changed, 400);
    },
    true,
  );
  ui = { stage, mascots, head, card, below, live, log, logList, tip };
  setInterval(tick, 1_000);
  return ui;
}

function tick(): void {
  if (!ui || !view || state.view !== "home" || document.hidden) return;
  paintLive();
  const now = Date.now();
  if (now - tipSince > 7_000 && ui.tip.isConnected) nextTip();
  if (now - spokeAt > (view.pose === "work" ? 5_500 : 9_000) && (view.pose === "work" || chatLeft > 0)) {
    chatLeft--;
    chatter();
  }
}

function paintLive(): void {
  if (!ui || !view) return;
  const { status } = state;
  if (waiting(status)) setText(ui.live, elapsedText(Date.now() - busySince));
  else if (status && view.scene === "blocked") setText(ui.live, status.nextCheckAt ? nextText(status, Date.now()) : "");
  else if (status && view.scene === "ready") setText(ui.live, status.latency != null ? `${status.latency} ms` : "—");
}

// ---------- 等待 ----------

function busyCard(page: Ui, status: Status): Child[] {
  const phase = isBusy(status.phase) ? status.phase : "starting";
  const base = status.vm.install?.base;
  const percent = phase === "installing" && base?.state === "installing" && base.progress ? base.progress : null;
  page.logList.hidden = !logsOpen;
  const more = keep(
    h(
      "button",
      {
        type: "button",
        class: "boot-log-toggle",
        title: logsOpen ? "收起日志" : "展开最近日志",
        ariaExpanded: String(logsOpen),
        onclick: () => {
          logsOpen = !logsOpen;
          changed();
        },
      },
      page.log,
      lucide(ChevronDown),
    ),
    "logs",
  );
  return [
    h(
      "ol",
      { class: "boot-steps" },
      ...stepsOf(phase, sawInstall).map((step, index) =>
        h(
          "li",
          { class: step.state, ariaCurrent: step.state === "active" ? "step" : null },
          h("span", { class: "boot-step-mark" }, step.state === "done" ? lucide(Check) : step.state === "active" ? spinner() : String(index + 1)),
          h("span", { textContent: step.state === "active" && percent != null ? `${step.label} ${Math.round(percent)}%` : step.label }),
        ),
      ),
    ),
    progress(percent),
    h("div", { class: "boot-row" }, more, h("span", { class: "boot-timer", title: "已等待的时间" }, lucide(Timer), page.live)),
    page.logList,
    h(
      "div",
      { class: "boot-foot" },
      status.config.workspaces.length > 0 && autoSwitch(),
      h("span", { class: "spacer" }),
      action("network", "查看网络检查", openNetwork, { icon: ShieldCheck }),
    ),
  ];
}

function paintLogs(page: Ui, status: Status): void {
  const lines = status.logs.slice(-LOG_LIMIT).map(parseLog);
  setText(page.log, lines.at(-1)?.text ?? "等待日志…");
  if (!logsOpen) return;
  keyed(page.logList, lines.map((line) => line.raw), () =>
    lines.map((line) => h("div", { class: line.tone }, h("time", { textContent: line.time }), h("span", { textContent: line.text }))),
  );
}

// ---------- 阻断 ----------

function issueRow(check: CheckItem): HTMLElement {
  const evidence = evidenceOf(check).summary;
  return keep(
    h(
      "button",
      {
        type: "button",
        class: `boot-issue ${toneOf[check.state]}`,
        title: `${evidence}\n建议：${check.remedy}`,
        onclick: () => {
          openNetwork();
          revealCheck(check.id);
        },
      },
      lucide(check.state === "failed" ? CircleX : CircleQuestionMark),
      h(
        "span",
        { class: "boot-text" },
        h("strong", {}, check.title, h("em", { textContent: stateName[check.state] })),
        h("small", { textContent: evidence }),
        h("small", { class: "boot-remedy", textContent: `建议：${check.remedy}` }),
      ),
      lucide(ChevronRight),
    ),
    `issue:${check.id}`,
  );
}

function fixAction(status: Status, issues: CheckItem[]): Child {
  const found = fixOf(issues);
  if (!found) return false;
  if (found.fix === "settings") return action("fix", "网络设置", () => showSettings("network", found.id === "proxy_transport" ? "upstream" : "rule"), { icon: SlidersHorizontal });
  if (found.fix === "projects") return action("fix", "管理共享目录", () => showSettings("projects", "list"), { icon: FolderOpen });
  return status.vm.running && action("fix", "重启虚拟机", () => void restart(), { icon: RotateCcw, disabled: !!pending });
}

function blockedCard(page: Ui, status: Status, current: HomeView): Child[] {
  const issues = current.fromChecks ? issuesOf(status) : [];
  const lost = status.channel?.state === "lost";
  const rest = issues.length - ISSUE_LIMIT;
  const main = lost
    ? action("main", pending ? "正在重启…" : "立即重启", () => void run("/vm/restart"), { primary: true, icon: RotateCcw, disabled: !!pending })
    : action("main", pending ? "处理中…" : status.vm.running ? "重新检查" : "立即重试", () => void run(status.vm.running ? "/check" : "/up"), { primary: true, icon: RefreshCw, disabled: !!pending });
  return [
    issues.length > 0 && h("div", { class: "boot-issues" }, ...issues.slice(0, ISSUE_LIMIT).map(issueRow)),
    rest > 0 &&
      keep(
        h("button", {
          type: "button",
          class: "boot-link",
          textContent: `还有 ${rest} 项问题`,
          onclick: () => {
            openNetwork();
            revealCheck();
          },
        }),
        "rest",
      ),
    h(
      "div",
      { class: "boot-foot" },
      !lost && h("span", { class: "boot-timer" }, page.live),
      h("span", { class: "spacer" }),
      action("network", "查看详情", openNetwork),
      fixAction(status, issues),
      main,
    ),
  ];
}

// ---------- 未运行 ----------

function idleCard(current: HomeView): Child[] {
  if (current.scene === "offline") return [h("div", { class: "boot-actions" }, action("main", "立即重连", () => void refresh(), { primary: true, icon: RefreshCw }))];
  if (current.scene === "shaky") return [h("div", { class: "boot-actions" }, action("network", "查看网络检查", openNetwork, { icon: ShieldCheck }))];
  const label = pending || current.scene === "closing" ? "处理中…" : current.scene === "paused" ? "恢复网络" : "启动环境";
  return [
    h(
      "div",
      { class: "boot-actions" },
      action("main", label, () => void run("/up"), { primary: true, icon: Play, disabled: !!pending || current.scene === "closing" }),
      action("network", "查看网络检查", openNetwork, { icon: ShieldCheck }),
    ),
  ];
}

// ---------- 就绪 ----------

const fact = (icon: IconNode, label: string, value: Child, title: string, onclick: () => void) =>
  keep(h("button", { type: "button", class: "boot-fact", title, onclick }, lucide(icon), h("span", { class: "boot-fact-label", textContent: label }), h("span", { class: "boot-fact-value" }, value)), `fact:${label}`);

function readyCard(page: Ui, status: Status): Child[] {
  const { exit } = status;
  const place = exit ? placeOf(exit.location) : "";
  const tools = AGENTS.map((agent) => toolView(status, agent)).filter((tool) => !tool.noAccount);
  const scope = currentProject();
  const hasProject = status.config.workspaces.length > 0;
  const hasAccount = sessionKinds().length > 0;
  const newLabel = chatOnly() ? "新建对话" : "新建会话";

  const actions: Child[] = !hasAccount
    ? [
        action("main", "添加账号", () => showSettings("accounts"), { primary: true, icon: UserPlus }),
        hasProject ? action("enter", `进入「${scopeLabel(scope)}」`, () => enter(scope)) : action("new", "新建项目", () => openNewProject(), { icon: FolderPlus }),
      ]
    : !hasProject
      ? [action("main", "新建项目", () => openNewProject(), { primary: true, icon: FolderPlus }), action("enter", `进入${scopeLabel(GENERAL_AGENT_DIR)}`, () => enter(GENERAL_AGENT_DIR), { icon: Bot })]
      : [
          action("main", `继续「${scopeLabel(scope)}」`, () => enter(scope), { primary: true, icon: ArrowRight, title: "回到上次打开的项目" }),
          action("session", newLabel, (node) => newSessionMenu(node, scope), { icon: chatOnly() ? MessageSquarePlus : Plus, title: `在「${scopeLabel(scope)}」里${newLabel}` }),
        ];

  return [
    h(
      "div",
      { class: "boot-facts" },
      fact(Globe, "出口", place || exit?.ip || "—", exit ? `${exit.ip} · ${place}\n点击复制 IP` : "", () => {
        if (!exit) return openNetwork();
        void window.cagemate.files.copyText(exit.ip).then(
          () => toast(`已复制 ${exit.ip}`),
          (err: Error) => toast(errorText(err)),
        );
      }),
      fact(Gauge, "延迟", page.live, "最近一次建立连接的耗时，点击查看网络检查", openNetwork),
    ),
    tools.length > 0 &&
      h(
        "div",
        { class: "boot-tools" },
        ...tools.map((tool) =>
          keep(
            h(
              "button",
              { type: "button", class: `boot-tool ${tool.tone}`, title: [tool.sub, tool.hint || tool.install?.message].filter(Boolean).join("\n"), onclick: openNetwork },
              toolGlyph(tool.agent),
              h("span", { textContent: agentName[tool.agent] }),
              h("small", {}, tool.tone === "busy" ? spinner() : h("i"), tool.label),
            ),
            `tool:${tool.agent}`,
          ),
        ),
      ),
    !hasAccount && h("p", { class: "boot-note", textContent: "还没有账号。添加并登录一个工具账号后就能开始会话。" }),
    hasAccount && !hasProject && h("p", { class: "boot-note", textContent: "新建一个项目，或把已有的文件夹加进来开始工作。" }),
    h("div", { class: "boot-actions" }, ...actions),
    autoTimer > 0 &&
      h(
        "div",
        { class: "boot-countdown" },
        h("span", { textContent: `即将进入「${scopeLabel(scope)}」` }),
        keep(
          h("button", {
            type: "button",
            class: "boot-link",
            textContent: "留在这里",
            onclick: () => {
              cancelAuto();
              changed();
            },
          }),
          "stay",
        ),
      ),
  ];
}

const since = (at: number): string => {
  if (!at) return "";
  const text = ago(at);
  return text === "刚刚" ? text : `${text}前`;
};

function projectsOf(status: Status): { project: string; name: string; meta: string }[] {
  const tree = syncProjectTree(status.config.projectTree, status.config.workspaces);
  const used = [
    ...status.sessions.filter((item) => item.open !== false).map((item) => ({ project: scopeOf(item.cwd, item.mcpInstall), at: item.updatedAt })),
    ...conversations().filter((item) => item.open).map((item) => ({ project: scopeOf(item.cwd), at: item.updatedAt })),
  ];
  return recentProjects(status.config.workspaces, currentProject(), used).map(({ project, at }) => ({
    project,
    name: scopeLabel(project),
    meta: [project === currentProject() && "上次打开", groupLabelOfProject(tree, project), since(at)].filter(Boolean).join(" · ") || shortPath(project),
  }));
}

function projectGrid(projects: ReturnType<typeof projectsOf>): Child[] {
  if (!projects.length) return [];
  return [
    h(
      "div",
      { class: "boot-section" },
      h("strong", { textContent: "项目" }),
      h("span", { class: "spacer" }),
      projects.length > PROJECT_LIMIT &&
        keep(
          h("button", {
            type: "button",
            class: "boot-link",
            textContent: `全部 ${projects.length} 个`,
            onclick: (event: MouseEvent) =>
              menu(
                event.currentTarget as HTMLElement,
                projects.map((item) => ({ label: item.name, hint: item.meta, keywords: item.project, action: () => enter(item.project) })),
                false,
                true,
              ),
          }),
          "all",
        ),
      action("new", "新建项目", () => openNewProject(), { small: true, icon: FolderPlus }),
    ),
    h(
      "div",
      { class: "boot-projects" },
      ...projects.slice(0, PROJECT_LIMIT).map((item) =>
        h(
          "div",
          { class: "boot-project" },
          keep(
            h(
              "button",
              { type: "button", class: "boot-project-open", title: item.project, onclick: () => enter(item.project) },
              h("span", { class: "boot-project-icon" }, lucide(FolderOpen)),
              h("span", { class: "boot-text" }, h("strong", { textContent: item.name }), h("small", { textContent: item.meta })),
            ),
            `open:${item.project}`,
          ),
          sessionKinds().length > 0 &&
            keep(
              h(
                "button",
                {
                  type: "button",
                  class: "boot-project-add",
                  title: chatOnly() ? "新建对话" : "新建会话",
                  ariaLabel: `在「${item.name}」里新建会话`,
                  onclick: (event: MouseEvent) => newSessionMenu(event.currentTarget as HTMLElement, item.project),
                },
                lucide(Plus),
              ),
              `add:${item.project}`,
            ),
        ),
      ),
    ),
    !autoTimer && autoSwitch(),
  ];
}

// ---------- 绘制 ----------

function enterScene(page: Ui, before: HomeView | undefined, next: HomeView): void {
  const root = $("home");
  root.dataset.pose = next.pose;
  root.dataset.tone = next.tone;
  root.dataset.scene = next.scene;
  if (before?.scene === next.scene && before.pose === next.pose) return;
  for (const item of page.mascots) {
    item.said = 0;
    item.bubble.classList.remove("on");
  }
  turn = next.scene === "checking" ? 2 : 0;
  chatLeft = next.pose === "cheer" ? 1 : 0;
  if (next.scene === "connecting") return;
  if (before && before.pose !== next.pose) {
    page.mascots.forEach((item, index) => hop(item, index * 90));
    if (next.pose === "cheer" && before.scene !== "connecting") confetti();
  }
  if (!calm()) {
    for (const node of [page.head, page.card, page.below]) node.animate([{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], { duration: 320, easing: "ease-out" });
  }
  spokeAt = Date.now();
  setTimeout(() => {
    if (view?.scene === next.scene && state.view === "home") chatter();
  }, 500);
}

export function renderHome(): void {
  const page = ensure();
  const { status } = state;
  const now = Date.now();
  const next = homeView(status, now - openedAt);
  const busy = waiting(status);
  if (busy && !busySince) {
    busySince = now;
    sawInstall = false;
  }
  if (!busy && status) busySince = 0;
  if (status?.phase === "installing") sawInstall = true;

  const before = view;
  view = next;
  if (next.scene === "ready") scheduleAuto();
  else if (autoTimer) {
    clearTimeout(autoTimer);
    autoTimer = 0;
  }

  redraw(page.head, [next.title, next.desc], () => [
    h("h1", { textContent: next.title }),
    h("p", { textContent: next.desc, title: next.desc.length > 120 ? next.desc : "" }),
  ]);

  const scope = currentProject();
  const common = [next.scene, next.fromChecks, pending, status?.config.workspaces, scope, scopeLabel(scope)];
  page.card.hidden = next.scene === "connecting";
  page.card.classList.toggle("bare", !!status && !busy && next.scene !== "blocked" && next.scene !== "ready");

  if (status && busy) {
    const base = status.vm.install?.base;
    redraw(page.card, [common, status.phase, sawInstall, logsOpen, status.phase === "installing" && base && [base.state, Math.round(base.progress ?? 0)]], () => busyCard(page, status));
    paintLogs(page, status);
    redraw(page.below, "tip", () => [h("button", { type: "button", class: "boot-tip", title: "换一条", onclick: nextTip }, lucide(Lightbulb), page.tip)]);
  } else if (status && next.scene === "blocked") {
    redraw(page.card, [common, status.report, status.vm.running, status.channel?.state], () => blockedCard(page, status, next));
    redraw(page.below, "", () => []);
  } else if (status && next.scene === "ready") {
    const tools = AGENTS.map((agent) => toolView(status, agent));
    redraw(page.card, [common, status.exit, tools, chatOnly(), !!autoTimer], () => readyCard(page, status));
    const projects = projectsOf(status);
    redraw(page.below, [projects, chatOnly(), !!autoTimer, tools.some((tool) => !tool.noAccount)], () => projectGrid(projects));
  } else {
    redraw(page.card, common, () => (next.scene === "connecting" ? [] : idleCard(next)));
    redraw(page.below, "", () => []);
  }
  paintLive();
  enterScene(page, before, next);
}
