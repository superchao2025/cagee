// 给虚拟机里每个会话的通用说明：接入了哪些目录、各项目怎么编译安装、本机有哪些编译环境，以及用户自己补充的内容。
import fs from "node:fs";
import path from "node:path";
import { mountDependencies, type Config } from "./config";
import { paths } from "./paths";
import { available, hostDirs, loadRegistry, readyEntries, type Registry } from "./toolchain/registry";

/** 项目根目录往下找几层构建文件。 */
const MAX_DEPTH = 2;
const MAX_ENTRIES = 30;
const SKIP = new Set(["node_modules", "build", "target", "dist", "out", "vendor", "Pods", "DerivedData"]);

export interface BuildEntry {
  /** 相对项目根目录，根目录本身为 "."。 */
  dir: string;
  label: string;
  command: string;
}

const nodeCommand = (names: Set<string>) => (names.has("pnpm-lock.yaml") ? "mac pnpm" : names.has("yarn.lock") ? "mac yarn" : "mac npm");

const KINDS: { label: string; match(names: Set<string>): string | undefined }[] = [
  { label: "Gradle", match: (names) => (names.has("gradlew") ? "./gradlew" : undefined) },
  { label: "Maven", match: (names) => (names.has("pom.xml") ? (names.has("mvnw") ? "./mvnw" : "mvn") : undefined) },
  { label: "Flutter", match: (names) => (names.has("pubspec.yaml") ? "flutter" : undefined) },
  {
    label: "Xcode",
    match: (names) => ([...names].some((name) => !name.startsWith("_") && /\.(xcodeproj|xcworkspace)$/.test(name)) ? "xcodebuild" : undefined),
  },
  { label: "Node", match: (names) => (names.has("package.json") ? nodeCommand(names) : undefined) },
  { label: "Rust", match: (names) => (names.has("Cargo.toml") ? "mac cargo" : undefined) },
  { label: "Go", match: (names) => (names.has("go.mod") ? "mac go" : undefined) },
  { label: "Make", match: (names) => (names.has("Makefile") ? "mac make" : undefined) },
];

/** 按构建文件识别项目的编译方式；上级目录已经识别出的同类型不再重复列子目录。 */
export function detectBuilds(root: string): BuildEntry[] {
  const found: BuildEntry[] = [];
  const queue: { dir: string; depth: number; seen: Set<string> }[] = [{ dir: ".", depth: 0, seen: new Set() }];
  while (queue.length && found.length < MAX_ENTRIES) {
    const { dir, depth, seen } = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    const names = new Set(entries.map((entry) => entry.name));
    const matched = new Set(seen);
    for (const kind of KINDS) {
      const command = seen.has(kind.label) ? undefined : kind.match(names);
      if (!command) continue;
      matched.add(kind.label);
      found.push({ dir, label: kind.label, command });
    }
    if (depth >= MAX_DEPTH) continue;
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP.has(entry.name) || /\.(xcodeproj|xcworkspace)$/.test(entry.name)) continue;
      queue.push({ dir: path.posix.join(dir, entry.name), depth: depth + 1, seen: matched });
    }
  }
  return found.slice(0, MAX_ENTRIES);
}

function buildLinesByDir(entries: BuildEntry[], commands: boolean): string[] {
  const dirs = new Map<string, string[]>();
  for (const { dir, label, command } of entries) {
    const list = dirs.get(dir) ?? [];
    list.push(commands ? `${label}（${command}）` : label);
    dirs.set(dir, list);
  }
  return [...dirs].sort(([a], [b]) => a.localeCompare(b)).map(([dir, list]) => `  - ${dir === "." ? "根目录" : dir}：${list.join("、")}`);
}

function projectLines(config: Config): string[] {
  const { hostBuild } = config.hostBridge;
  const lines = config.workspaces.flatMap((dir) => [
    `- ${dir}`,
    ...buildLinesByDir(detectBuilds(dir), hostBuild),
  ]);
  return lines.length ? lines : ["- 还没有接入项目目录"];
}

function buildLines(config: Config): string[] {
  const { hostBuild, adb, ios } = config.hostBridge;
  if (!hostBuild) {
    return [
      "## 编译和安装",
      "",
      "没有开启“在 Mac 上编译和安装”，虚拟机里无法编译、打包 Android 或 iOS 应用。需要时请让用户在“设置 → 编译与部署”里开启，不要自行下载工具链。",
      ...(adb ? ["可以用 adb 操作 Mac 上的 Android 设备和模拟器。"] : []),
      ...(ios ? ["可以用 xcrun simctl 操作 Mac 上的 iOS 模拟器。"] : []),
    ];
  }
  return [
    "## 编译、打包、部署和安装",
    "",
    "- 全部在用户的 Mac 上执行。不要在虚拟机里安装 JDK、Android SDK、NDK、Rust、Node 等工具链，也不要建 Linux 版的构建缓存目录。",
    "- 直接运行即自动转到 Mac：./gradlew、./mvnw、gradle、mvn、adb、emulator、xcodebuild、xcrun、flutter、dart、pod、fastlane、swift。",
    "- 其他构建命令加 mac 前缀：mac npm run build、mac cargo build、mac go build、mac make、mac ./scripts/build.sh。安装依赖也加 mac，避免把 Linux 版原生模块装进共享目录。",
    "- 在 Mac 上启动构建好的应用或打开文件：直接运行 open dist/App.app，或 mac open <路径>，支持 -n、-R、-a、--args 等参数。直接用 open 打开网址时仍在虚拟机浏览器里打开。",
    "- 查看和结束 Mac 上的进程要加 mac 前缀：mac pgrep -fl <名称>、mac ps、mac pkill -f <名称>、mac kill <进程号>、mac killall <名称>。只结束本项目启动的应用，按完整路径或进程号指定，不要误伤其他程序。",
    "- 必须在项目目录内执行；产物和待安装的文件放在项目目录内，Mac 和虚拟机的 /tmp 不是同一个目录。",
    "- 装到 Android 设备：先用 adb devices 查看，多台时用 -s 指定；再用 ./gradlew installDebug 或 adb install -r <apk>。",
    "- 装到 iOS 真机：xcrun devicectl list devices 查设备，xcodebuild -destination 'id=<设备>' 编译，xcrun devicectl device install app --device <设备> <App.app> 安装。",
    "- 用 mac 启动的服务运行在 Mac 上，虚拟机里访问不到。",
  ];
}

/** 登记过的本机编译环境和两端共用的临时目录。 */
function toolchainLines(registry: Registry): string[] {
  const ready = registry.tools.filter(available);
  const missing = registry.tools.filter((item) => item.status === "missing").map((item) => item.name);
  const tmp = fs.existsSync(paths.tmp) ? fs.realpathSync(paths.tmp) : paths.tmp;
  const caches = hostDirs().filter((item) => item.path !== paths.tmp);
  return [
    "## 本机可用的编译环境",
    "",
    ...(ready.length
      ? [
          "下面是已经在 Mac 上复核过的环境，默认直接按用法使用：",
          ...ready.map((item) => {
            const several = readyEntries(ready, item.name).length > 1;
            return `- ${[item.name, item.version].filter(Boolean).join(" ")}${several && item.default ? "（默认）" : ""}：${item.usage}（${item.path}）`;
          }),
        ]
      : ["还没有登记过环境。"]),
    ...(missing.length ? [`Mac 上没有找到：${missing.join("、")}。`] : []),
    "",
    "- 清单里没有需要的环境或版本不对时，执行 mac env need <名称> [版本] [用途]。Cagemate 会在 Mac 上查找，确实没有则经用户确认后安装。命令超时就原样重跑。",
    `- 临时文件放 ${tmp}，虚拟机和 Mac 上是同一个目录。`,
    ...(caches.length ? [`- Mac 上的缓存目录：${caches.map((item) => `${item.label} ${item.path}`).join("；")}。`] : []),
  ];
}

export function sessionContext(config: Config, registry: Registry = loadRegistry()): string {
  const { docker, dockerPrefer, dockerManage } = config.hostBridge;
  const dependencies = mountDependencies(config);
  const existing = dockerManage
    ? "Mac 上原有的容器可以启停、exec 和删除（特权容器、挂载了 Docker 套接字或密钥目录的除外）；删除或改动数据前先向用户确认。"
    : "Mac 上原有的容器只能查看状态和日志。";
  const services = [
    ...(config.forwardPorts
      ? [
          "- 向用户展示虚拟机里服务的地址或端口时，优先使用虚拟机内的原始端口（如 http://127.0.0.1:3000/），不要自行换算。用户点击链接会在虚拟机浏览器里打开；按住 Ctrl 或 Command 点击时，Cagemate 会自动换成映射后的 Mac 端口再打开。",
          "- 只有用户明确要在 Mac 上直接输入的地址时，才给出映射后的端口：通常是“虚拟机端口 + 10000”（如 3000 对应 127.0.0.1:13000），被占用时会继续加 10000，实际端口可在 Cagemate 左侧栏底部网络状态的“端口映射”里查看。",
          "- 手机要访问虚拟机里的服务时用 adb reverse tcp:<设备端口> tcp:<虚拟机端口>。",
        ]
      : []),
    ...(!docker
      ? []
      : dockerPrefer === "vm"
        ? [
            "- docker 默认操作虚拟机里的 Docker 引擎（等同 docker-vm），容器随虚拟机运行，拉镜像经过检查网关，发布的端口按虚拟机里的服务访问。",
            `- 要操作 Mac 上的 Docker 用 docker-mac，子命令相同，只能挂载项目目录。${existing}`,
          ]
        : [`- docker 操作的是 Mac 上的 Docker（等同 docker-mac），只能挂载项目目录；运行中容器的端口在虚拟机里用 127.0.0.1:原端口访问。${existing}`]),
  ];
  const custom = config.sessionContext.trim();
  return [
    "# Cagemate 环境说明",
    "",
    "当前终端在 Cagemate 的 Linux 虚拟机里。项目目录与用户的 Mac 实时共享：同一份文件、同样的路径，改动立即在 Mac 上生效。",
    "",
    "## 会话名称",
    "",
    "给当前会话起一个简短的中文名称，概括用户这次要做的事。不要用英文，也不要用项目目录名或工具名。话题明显变化时可以更新。用户已经改过的名称保持不变。",
    "",
    "## 接入的项目目录",
    "",
    "下面是全部接入的目录和识别到的构建方式。具体做法以项目自己的说明（CLAUDE.md、AGENTS.md、README）为准；任务不需要时不要改其他项目。",
    "",
    ...projectLines(config),
    ...(dependencies.length ? ["", "## 映射进来的依赖缓存目录", "", "来自 Mac，用于查阅依赖源码：", ...dependencies.map((dir) => `- ${dir}`)] : []),
    "",
    ...buildLines(config),
    ...(config.hostBridge.hostBuild ? ["", ...toolchainLines(registry)] : []),
    ...(services.length ? ["", "## 服务与容器", "", ...services] : []),
    "",
    "## MCP 服务",
    "",
    "- MCP 服务由 Cagemate 统一管理。要安装时执行 cagemate-mcp add <名称> --url <地址>，本地命令型用 cagemate-mcp add <名称> -- npx -y <包名>；不要直接改各工具的配置文件。",
    "- 添加后处于“待启用”，请让用户到 Cagemate 设置的“MCP 服务”页启用。需要密钥时留空（环境变量写 --env 变量名），由用户在页面里填。",
    "- cagemate-mcp list 查看现有服务。cagemate-mcp update <名称> 修改已有服务，未写出的字段保持原值。cagemate-mcp remove <名称> 直接删除。",
    "- 公网远程服务经 Cagemate 代理，密钥和登录由 Cagemate 处理。不要在工具里自行授权（不要执行 mcp login 或 /mcp 授权）；提示未登录时，请用户到 Cagemate 设置的“MCP 服务”页点“登录”。",
    ...(custom ? ["", "## 用户的补充说明", "", custom] : []),
  ].join("\n");
}
