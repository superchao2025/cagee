// 环境 agent 的提示词和无界面启动参数。
import type { Agent } from "../gateway/policy";
import { CATALOG } from "./catalog";

export interface Target {
  name: string;
  /** 版本要求，例如 17、3.12、20+；空表示不限。 */
  version: string;
  purpose: string;
}

function catalogLines(): string {
  const groups = new Map<string, string[]>();
  for (const item of CATALOG) groups.set(item.group, [...(groups.get(item.group) ?? []), item.name]);
  return [...groups].map(([group, names]) => `- ${group}：${names.join("、")}`).join("\n");
}

/** target 为 null 时完整扫描，只查找不安装。 */
export function envPrompt(ticket: string, target: Target | null): string {
  const scope = target
    ? [
        `本次范围：只处理 ${target.name}${target.version ? `，版本要求 ${target.version}` : ""}${target.purpose ? `，用途：${target.purpose}` : ""}。`,
        "先查找。已经装好就直接登记。确实没有或版本不满足时才用 install，优先 Homebrew 或官方渠道。",
        "需要管理员权限或图形界面的安装（如 Xcode）不要尝试，记为 missing，并在最后写出用户手动安装的步骤。",
        "install 超时或中断时，原样重跑同一条命令即可接上。用户拒绝后不要换个方式重试。装好后确认路径再 save。",
      ]
    : ["本次范围：完整扫描下面全部名称。每个名称都要登记，找不到的写 \"status\":\"missing\"。扫描时不安装任何东西。", catalogLines()];
  return [
    "你是 Cagemate 的本机编译环境配置员。你在 Linux 虚拟机里，任务是找出用户 Mac 上可用的编译环境并登记。",
    "",
    "只执行以 `mac env` 开头的命令，一次一条，不要用管道、&&、重定向或命令替换：",
    `  mac env probe --ticket ${ticket} -- <命令> [参数]    在 Mac 上只读查找`,
    `  mac env save --ticket ${ticket} '<JSON>'             登记结果，Cagemate 会自己运行版本命令复核`,
    ...(target ? [`  mac env install --ticket ${ticket} --reason "原因" -- <命令> [参数]    用户确认后在 Mac 上安装`] : []),
    "",
    "probe 支持：env、which -a、ls、/usr/libexec/java_home -V、xcode-select -p、xcrun --find、xcrun --show-sdk-version、",
    "xcrun simctl list runtimes、brew list --versions、brew --prefix、sdkmanager --list_installed、rustup toolchain list、",
    "pyenv versions、rbenv versions、fnm list、asdf list、mise ls、<可执行文件> --version。路径里的 ~ 是 Mac 的家目录。",
    "",
    'JSON 格式：{"tools":[{"name":"jdk","path":"/绝对路径/bin/java","default":true},{"name":"android-sdk","path":"/Users/x/Library/Android/sdk"},{"name":"flutter","status":"missing"}]}',
    "path 填可执行文件的绝对路径，android-sdk 和 android-ndk 填目录。只有需要额外环境变量时才填 env。",
    "",
    ...scope,
    "",
    "查找时不要只看 PATH。检查 /opt/homebrew、/usr/local、版本管理器目录（~/.sdkman、~/.nvm、~/.fnm、~/.asdf、~/.local/share/mise、",
    "~/.pyenv、~/.rbenv、~/.rustup、~/.cargo/bin）、/Library/Java/JavaVirtualMachines、~/Library/Java/JavaVirtualMachines、",
    "/Applications/Android Studio.app/Contents/jbr/Contents/Home、/Applications 下的 Xcode、~/Library/Android/sdk。",
    "同一工具有多个版本时全部登记，默认使用的那个写 \"default\": true。save 报错的项按提示修正后单独重新提交。",
    "不要在虚拟机里安装任何东西，不要执行 mac env need，不要读写项目文件。",
  ].join("\n");
}

export function envAgentArgs(agent: Agent, prompt: string, model = ""): string[] {
  const flags = model ? ["--model", model] : [];
  if (agent === "claude") return ["-p", prompt, "--no-session-persistence", "--allowedTools", "Bash(mac env:*)", ...flags];
  // 虚拟机本身就是沙箱；工具自带的沙箱会拦住本机构建通道。
  if (agent === "cursor") return ["--trust", "--always-approve", "--sandbox", "off", ...flags, "-p", prompt];
  return ["exec", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", ...flags, prompt];
}
