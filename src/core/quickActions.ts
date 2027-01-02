// 项目行上“启动与部署”和 Git 面板里交给 Agent 的操作：在 Cagemate 对话里执行，工具、模型和提示词在设置里配置。界面和守护进程共用，不依赖 Node。
import type { Agent } from "./gateway/policy";

export type DeviceAction = "deploy-mac" | "deploy-android" | "deploy-android-emulator" | "deploy-ios" | "deploy-ios-simulator";
export type DeployAction = DeviceAction | "deploy-env";
export type QuickAction = "commit" | "push" | "resolve" | "start" | DeployAction;

export const ACTION_TITLE: Record<QuickAction, string> = {
  commit: "提交代码",
  push: "提交并推送",
  resolve: "处理冲突",
  start: "启动服务",
  "deploy-mac": "部署到 Mac",
  "deploy-android": "部署到 Android 真机",
  "deploy-android-emulator": "部署到 Android 模拟器",
  "deploy-ios": "部署到 iOS 真机",
  "deploy-ios-simulator": "部署到 iOS 模拟器",
  "deploy-env": "部署到服务端",
};

/** 通用 Agent 的工作目录。只存在于虚拟机里，不对应本机目录。 */
export const GENERAL_AGENT_DIR = "/Users/cagee-agent";
export const GENERAL_AGENT_NAME = "通用 Agent";

/** 通用 Agent 的会话：在专用目录里，或是旧版本挂在项目下的 MCP 安装会话。 */
export const isGeneralSession = (cwd: string, mcpInstall?: boolean): boolean => cwd === GENERAL_AGENT_DIR || !!mcpInstall;

/** 会话位置的显示文字。 */
export const locationName = (cwd: string): string => (cwd === GENERAL_AGENT_DIR ? GENERAL_AGENT_NAME : cwd);

/** 部署对话框里的顺序。 */
export const DEVICE_ACTIONS: DeviceAction[] = ["deploy-mac", "deploy-android", "deploy-android-emulator", "deploy-ios", "deploy-ios-simulator"];
export const DEPLOY_ACTIONS: DeployAction[] = [...DEVICE_ACTIONS, "deploy-env"];

/** 一个 k8s 部署环境。kubeconfig 是 Mac 上的文件路径，内容不进虚拟机。 */
export interface K8sEnv {
  id: string;
  name: string;
  kubeconfig: string;
  /** 空字符串表示用 kubeconfig 里的当前 context。 */
  context: string;
  /** 空字符串表示按项目的部署清单。 */
  namespace: string;
  /** 项目运行配置，例如 Spring 的 prod。 */
  profile: string;
  /** 个别项目用别的 profile 时按项目目录记住。 */
  projectProfiles: Record<string, string>;
  /** 环境类型：测试、预发、生产。同一类型可以有多套配置。 */
  stage: string;
}

/** 添加 k8s 配置时可选的环境类型，部署列表也按这个顺序。生产和线上是同一类。 */
export const K8S_STAGES = ["测试", "预发", "生产"] as const;
export type K8sStage = (typeof K8S_STAGES)[number];

export const isK8sStage = (value: string): value is K8sStage => (K8S_STAGES as readonly string[]).includes(value);

/** 旧配置里的“线上”当作生产。 */
function stageAlias(value: string): string {
  return value === "线上" ? "生产" : value;
}

/** 旧配置没有环境类型时，名称正好是类型就用名称，否则当作测试。 */
export function k8sStageOf(env: { name: string; stage?: string }): K8sStage {
  if (env.stage) {
    const stage = stageAlias(env.stage);
    if (isK8sStage(stage)) return stage;
  }
  const named = stageAlias(env.name);
  if (isK8sStage(named)) return named;
  return "测试";
}

/** 部署和设置列表：先按环境类型，再按名称。 */
export function listedK8sEnvs(envs: readonly K8sEnv[]): K8sEnv[] {
  const order = Object.fromEntries(K8S_STAGES.map((stage, index) => [stage, index]));
  return [...envs].sort((a, b) => (order[k8sStageOf(a)] ?? 99) - (order[k8sStageOf(b)] ?? 99) || a.name.localeCompare(b.name, "zh"));
}

/** 真机部署时每个目标选中的设备编号。 */
export type DeviceSerials = Partial<Record<DeviceAction, string[]>>;

/** 设备编号会进提示词和命令行参数。 */
export const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$/;

/** 部署对话框里的选择：服务端部署带环境和 profile，设备部署带这次选的全部目标和真机。 */
export interface DeployTarget {
  envId?: string;
  profile?: string;
  devices?: DeviceAction[];
  serials?: DeviceSerials;
  /** 应用所在的子目录；项目目录本身不填。 */
  app?: string;
}

/** 应用子目录会进提示词和脚本路径：只认项目内的相对路径，不带引号、反斜杠和控制字符。 */
export function isAppDir(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 200 &&
    !value.startsWith("-") &&
    !/[\u0000-\u001f'"`$\\]/.test(value) &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

/** 只留下真机目标里格式正确的设备编号。 */
export function cleanSerials(value: DeviceSerials | undefined): DeviceSerials {
  const result: DeviceSerials = {};
  for (const action of ["deploy-android", "deploy-ios"] as const) {
    const list = value?.[action];
    const ids = Array.isArray(list) ? [...new Set(list.filter((id) => typeof id === "string" && DEVICE_ID.test(id)))] : [];
    if (ids.length) result[action] = ids;
  }
  return result;
}

export const ENV_NAME = /^[^\u0000-\u001f]{1,40}$/;
export const KUBE_CONTEXT = /^([A-Za-z0-9][\w.:@/-]{0,200})?$/;
export const KUBE_NAMESPACE = /^([a-z0-9][a-z0-9-]{0,62})?$/;
export const APP_PROFILE = /^([A-Za-z0-9][\w.,-]{0,80})?$/;

/** 用户改过的提示词；没有的动作用内置默认值。 */
export type QuickPrompts = Partial<Record<QuickAction, string>>;
export const PROMPT_MAX = 8000;

/** 提示词是命令行参数，也会发进终端：不能以 - 开头，不能带控制字符。 */
export function promptError(text: string): string {
  if (text.length > PROMPT_MAX) return `提示词最多 ${PROMPT_MAX} 个字符`;
  if (text.trimStart().startsWith("-")) return "提示词不能以 - 开头";
  return /[\u0000-\u0008\u000b-\u001f\u007f]/.test(text) ? "提示词不能包含控制字符" : "";
}

/** 会话仍按这几类复用；工具和模型共用一项设置。各部署目标算同一类。 */
export type QuickTask = "commit" | "resolve" | "start" | "deploy";

export const QUICK_TASKS: [QuickTask, string][] = [
  ["commit", "提交和推送"],
  ["resolve", "处理冲突"],
  ["start", "启动服务"],
  ["deploy", "部署"],
];

export interface QuickTaskSetting {
  agent: Agent;
  /** 空字符串表示用工具自己的默认模型。 */
  model: string;
}

/** 各工具的低档模型：设置里换工具时填入，额度用完换工具接手时也用它。 */
export const LOW_MODEL: Record<Agent, string> = { claude: "haiku", codex: "gpt-6-luna", cursor: "composer-2.5" };

/** 模型名直接进命令行参数，不能以 - 开头，也不能带空白。 */
export const MODEL_NAME = /^([A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99})?$/;

export function defaultQuickTask(): QuickTaskSetting {
  return { agent: "codex", model: LOW_MODEL.codex };
}

/** 读配置时兼容旧的按任务分开的写法，优先用启动服务那一项。 */
export function normalizeQuickTask(saved: unknown): QuickTaskSetting {
  const fallback = defaultQuickTask();
  if (!saved || typeof saved !== "object") return fallback;
  const value = saved as Record<string, unknown>;
  const pick = (item: unknown): QuickTaskSetting | undefined => {
    if (!item || typeof item !== "object") return undefined;
    const setting = item as Partial<QuickTaskSetting>;
    if (typeof setting.agent !== "string") return undefined;
    return { agent: setting.agent as Agent, model: typeof setting.model === "string" ? setting.model : "" };
  };
  return pick(value) ?? pick(value.start) ?? pick(value.commit) ?? pick(value.resolve) ?? pick(value.deploy) ?? fallback;
}

/** 免确认参数。续接时 guest/run.ts 会保留它们。`=` 写法避免 --allowedTools 把提示词当成工具名吞掉。 */
const PERMISSION_FLAGS: Record<Agent, string[]> = {
  claude: ["--allowedTools=Bash,Read,Grep,Glob,Write,Edit"],
  codex: ["--dangerously-bypass-approvals-and-sandbox"],
  cursor: ["--always-approve", "--sandbox", "off"],
};

/** 每个动作固定复用的脚本，相对项目目录；子目录里的应用各用各的。 */
export function scriptPath(action: QuickAction, app = ""): string {
  return `.cagemate/scripts/${app ? `${app}/` : ""}${action}.sh`;
}

/** 命令行里带空格的路径加引号。 */
const quoted = (file: string): string => (/\s/.test(file) ? `'${file}'` : file);

/** 会改动 git 仓库的任务：同一个项目里一次只跑一个，虚拟机里要带上提交身份。 */
export const GIT_TASKS: QuickTask[] = ["commit", "resolve"];

/** 配置的工具没有可用账号时，按这个顺序改配置。 */
const REPLACEMENT_AGENTS: Agent[] = ["codex", "claude", "cursor"];

/** 让设置里只出现可用的工具。返回改好的设置；不需要改或没有可用工具时返回 undefined。 */
export function repairQuickTask(setting: QuickTaskSetting, usable: (agent: Agent) => boolean): QuickTaskSetting | undefined {
  if (usable(setting.agent)) return undefined;
  const replacement = REPLACEMENT_AGENTS.find(usable);
  if (!replacement) return undefined;
  return { agent: replacement, model: LOW_MODEL[replacement] };
}

export function isQuickAction(value: unknown): value is QuickAction {
  return typeof value === "string" && Object.hasOwn(ACTION_TITLE, value);
}

export function isDeployAction(value: unknown): value is DeployAction {
  return (DEPLOY_ACTIONS as unknown[]).includes(value);
}

export function isDeviceAction(value: unknown): value is DeviceAction {
  return (DEVICE_ACTIONS as unknown[]).includes(value);
}

export function quickTaskOf(action: QuickAction): QuickTask {
  if (isDeployAction(action)) return "deploy";
  return action === "push" ? "commit" : action;
}

/** 内置任务用的模型。会话工具与配置一致时用配置的模型，否则用该工具的低档模型。 */
export const builtinModel = (agent: Agent, setting: QuickTaskSetting): string => (setting.agent === agent ? setting.model : LOW_MODEL[agent]);

/** 交给对话执行的内置任务：快捷操作或 MCP 安装，二选一。 */
export interface BuiltinTask {
  action?: QuickAction;
  target?: DeployTarget;
  /** 用户粘贴的 MCP 安装说明。 */
  mcpInstall?: string;
}

/** 守护进程按设置准备好的一次内置任务。 */
export interface PreparedTask {
  /** 这次操作的名称，例如“部署到 Mac”。 */
  label: string;
  prompt: string;
  model: string;
}

/** 界面和接口传来的内置任务只取认识的字段；没有时返回 undefined。 */
export function parseBuiltinTask(value: unknown): BuiltinTask | undefined {
  const input = (value ?? {}) as Record<string, unknown>;
  const mcpInstall = typeof input.mcpInstall === "string" ? input.mcpInstall : undefined;
  if (input.action === undefined || input.action === null) return mcpInstall === undefined ? undefined : { mcpInstall };
  if (!isQuickAction(input.action)) throw new Error("快捷操作无效");
  if (mcpInstall !== undefined) throw new Error("快捷操作和 MCP 安装不能同时进行");
  const target = (input.target && typeof input.target === "object" ? input.target : undefined) as Record<string, unknown> | undefined;
  return {
    action: input.action,
    ...(target
      ? {
          target: {
            envId: String(target.envId ?? ""),
            profile: String(target.profile ?? ""),
            devices: Array.isArray(target.devices) ? target.devices.filter(isDeviceAction) : undefined,
            serials: cleanSerials(target.serials as DeviceSerials | undefined),
            app: target.app ? String(target.app) : undefined,
          },
        }
      : {}),
  };
}

/** 终端里内置任务用的模型和免确认参数。 */
export function builtinFlags(agent: Agent, setting: QuickTaskSetting): string[] {
  const model = builtinModel(agent, setting);
  return [...(model ? ["--model", model] : []), ...PERMISSION_FLAGS[agent]];
}

/** 会话实际用的工具与配置一致时用配置的模型；额度用完换工具接手时用那个工具的低档模型。 */
export function actionFlags(_action: QuickAction, agent: Agent, setting: QuickTaskSetting): string[] {
  return builtinFlags(agent, setting);
}

/** 各动作通用的脚本约定。macSteps 表示脚本里可能有只能在本机做的步骤。 */
function scriptRules(action: QuickAction, macSteps: boolean, app = ""): string[] {
  const script = quoted(scriptPath(action, app));
  const macScript = quoted(scriptPath(action, app).replace(/\.sh$/, ".mac.sh"));
  return [
    `脚本优先：这个操作固定用项目目录下的 ${script} 完成。`,
    `- 脚本已存在就直接用 bash ${script} 执行，不要重新分析项目；执行成功时不要改脚本。`,
    "- 项目里只有旧的 .cagee 目录时，先把它改名为 .cagemate，并把脚本里引用的 .cagee 一起改掉。",
    "- 脚本不存在时，按下面的要求分析项目并写好脚本，再执行它。同时写入 .cagemate/.gitignore（内容为一行 *），让脚本不进 git。",
    "- 需要我处理时，脚本打印“需要处理：原因”后以退出码 2 结束。",
    "- 脚本报错或以退出码 2 结束时，按下面“遇到问题”处理后重跑脚本，直到任务完成。能自动处理的情况补进脚本，下次不再卡住；不要绕开脚本手工执行。",
    "- 脚本在虚拟机里运行，开头先切到项目目录，用 set -euo pipefail，自己检查结果，失败时返回非 0。",
    ...(macSteps ? [`- 只能在 Mac 上做的步骤写到 ${macScript}（带 #!/bin/bash 并 chmod +x），由主脚本用 mac ./${macScript} 调用。`] : []),
    "- 不要把密钥、密码、设备编号写死在脚本里，设备编号用参数传入。",
  ];
}

/** 解决冲突的做法，“处理冲突”和提交过程中遇到冲突时共用。 */
const CONFLICT_STEPS = [
  "看两边的提交记录和改动，理解各自意图后解决冲突，两边的功能都要保留。无法判断取舍时问我，不要随便丢掉一边。",
  "前端编译产物的冲突不要手工合并：先解决源码冲突，再用项目的构建命令重新编译生成。",
  "确认没有残留的冲突标记，相关代码编译通过。",
  "解决后 git add 冲突文件，再按进行中的操作收尾：merge 用 git commit --no-edit；rebase、cherry-pick、revert 用 GIT_EDITOR=true 加 --continue，直到结束；stash 恢复的冲突只 git add，不提交也不删除 stash。",
];

function commitPrompt(push: boolean, hostBuild: boolean): string {
  return [
    push ? "请提交当前项目的代码改动并推送到远程。这是我主动发起的请求，已经同意推送。" : "请提交当前项目的代码改动，不要推送。",
    ...scriptRules("commit", false),
    "- 已有脚本缺少下面要求的子命令时补上。",
    "脚本需要做到：",
    "- 不带参数时列出改动、每一个未跟踪的文件和未推送的提交（git status --untracked-files=all、git diff）。目录本身不是 git 仓库时，检查下一层子目录里的仓库并分别处理。",
    "- build <仓库>：用项目自己的构建命令编译前端界面；仓库里没有前端时直接成功返回。编译失败返回非 0。",
    "- commit <仓库> <提交信息文件> <文件...>：只暂存并提交指定的文件到当前分支，不要用 git add -A 或 git add -f。",
    ...(push && hostBuild ? ["- push <仓库>：执行 mac git push（推送凭据在我的 Mac 上），没有上游分支时用 mac git push -u origin <当前分支>，不要强制推送。", "- pull <仓库>：执行 mac git pull --no-rebase --no-edit，合并远程的新提交。"] : []),
    "- 不要 amend、rebase 或切换分支，不要用 --no-verify 跳过钩子。钩子或提交身份出错时打印原因并返回非 0。",
    "你需要做的：",
    "1. 运行脚本查看改动。有冲突或合并进行到一半时，先按下面的做法解决完，再继续提交：",
    ...CONFLICT_STEPS.map((step) => `   - ${step}`),
    "2. 改动涉及前端界面时，先运行脚本的 build。编译通过后才能提交，编译失败就解决到通过为止。",
    "3. 编译后重新查看改动，由你判断哪些不该进仓库：依赖目录、编译产物、缓存、日志、临时文件、IDE 和系统文件、本机配置、密钥、凭据和 .env。把其中还没被忽略的目录和文件写进仓库的 .gitignore，没有 .gitignore 就创建，改动过的 .gitignore 放进本次提交。",
    "4. 提交哪些文件以忽略规则为准，直接处理，不要问我：被忽略的一律不提交，不要用 git add -f。已经被 git 跟踪的文件照常提交，不要为它们改忽略规则或把它们移出仓库；其中的密钥文件有改动时跳过。项目一直提交编译产物时（看项目说明和 git 历史），这些产物不写进 .gitignore，编译产物和源码放在同一个提交里。",
    "5. 参照最近的 git log 风格写提交信息，说清楚改了什么和为什么，写到临时文件里，再用脚本提交。除了解决问题需要的修改和 .gitignore，不要改项目文件。",
    push
      ? "6. 提交后用脚本的 push 推送；没有改动但有未推送的提交时直接推送。远程有新提交导致推送被拒时，用脚本的 pull 合并，有冲突按第 1 步的做法解决，涉及前端时重新编译，再推送。最后汇报提交摘要、新增的忽略项、跳过的文件和推送结果。"
      : "6. 没有改动就直接说明。提交完成后列出提交摘要、新增的忽略项和跳过的文件，不要推送。",
    ...resolveRules("要丢弃改动、改写提交历史、强制推送或删除数据"),
    "项目代码导致编译或提交钩子失败时，做最小的修改让它通过，修改随本次提交一起提交，汇报里列出改了哪些文件和原因。提交身份没配置时沿用我 Mac 上的 git 配置，Mac 上也没有时问我。",
  ].join("\n");
}

function resolvePrompt(): string {
  return [
    "请处理当前项目的 git 冲突。这是我主动发起的请求。目录本身不是 git 仓库时，检查下一层子目录里的仓库。",
    "1. 用 git status 找出有冲突的文件和进行中的操作（merge、rebase、cherry-pick、revert，或 stash 恢复产生的冲突）。",
    ...CONFLICT_STEPS.map((step, index) => `${index + 2}. ${step}`),
    "6. 不要 abort、reset 或丢弃改动，不要跳过钩子，不要推送。最后说明每个冲突是怎么解决的。",
    ...resolveRules("两边的改动无法同时保留需要取舍，或要丢弃改动"),
  ].join("\n");
}

function startPrompt(hostBuild: boolean): string {
  return [
    "请启动当前项目的所有服务。这是我主动发起的启动请求。",
    ...scriptRules("start", hostBuild),
    "脚本需要做到：",
    "1. 写脚本前按项目的 CLAUDE.md、AGENTS.md、README 和构建文件找全要启动的东西：中间件（数据库、缓存、消息队列等）、后端服务、前端。",
    "2. 按依赖顺序启动：先中间件，再后端，后端端口或健康检查通过后再启动前端，前端的接口代理指向本次启动的后端。只有后端或只有前端的项目启动有的部分。",
    "3. 项目有多套运行 profile 时用本地开发那套（如 local、dev），不要连生产环境。",
    "4. 已经在运行的服务不要重复启动。端口被别的程序占用时用启动参数或环境变量换一个端口，前端代理跟着改，不要结束占用端口的程序。缺少依赖时按项目说明安装。",
    "5. 在虚拟机里还是在 Mac 上启动，遵循当前环境说明。虚拟机里的服务用 setsid nohup <命令> > <日志文件> 2>&1 < /dev/null & 放到后台，日志写到 ~/.cage/logs/ 下，不要写进项目目录。",
    "6. 启动后检查进程、端口和日志，任何一个服务没起来就打印它的名字和日志末尾，并返回非 0。",
    "7. 最后打印每个服务的状态、访问地址、日志位置和停止方法。虚拟机里的服务用虚拟机内的原始端口，不要换算成映射到 Mac 的端口。",
    ...resolveRules("要删除或清空数据（数据库、数据卷等），或结束不是本次启动的程序"),
    "项目代码导致启动失败时，做最小的修改让它通过，不要提交 git，汇报里列出改了哪些文件和原因。",
    "全部启动后向我汇报脚本打印的结果和解决过的问题。已有脚本打印的若是映射到 Mac 的端口，汇报时改回虚拟机内的原始端口。",
  ].join("\n");
}

/** 所有任务遇到问题都由 agent 解决；mustAsk 是除了要我动手之外仍须先问的事。 */
function resolveRules(mustAsk: string): string[] {
  return [
    "遇到问题：过程中的问题都由你解决，不要停下来，也不要让我手工处理。缺工具、SDK 或依赖就安装，本机默认版本不合用时换用合用的版本（如默认 JDK 缺组件就换完整的 JDK），环境、脚本和构建配置的问题直接修，一种办法不行就换一种。",
    `只有这些情况才问我：必须由我动手（连接或解锁设备、点信任或授权、登录账号、付费开通），或者${mustAsk}。问的时候说清原因和你建议的做法，我同意或处理好后接着做。`,
  ];
}

function envPrompt(app: string): string {
  const script = quoted(scriptPath("deploy-env", app));
  return [
    "请把当前项目部署到本次指定的 k8s 环境。这是我主动发起并确认过的部署请求。",
    ...scriptRules("deploy-env", true, app),
    `- 环境信息全部用参数传入：bash ${script} <环境名> <kubeconfig> <profile> <namespace> <context>，没指定的传 -，脚本里不写死任何环境的值。`,
    "脚本需要做到（每次都用当前代码重新构建）：",
    "1. kubeconfig 在 Mac 上，kubectl、镜像构建和推送都放在 .mac.sh 里执行。每条 kubectl 都带 --kubeconfig，指定了 context、namespace 时带上对应参数。不要复制 kubeconfig，不要打印它的内容。",
    "2. 按项目的部署清单（k8s 目录、Helm chart、kustomize、CI 配置）确定镜像仓库、工作负载和部署方式，用指定的 profile 构建和运行。",
    "3. 先编译（有前端时按这个 profile 构建），再构建镜像，用 git 提交号做标签，推送到项目配置的镜像仓库。",
    "4. 只更新项目已有的工作负载，然后用 kubectl rollout status 等待完成；失败时打印 pod 状态、事件和日志末尾。",
    ...resolveRules("要修改项目代码、删除或新建集群资源、改 Secret、回滚或改线上配置"),
    "完成后汇报镜像标签、目标环境和工作负载状态。",
  ].join("\n");
}

const DEPLOY_STEPS: Record<DeviceAction, string[]> = {
  "deploy-mac": [
    "目标是我的这台 Mac。按项目类型处理：",
    "- macOS 应用：项目有自带的构建、安装脚本或说明时按它执行，输入法、扩展等装到各自规定的目录；否则打出安装包或 .app，装到 /Applications 并打开。同名应用正在运行时先用 osascript 让它正常退出再覆盖，不要强杀。安装需要管理员密码时弹系统密码框让我输入。",
    "- 服务端或网页项目：构建后在 Mac 上后台运行（用 nohup 并重定向输出），之前由脚本启动的进程先停掉，确认端口可访问。",
    "- 命令行工具：按项目说明安装到本机。",
    "复制到 /Applications、打开应用等虚拟机里做不到的步骤放到 .mac.sh 里。",
  ],
  "deploy-android": [
    "目标是连接在 Mac 上的 Android 真机。",
    "1. 脚本第一个参数是设备编号（adb 序列号），已有脚本不支持时补上。执行 adb devices 确认这台设备已连接且状态为 device；状态是 offline 时重启 adb 服务再试，没连接或未授权时按“需要处理”结束。没传参数时只有一台真机（忽略 emulator- 开头的）就用它，否则按“需要处理”结束。",
    "2. 构建可安装的包（默认 debug），用 adb -s <设备> install -r 安装，然后启动应用。",
    "3. 应用要访问虚拟机里的服务时，按环境说明配置 adb reverse。",
  ],
  "deploy-android-emulator": [
    "目标是 Mac 上的 Android 模拟器，不要装到真机。",
    "1. 执行 adb devices，已有运行中的模拟器（emulator- 开头）就用它；有多个而参数没指定时用第一个。",
    "2. 没有运行中的就用 emulator -list-avds 查看并启动一个：启动命令放在 .mac.sh 里，用 nohup 后台启动并重定向输出。一个模拟器定义都没有时用 sdkmanager 和 avdmanager 下载系统镜像并创建一个。",
    "3. 等 adb -s <设备> shell getprop sys.boot_completed 返回 1，再构建（默认 debug），用 adb -s <设备> install -r 安装并启动应用。",
    "4. 应用要访问虚拟机里的服务时，按环境说明配置 adb reverse。",
    "5. 安装报 INSTALL_FAILED_INSUFFICIENT_STORAGE 时依次尝试：adb shell pm trim-caches 999G 并删掉 /data/local/tmp 里的安装包；卸载本项目应用的旧包后重装；换一个模拟器定义，或新建一个数据分区更大的。",
  ],
  "deploy-ios": [
    "目标是连接在 Mac 上的 iPhone / iPad 真机，不是模拟器。",
    "1. 脚本第一个参数是设备 UDID，已有脚本不支持时补上。执行 xcrun devicectl list devices 确认这台设备可用；不可用时按“需要处理”结束（提示我连接并解锁设备、开启开发者模式）。没传参数时只有一台真机就用它，否则按“需要处理”结束。",
    "2. 用 xcodebuild（Flutter 项目用 flutter）为该设备构建，用 xcrun devicectl device install app 安装，再启动应用。",
    "3. 签名或描述文件出错时先用 xcodebuild -allowProvisioningUpdates 配合已登录的开发账号解决；需要登录账号或选开发团队时按“需要处理”结束。",
  ],
  "deploy-ios-simulator": [
    "目标是 Mac 上的 iOS 模拟器，不要装到真机。",
    "1. 执行 xcrun simctl list devices available。已有启动中的模拟器就用它，有多个而参数没指定时用第一个；没有就选一台较新的 iPhone，用 xcrun simctl boot 启动。没有可用的模拟器运行环境时用 xcodebuild -downloadPlatform iOS 下载，没有模拟器设备时用 xcrun simctl create 创建。",
    "2. 在 .mac.sh 里执行 open -a Simulator，让模拟器窗口显示出来。",
    "3. 用 xcodebuild -destination 'id=<设备>'（Flutter 项目用 flutter）为模拟器构建，构建产物放项目目录内，再用 xcrun simctl install 和 xcrun simctl launch 安装启动。",
  ],
};

/** 各设备目标上仍须先问的删除操作；模拟器是测试环境，放得更宽。 */
const DEPLOY_ASK: Record<DeviceAction, string> = {
  "deploy-mac": "要删除这台 Mac 上已有的应用或数据",
  "deploy-android": "要卸载手机上的应用或清除数据（包括本应用的旧包）",
  "deploy-android-emulator": "要卸载模拟器上的其他应用或抹掉整个模拟器（清缓存、重装本应用、新建模拟器不用问）",
  "deploy-ios": "要卸载手机上的应用或清除数据（包括本应用的旧包）",
  "deploy-ios-simulator": "要卸载模拟器上的其他应用或抹掉整个模拟器（清缓存、重装本应用、新建模拟器不用问）",
};

function devicePrompt(action: DeviceAction, app: string): string {
  return [
    `请把当前项目${ACTION_TITLE[action]}。这是我主动发起的部署请求，不涉及任何远程服务器或线上环境。`,
    ...scriptRules(action, true, app),
    "脚本需要做到（每次执行都用当前代码重新构建）：",
    ...DEPLOY_STEPS[action],
    "写脚本前先按项目的 CLAUDE.md、AGENTS.md、README 和构建文件确认构建与安装方式；跨平台项目缺这个平台的原生工程时，用框架自带的命令生成（如 flutter create、expo prebuild、cap add、tauri android init）；项目里没有能打出这个平台包的工程时直接说明，不要改造项目，也不用写脚本。",
    "编译、打包和安装都在 Mac 上执行。耗时长的命令设置足够的超时，或放后台后查看日志。",
    ...resolveRules(DEPLOY_ASK[action]),
    "项目代码导致编译、安装或启动失败时，做最小的修改让它通过，不要提交 git，汇报里列出改了哪些文件和原因。",
    "完成后汇报安装包位置、部署目标和运行状态。",
  ].join("\n");
}

export function defaultPrompt(action: QuickAction, hostBuild: boolean, app = ""): string {
  if (action === "deploy-env") return envPrompt(app);
  if (isDeployAction(action)) return devicePrompt(action, app);
  if (action === "resolve") return resolvePrompt();
  return action === "start" ? startPrompt(hostBuild) : commitPrompt(action === "push", hostBuild);
}

export interface PromptOptions {
  prompts?: QuickPrompts;
  /** 部署到服务端时的目标环境。 */
  target?: { env: K8sEnv; profile: string };
  /** 设备部署时这次选的全部目标和真机。 */
  devices?: DeviceAction[];
  serials?: DeviceSerials;
  /** 部署的应用所在子目录。 */
  app?: string;
}

/** 目标环境接在提示词后面，用户改提示词时不用写占位符。 */
function targetLines({ env, profile }: NonNullable<PromptOptions["target"]>): string[] {
  return [
    "本次目标环境：",
    `环境名：${env.name}`,
    `环境类型：${k8sStageOf(env)}`,
    `kubeconfig：${env.kubeconfig}`,
    `context 和 namespace 用 kubeconfig 与项目部署清单里的当前值。`,
    `profile：${profile || "未指定，项目有多套 profile 时先问我用哪套"}`,
  ];
}

export function actionPrompt(action: QuickAction, hostBuild: boolean, options: PromptOptions = {}): string {
  const { devices = [], serials = {}, target, app = "" } = options;
  const promptOf = (item: QuickAction) => {
    const text = options.prompts?.[item]?.trim() || defaultPrompt(item, hostBuild, app);
    const ids = isDeviceAction(item) ? serials[item] : undefined;
    return ids?.length ? `${text}\n本次选中的真机：${ids.join("、")}。每台各执行一次 bash ${quoted(scriptPath(item, app))} <设备编号>。` : text;
  };
  // 用户改过的提示词里没有应用信息，所以接在最后。
  const tail = app && isDeployAction(action) ? [`本次应用：项目子目录 ${quoted(app)}。只构建和部署这个应用，构建命令在该目录下执行，脚本仍放在项目目录的 .cagemate 里。`] : [];
  if (isDeviceAction(action) && devices.length > 1) {
    return [
      `本次要部署到 ${devices.length} 个目标：${devices.map((item) => ACTION_TITLE[item]).join("、")}。按顺序逐个完成下面各目标的要求；某个目标要等我处理时记下原因，先做下一个，最后汇总每个目标的结果。`,
      ...devices.flatMap((item, index) => [`【目标 ${index + 1}：${ACTION_TITLE[item]}】`, promptOf(item)]),
      ...tail,
    ].join("\n");
  }
  return [promptOf(action), ...(action === "deploy-env" && target ? targetLines(target) : []), ...tail].join("\n");
}

/** 发进已打开会话的单行指令。同一会话里可能换了目标（部署目标、是否推送），所以带上完整要求。 */
export function followUpInput(action: QuickAction, hostBuild: boolean, options: PromptOptions = {}): string {
  return actionPrompt(action, hostBuild, options).replace(/\s*\n\s*/g, " ").replace(/\t/g, " ");
}

/** 一次快捷操作的名称：带上这次选的部署目标。 */
export function taskLabel(action: QuickAction, options: PromptOptions = {}): string {
  const { devices = [], target, app } = options;
  const name = isDeviceAction(action) && devices.length > 1 ? devices.map((item) => ACTION_TITLE[item]).join("、") : ACTION_TITLE[action];
  return [action === "deploy-env" && target ? `${name}：${target.env.name}` : name, ...(app && isDeployAction(action) ? [app] : [])].join(" · ");
}

/** 快捷会话的标题。同一会话里目标会变，标题用任务名。 */
export function sessionTitle(action: QuickAction): string {
  return action === "start" ? ACTION_TITLE.start : QUICK_TASKS.find(([task]) => task === quickTaskOf(action))![1];
}
