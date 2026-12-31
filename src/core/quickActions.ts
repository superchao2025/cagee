// 项目行上的快捷按钮：内置指令，在普通会话里执行，工具和模型在设置里配置。界面和守护进程共用，不依赖 Node。
import type { Agent } from "./gateway/policy";

export type DeployAction = "deploy-mac" | "deploy-android" | "deploy-android-emulator" | "deploy-ios" | "deploy-ios-simulator";
export type QuickAction = "commit" | "start" | DeployAction;

export const ACTION_TITLE: Record<QuickAction, string> = {
  commit: "提交代码",
  start: "启动所有服务",
  "deploy-mac": "部署到 Mac",
  "deploy-android": "部署到 Android 真机",
  "deploy-android-emulator": "部署到 Android 模拟器",
  "deploy-ios": "部署到 iOS 真机",
  "deploy-ios-simulator": "部署到 iOS 模拟器",
};

/** “部署到”菜单里的顺序。 */
export const DEPLOY_ACTIONS: DeployAction[] = ["deploy-mac", "deploy-android", "deploy-android-emulator", "deploy-ios", "deploy-ios-simulator"];

/** 设置里按这几类分别选工具和模型；各部署目标共用一项。 */
export type QuickTask = "commit" | "start" | "deploy";

export const QUICK_TASKS: [QuickTask, string][] = [
  ["commit", "提交代码"],
  ["start", "启动所有服务"],
  ["deploy", "部署"],
];

export interface QuickTaskSetting {
  agent: Agent;
  /** 空字符串表示用工具自己的默认模型。 */
  model: string;
}

export type QuickTaskSettings = Record<QuickTask, QuickTaskSetting>;

/** 各工具的低档模型：设置里换工具时填入，额度用完换工具接手时也用它。 */
export const LOW_MODEL: Record<Agent, string> = { claude: "haiku", codex: "gpt-6-luna", cursor: "composer-2.5" };

/** 模型名直接进命令行参数，不能以 - 开头，也不能带空白。 */
export const MODEL_NAME = /^([A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99})?$/;

export function defaultQuickTasks(): QuickTaskSettings {
  const setting = (): QuickTaskSetting => ({ agent: "codex", model: LOW_MODEL.codex });
  return { commit: setting(), start: setting(), deploy: setting() };
}

/** 免确认参数。续接时 guest/run.ts 会保留它们。`=` 写法避免 --allowedTools 把提示词当成工具名吞掉。 */
const PERMISSION_FLAGS: Record<Agent, string[]> = {
  claude: ["--allowedTools=Bash,Read,Grep,Glob,Write,Edit"],
  codex: ["--dangerously-bypass-approvals-and-sandbox"],
  cursor: ["--force", "--sandbox", "disabled"],
};

/** 每个动作固定复用的脚本，相对项目目录。 */
export function scriptPath(action: QuickAction): string {
  return `.cagee/scripts/${action}.sh`;
}

/** 提交、启动会话还开着且空闲时再次点击，确认后发给它的话。终端里输入，必须是单行。 */
export const ACTION_AGAIN: Record<Exclude<QuickAction, DeployAction>, string> = {
  commit: `再执行一次提交代码：用 ${scriptPath("commit")} 查看当前改动并按之前的要求提交（没有脚本就先写好），脚本报错才检查并修改脚本，提交后再问我是否推送。`,
  start: `再启动一次所有服务：直接执行 bash ${scriptPath("start")}（没有脚本就先写好），已经在运行的服务不要重复启动，脚本报错才检查代码并修改脚本，完成后汇报结果。`,
};

/** 配置的工具在这台机器上不可用（没安装、没登录等）时按这个顺序换一个。 */
const FALLBACK_AGENTS: Agent[] = ["codex", "claude", "cursor"];

export function resolveQuickAgent(configured: Agent, usable: (agent: Agent) => boolean): Agent | undefined {
  return [configured, ...FALLBACK_AGENTS].find(usable);
}

export function isQuickAction(value: unknown): value is QuickAction {
  return typeof value === "string" && Object.hasOwn(ACTION_TITLE, value);
}

export function isDeployAction(value: unknown): value is DeployAction {
  return (DEPLOY_ACTIONS as unknown[]).includes(value);
}

export function quickTaskOf(action: QuickAction): QuickTask {
  return isDeployAction(action) ? "deploy" : action;
}

/** 会话实际用的工具与配置一致时用配置的模型；换工具接手时用那个工具的低档模型。 */
export function actionFlags(action: QuickAction, agent: Agent, settings: QuickTaskSettings): string[] {
  const setting = settings[quickTaskOf(action)];
  const model = setting.agent === agent ? setting.model : LOW_MODEL[agent];
  return [...(model ? ["--model", model] : []), ...PERMISSION_FLAGS[agent]];
}

/** 各动作通用的脚本约定。macSteps 表示脚本里可能有只能在本机做的步骤。 */
function scriptRules(action: QuickAction, macSteps: boolean): string[] {
  const script = scriptPath(action);
  const macScript = script.replace(/\.sh$/, ".mac.sh");
  return [
    `脚本优先：这个操作固定用项目目录下的 ${script} 完成。`,
    `- 脚本已存在就直接用 bash ${script} 执行，不要重新分析项目；执行成功时不要改脚本。`,
    "- 脚本不存在时，按下面的要求分析项目并写好脚本，再执行它。同时写入 .cagee/.gitignore（内容为一行 *），让脚本不进 git。",
    "- 脚本报错时，重新检查项目代码和配置，修改脚本后重跑，不要绕开脚本手工执行。改脚本解决不了（问题在项目代码或环境）时说明原因并停下。",
    "- 需要我处理时，脚本打印“需要处理：原因”后以退出码 2 结束；这时问我或等我处理好，再带参数重跑，不要改脚本。没有这行说明的失败都按脚本报错处理。",
    "- 脚本在虚拟机里运行，开头先切到项目目录，用 set -euo pipefail，自己检查结果，失败时返回非 0。",
    ...(macSteps ? [`- 只能在 Mac 上做的步骤写到 ${macScript}（带 #!/bin/bash 并 chmod +x），由主脚本用 mac ./${macScript} 调用。`] : []),
    "- 不要把密钥、密码、设备编号写死在脚本里，设备编号用参数传入。",
  ];
}

function commitPrompt(hostBuild: boolean): string {
  return [
    "请提交当前项目的代码改动。",
    ...scriptRules("commit", false),
    "脚本需要做到：",
    "- 不带参数时列出改动（git status、git diff）。目录本身不是 git 仓库时，检查下一层子目录里的仓库并分别处理。",
    "- commit <仓库> <提交信息文件> <文件...>：只暂存并提交指定的文件到当前分支，不要用 git add -A。",
    ...(hostBuild ? ["- push <仓库>：执行 mac git push（推送凭据在我的 Mac 上），不要强制推送。"] : []),
    "- 不要 amend、rebase 或切换分支，不要用 --no-verify 跳过钩子。钩子或提交身份出错时打印原因，按“需要处理”结束。",
    "你需要做的：",
    "1. 运行脚本查看改动，没有改动就直接说明。",
    "2. 不要提交密钥、凭据、.env、构建产物和依赖目录；发现可疑文件时跳过并列出来。",
    "3. 参照最近的 git log 风格写提交信息，说清楚改了什么和为什么，写到临时文件里，再用脚本提交。不要改项目代码。",
    "4. 提交完成后列出提交摘要，然后问我是否需要推送。在我明确同意之前绝对不要推送。",
    hostBuild
      ? "我同意后用脚本的 push 推送，脚本里没有 push 时先补上。"
      : "虚拟机里没有推送凭据。我同意推送时，告诉我在 Mac 的项目目录里执行 git push，或先在“设置 → 设备与 Docker”开启“在 Mac 上编译和安装”。",
  ].join("\n");
}

function startPrompt(hostBuild: boolean): string {
  return [
    "请启动当前项目的所有服务。这是我主动发起的启动请求。",
    ...scriptRules("start", hostBuild),
    "脚本需要做到：",
    "1. 按依赖顺序启动全部服务（后端、前端、依赖的中间件等）。写脚本前按项目的 CLAUDE.md、AGENTS.md、README 和构建文件找全。",
    "2. 已经在运行的服务不要重复启动。缺少依赖时先按项目说明安装。",
    "3. 在虚拟机里还是在 Mac 上启动，遵循当前环境说明。",
    "4. 虚拟机里的服务用 setsid nohup <命令> > <日志文件> 2>&1 < /dev/null & 放到后台，日志写到 ~/.cage/logs/ 下，不要写进项目目录。",
    "5. 启动后检查进程、端口和日志，确认真的起来了，没起来就返回非 0。",
    "6. 最后打印每个服务的状态、访问地址、日志位置和停止方法。",
    "执行完向我汇报这些结果。不要为了启动成功修改项目代码。",
  ].join("\n");
}

const DEPLOY_STEPS: Record<DeployAction, string[]> = {
  "deploy-mac": [
    "目标是我的这台 Mac。按项目类型处理：",
    "- macOS 应用：打出安装包或 .app，装到 /Applications 并打开。同名应用正在运行时按“需要处理”结束，不要直接结束它。",
    "- 服务端或网页项目：构建后在 Mac 上后台运行（用 nohup 并重定向输出），之前由脚本启动的进程先停掉，确认端口可访问。",
    "- 命令行工具：按项目说明安装到本机。",
    "复制到 /Applications、打开应用等虚拟机里做不到的步骤放到 .mac.sh 里。",
  ],
  "deploy-android": [
    "目标是连接在 Mac 上的 Android 真机。",
    "1. 先执行 adb devices，忽略模拟器（emulator- 开头）。没有真机（提示我连接手机并开启 USB 调试），或有多台而参数没指定时，按“需要处理”结束。",
    "2. 构建可安装的包（默认 debug），用 adb -s <设备> install -r 安装，然后启动应用。",
    "3. 应用要访问虚拟机里的服务时，按环境说明配置 adb reverse。",
  ],
  "deploy-android-emulator": [
    "目标是 Mac 上的 Android 模拟器，不要装到真机。",
    "1. 执行 adb devices，已有运行中的模拟器（emulator- 开头）就用它；有多个而参数没指定时，按“需要处理”结束。",
    "2. 没有运行中的就用 emulator -list-avds 查看并启动一个：启动命令放在 .mac.sh 里，用 nohup 后台启动并重定向输出。一个模拟器定义都没有时按“需要处理”结束，提示我先在 Android Studio 里创建。",
    "3. 等 adb -s <设备> shell getprop sys.boot_completed 返回 1，再构建（默认 debug），用 adb -s <设备> install -r 安装并启动应用。",
    "4. 应用要访问虚拟机里的服务时，按环境说明配置 adb reverse。",
  ],
  "deploy-ios": [
    "目标是连接在 Mac 上的 iPhone / iPad 真机，不是模拟器。",
    "1. 先执行 xcrun devicectl list devices。没有可用真机（提示我连接并解锁设备、开启开发者模式），或有多台而参数没指定时，按“需要处理”结束。",
    "2. 用 xcodebuild（Flutter 项目用 flutter）为该设备构建，用 xcrun devicectl device install app 安装，再启动应用。",
    "3. 签名或描述文件出错时按“需要处理”结束，说明原因和我需要做的操作，不要改项目的签名配置。",
  ],
  "deploy-ios-simulator": [
    "目标是 Mac 上的 iOS 模拟器，不要装到真机。",
    "1. 执行 xcrun simctl list devices available。已有启动中的模拟器就用它，有多个而参数没指定时按“需要处理”结束；没有就选一台较新的 iPhone，用 xcrun simctl boot 启动。没有可用的模拟器运行环境时按“需要处理”结束，提示我先在 Xcode 里下载。",
    "2. 在 .mac.sh 里执行 open -a Simulator，让模拟器窗口显示出来。",
    "3. 用 xcodebuild -destination 'id=<设备>'（Flutter 项目用 flutter）为模拟器构建，构建产物放项目目录内，再用 xcrun simctl install 和 xcrun simctl launch 安装启动。",
  ],
};

function deployPrompt(action: DeployAction): string {
  return [
    `请把当前项目${ACTION_TITLE[action]}。这是我主动发起的部署请求，不涉及任何远程服务器或线上环境。`,
    ...scriptRules(action, true),
    "脚本需要做到（每次执行都用当前代码重新构建）：",
    ...DEPLOY_STEPS[action],
    "写脚本前先按项目的 CLAUDE.md、AGENTS.md、README 和构建文件确认构建与安装方式；项目里没有适合这个目标的工程时直接说明，不要新建工程，也不用写脚本。",
    "编译、打包和安装都在 Mac 上执行。耗时长的命令设置足够的超时，或放后台后查看日志。",
    "不要为了部署成功修改项目代码，不要卸载设备或电脑上已有的应用、清除其数据；签名不一致等必须这样做时先问我。",
    "完成后汇报安装包位置、部署目标和运行状态。",
  ].join("\n");
}

export function actionPrompt(action: QuickAction, hostBuild: boolean): string {
  if (isDeployAction(action)) return deployPrompt(action);
  return action === "commit" ? commitPrompt(hostBuild) : startPrompt(hostBuild);
}

/** 发进已打开会话的单行指令。各部署目标共用一个会话，目标可能换了，所以带上完整要求。 */
export function followUpInput(action: QuickAction, hostBuild: boolean): string {
  return isDeployAction(action) ? deployPrompt(action).replace(/\n/g, " ") : ACTION_AGAIN[action];
}

/** 快捷会话的标题。部署目标会变，标题不带目标。 */
export function sessionTitle(action: QuickAction): string {
  return isDeployAction(action) ? "部署" : ACTION_TITLE[action];
}
