import type { SendKey } from "./sendKey";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { readDocument, writeDocument } from "./db";
import { AGENTS, type Agent } from "./gateway/policy";
import { paths } from "./paths";
import {
  APP_PROFILE,
  defaultQuickTask,
  ENV_NAME,
  isQuickAction,
  isK8sStage,
  k8sStageOf,
  KUBE_CONTEXT,
  KUBE_NAMESPACE,
  MODEL_NAME,
  normalizeQuickTask,
  promptError,
  type K8sEnv,
  type QuickPrompts,
  type QuickTaskSetting,
} from "./quickActions";
import { syncProjectTree, validateProjectTree, type ProjectTreeNode } from "./projectGroups";

/** 配置在数据库里的文档名；版本号用来发现别处的修改。 */
export const CONFIG_DOCUMENT = "config";
/** 启动意图：用户上次是否要求虚拟机保持运行。 */
export const INTENT_DOCUMENT = "intent";

export type UpstreamConfig =
  | { mode: "system"; bindAddress?: string }
  | { mode: "proxy"; url: string }
  | { mode: "system-proxy" };

export interface ExitRule {
  mode: "static" | "dynamic";
  scope: "any" | "country" | "region" | "city";
  ip?: string;
  countryCode?: string;
  region?: string;
  city?: string;
}

export type SwitchMode = "ask" | "off";
/** 新建会话时可选的类型：both 为图文对话和终端会话，chat 只有图文对话。 */
export type SessionTypes = "both" | "chat";

/** 虚拟机浏览器语言固定为英文，不随出口国家变化。 */
export const BROWSER_LANGUAGE = "en-US";

export interface Config {
  upstream: UpstreamConfig;
  exitRule: ExitRule;
  autoTimezone: boolean;
  autoLanguage: boolean;
  timezone: string;
  locale: string;
  language: string;
  workspaces: string[];
  /** 侧栏项目分组，最多两层。只影响展示，不改变共享范围。 */
  projectTree: ProjectTreeNode[];
  /** 本机依赖缓存目录，挂进虚拟机供编译和类型检查，不作为项目。 */
  dependencies: string[];
  switchMode: SwitchMode;
  /** chat 时已有的终端会话转成对话，内置任务仍用终端。 */
  sessionTypes: SessionTypes;
  /** 对话输入框的发送键：enter 直接发送，modifier 要配合功能键。 */
  sendKey: SendKey;
  /** 追加到每个会话通用说明里的用户内容。 */
  sessionContext: string;
  /** 当前工具账号用完后，按这个顺序往后找接手的工具。 */
  handoffOrder: Agent[];
  /** 把虚拟机内监听的服务映射到本机回环地址。 */
  forwardPorts: boolean;
  vm: { cpus: number; memoryMiB: number; diskGiB: number; swapGiB: number };
  /** 虚拟机使用本机设备与 Docker。走专用通道，不经过检查网关，默认全部关闭。 */
  hostBridge: HostBridgeConfig;
  /** 查找和配置本机编译环境用哪个工具，在虚拟机里运行。 */
  envAgent: Agent;
  /** 环境 agent 使用的模型；空字符串表示用工具自己的默认模型。 */
  envModel: string;
  /** 项目行快捷按钮用哪个工具和模型。 */
  quickTasks: QuickTaskSetting;
  /** 用户改过的快捷操作提示词。 */
  quickPrompts: QuickPrompts;
  /** 可以部署到的 k8s 环境。 */
  k8sEnvs: K8sEnv[];
}

export interface HostBridgeConfig {
  /** Android 设备总开关。 */
  adb: boolean;
  /** 旧配置保留；开启 Android 设备后本机模拟器自动可用。 */
  emulators: boolean;
  /** 旧配置保留；开启 Android 设备后本机真机自动可用。 */
  devices: string[];
  ios: boolean;
  docker: boolean;
  /** 虚拟机里的 docker 命令默认连哪个引擎："host" 本机，"vm" 虚拟机内。 */
  dockerPrefer: "host" | "vm";
  /** 允许启停、exec、删除本机原有容器；关闭时只能查看状态和日志。 */
  dockerManage: boolean;
  /** 旧配置保留；开启 Docker 后现有容器端口自动接入。 */
  dockerServices: string[];
  /** 编译、打包、安装命令转到本机执行。构建脚本会以本机用户身份运行。 */
  hostBuild: boolean;
}

export function defaultHostBridge(): HostBridgeConfig {
  return { adb: false, emulators: true, devices: [], ios: false, docker: false, dockerPrefer: "host", dockerManage: false, dockerServices: [], hostBuild: false };
}

export const DEVICE_SERIAL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
export const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

function validateHostBridge(bridge: HostBridgeConfig): void {
  for (const key of ["adb", "emulators", "ios", "docker", "dockerManage", "hostBuild"] as const) {
    if (typeof bridge[key] !== "boolean") throw new Error(`设备与 Docker 开关无效：${key}`);
  }
  if (!["host", "vm"].includes(bridge.dockerPrefer)) throw new Error("优先使用的 Docker 必须是 host 或 vm");
  if (!Array.isArray(bridge.devices) || bridge.devices.some((item) => typeof item !== "string" || !DEVICE_SERIAL.test(item))) {
    throw new Error("设备序列号无效");
  }
  if (!Array.isArray(bridge.dockerServices) || bridge.dockerServices.some((item) => typeof item !== "string" || !CONTAINER_NAME.test(item))) {
    throw new Error("容器名称无效");
  }
}

export interface VmLimits {
  minCpus: number;
  maxCpus: number;
  minMemoryMiB: number;
  maxMemoryMiB: number;
  minDiskGiB: number;
  maxDiskGiB: number;
  minSwapGiB: number;
  maxSwapGiB: number;
}

export const DEFAULT_DISK_GIB = 50;
export const DEFAULT_SWAP_GIB = 16;
const DISK_RESERVE_GIB = 8;
const MAX_SWAP_GIB = 64;
const GIB = 1024 ** 3;

export const MEMORY_MIB_PER_GIB = 1024;

export function memoryMiBToGiB(memoryMiB: number): number {
  return memoryMiB / MEMORY_MIB_PER_GIB;
}

export function memoryGiBToMiB(memoryGiB: number): number {
  return memoryGiB * MEMORY_MIB_PER_GIB;
}

function currentDiskGiB(): number {
  try {
    const disk = path.join(paths.vm, "disk.raw");
    if (!fs.existsSync(disk)) return DEFAULT_DISK_GIB;
    return Math.max(DEFAULT_DISK_GIB, Math.ceil(fs.statSync(disk).size / GIB));
  } catch {
    return DEFAULT_DISK_GIB;
  }
}

function hostFreeGiB(): number {
  try {
    fs.mkdirSync(paths.home, { recursive: true });
    const stat = fs.statfsSync(paths.home);
    return Math.max(0, Math.floor((stat.bavail * stat.bsize) / GIB));
  } catch {
    return 100;
  }
}

/** 虚拟机 CPU / 内存 / 磁盘 / 交换区可配范围。磁盘只能扩大，上限为本机剩余空间。 */
export function vmLimits(
  hostCpus = os.cpus().length,
  hostMemoryMiB = Math.floor(os.totalmem() / 1024 / 1024),
  diskGiB = currentDiskGiB(),
): VmLimits {
  const minMemoryMiB = memoryGiBToMiB(2);
  const halfGiB = Math.floor(hostMemoryMiB / 2 / MEMORY_MIB_PER_GIB);
  const minDiskGiB = Math.max(DEFAULT_DISK_GIB, diskGiB);
  return {
    minCpus: 1,
    maxCpus: Math.max(1, hostCpus),
    minMemoryMiB,
    maxMemoryMiB: Math.max(minMemoryMiB, memoryGiBToMiB(halfGiB)),
    minDiskGiB,
    maxDiskGiB: Math.max(minDiskGiB, minDiskGiB + hostFreeGiB()),
    minSwapGiB: 0,
    maxSwapGiB: Math.max(0, Math.min(MAX_SWAP_GIB, minDiskGiB - DISK_RESERVE_GIB)),
  };
}

export function clampVmDiskGiB(diskGiB: number, limits = vmLimits()): number {
  const next = Number.isFinite(diskGiB) ? Math.round(diskGiB) : DEFAULT_DISK_GIB;
  return Math.min(limits.maxDiskGiB, Math.max(limits.minDiskGiB, next));
}

export function clampVmSwapGiB(swapGiB: number, limits = vmLimits()): number {
  const next = Number.isFinite(swapGiB) ? Math.round(swapGiB) : DEFAULT_SWAP_GIB;
  return Math.min(limits.maxSwapGiB, Math.max(limits.minSwapGiB, next));
}

/** 把已保存的内存收成范围内的整数 G，避免旧配置超出新上限后无法加载。 */
export function clampVmMemoryMiB(memoryMiB: number, limits = vmLimits()): number {
  const giB = Math.round(memoryMiB / MEMORY_MIB_PER_GIB);
  const minGiB = memoryMiBToGiB(limits.minMemoryMiB);
  const maxGiB = memoryMiBToGiB(limits.maxMemoryMiB);
  const next = Number.isFinite(giB) ? giB : minGiB;
  return memoryGiBToMiB(Math.min(maxGiB, Math.max(minGiB, next)));
}

export function defaultConfig(): Config {
  const limits = vmLimits();
  return {
    upstream: { mode: "system" },
    exitRule: { mode: "dynamic", scope: "country" },
    autoTimezone: true,
    autoLanguage: true,
    timezone: "Etc/UTC",
    locale: "en_US.UTF-8",
    language: BROWSER_LANGUAGE,
    workspaces: [],
    projectTree: [],
    dependencies: [],
    switchMode: "ask",
    sessionTypes: "both",
    sendKey: "enter",
    sessionContext: "",
    handoffOrder: ["claude", "codex", "cursor"],
    forwardPorts: true,
    vm: {
      cpus: Math.min(limits.maxCpus, Math.max(2, Math.min(6, Math.floor(os.cpus().length / 2)))),
      memoryMiB: clampVmMemoryMiB(Math.min(8192, Math.floor(os.totalmem() / 1024 / 1024 / 4)), limits),
      diskGiB: DEFAULT_DISK_GIB,
      swapGiB: DEFAULT_SWAP_GIB,
    },
    hostBridge: defaultHostBridge(),
    envAgent: "claude",
    envModel: "",
    quickTasks: defaultQuickTask(),
    quickPrompts: {},
    k8sEnvs: [],
  };
}

export function loadConfig(): Config {
  const base = defaultConfig();
  const saved = readDocument<Partial<Config>>(CONFIG_DOCUMENT, {});
  const savedMode = (saved as { switchMode?: string }).switchMode;
  const config: Config = {
    ...base,
    ...saved,
    vm: {
      ...base.vm,
      ...saved.vm,
      memoryMiB: clampVmMemoryMiB(saved.vm?.memoryMiB ?? base.vm.memoryMiB),
      diskGiB: clampVmDiskGiB(saved.vm?.diskGiB ?? base.vm.diskGiB),
      swapGiB: clampVmSwapGiB(
        saved.vm?.swapGiB ?? base.vm.swapGiB,
        vmLimits(undefined, undefined, clampVmDiskGiB(saved.vm?.diskGiB ?? base.vm.diskGiB)),
      ),
    },
    exitRule: { ...base.exitRule, ...saved.exitRule },
    dependencies: saved.dependencies ?? base.dependencies,
    forwardPorts: saved.forwardPorts ?? base.forwardPorts,
    hostBridge: { ...base.hostBridge, ...saved.hostBridge },
    envModel: saved.envModel ?? base.envModel,
    quickTasks: normalizeQuickTask(saved.quickTasks ?? base.quickTasks),
    quickPrompts: saved.quickPrompts ?? base.quickPrompts,
    k8sEnvs: (saved.k8sEnvs ?? base.k8sEnvs).map((env) => ({ ...env, stage: k8sStageOf(env) })),
    handoffOrder: saved.handoffOrder ?? base.handoffOrder,
    // 旧配置的 auto 改为弹框确认。
    switchMode: savedMode === "off" ? "off" : "ask",
    language: BROWSER_LANGUAGE,
  };
  delete (config as { maxSwitchesPerHour?: number }).maxSwitchesPerHour;
  // 共享根目录已移除，只挂载项目目录本身。
  delete (config as { shareRoots?: string[] }).shareRoots;
  // 旧的“虚拟机内编译 Android”已移除。本机构建权限更大，不随旧开关自动开启。
  delete (config.hostBridge as { androidBuild?: boolean }).androidBuild;
  config.projectTree = normalizeProjectTree(saved.projectTree ?? config.projectTree, config.workspaces);
  validateConfig(config);
  return config;
}

export function saveConfig(config: Config): void {
  config.projectTree = normalizeProjectTree(config.projectTree, config.workspaces);
  validateConfig(config);
  writeDocument(CONFIG_DOCUMENT, config);
}

export function parseProxyUrl(raw: string): { protocol: "socks5" | "http"; host: string; port: number; username?: string; password?: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`代理地址无效：应形如 socks5://127.0.0.1:7890 或 http://127.0.0.1:7890`);
  }
  const scheme = url.protocol.replace(":", "");
  if (scheme !== "socks5" && scheme !== "socks5h" && scheme !== "http") {
    throw new Error(`不支持的代理协议 ${scheme}，仅支持 socks5 和 http`);
  }
  const port = Number(url.port || (scheme === "http" ? 80 : 1080));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("代理地址缺少主机或端口");
  }
  return {
    protocol: scheme === "http" ? "http" : "socks5",
    host,
    port,
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
  };
}

export function validateConfig(config: Config): void {
  if (config.upstream.mode === "proxy") parseProxyUrl(config.upstream.url);
  if (config.upstream.mode === "system" && config.upstream.bindAddress && !net.isIPv4(config.upstream.bindAddress)) {
    throw new Error("绑定地址必须是 IPv4 地址");
  }
  if (!["ask", "off"].includes(config.switchMode)) throw new Error("切换模式必须是 ask 或 off");
  if (!["both", "chat"].includes(config.sessionTypes)) throw new Error("会话类型必须是 both 或 chat");
  if (!["enter", "modifier"].includes(config.sendKey)) throw new Error("发送键必须是 enter 或 modifier");
  if (!Array.isArray(config.handoffOrder) || config.handoffOrder.length !== AGENTS.length || new Set(config.handoffOrder).size !== AGENTS.length || config.handoffOrder.some((agent) => !AGENTS.includes(agent))) {
    throw new Error("接力顺序必须包含 claude、codex、grok 且不重复");
  }
  if (!["static", "dynamic"].includes(config.exitRule.mode)) throw new Error("出口规则模式无效");
  if (!["any", "country", "region", "city"].includes(config.exitRule.scope)) throw new Error("出口规则范围无效");
  if (config.exitRule.ip && !net.isIPv4(config.exitRule.ip)) throw new Error("静态出口必须是 IPv4 地址");
  if (config.exitRule.countryCode) {
    const countryCode = config.exitRule.countryCode.toUpperCase();
    if (!/^[A-Z]{2}$/.test(countryCode)) throw new Error("国家应为两位代码，例如 JP");
    if (countryCode === "CN") throw new Error("不能锁定中国大陆");
    config.exitRule.countryCode = countryCode;
  }
  if (!/^[A-Za-z0-9_+\-/]+$/.test(config.timezone)) throw new Error("时区无效");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: config.timezone });
  } catch {
    throw new Error(`时区无效：${config.timezone}`);
  }
  if (!/^[a-z]{2,3}_[A-Z]{2}\.UTF-8$/.test(config.locale)) throw new Error("locale 应形如 en_US.UTF-8");
  if (config.language !== BROWSER_LANGUAGE) throw new Error("浏览器语言必须是 en-US");
  if (typeof config.forwardPorts !== "boolean") throw new Error("端口映射开关无效");
  if (!Array.isArray(config.workspaces)) throw new Error("项目目录列表无效");
  config.projectTree = validateProjectTree(config.projectTree, config.workspaces);
  if (typeof config.sessionContext !== "string" || config.sessionContext.length > 20_000) throw new Error("会话通用说明最多 20000 个字符");
  validateHostBridge(config.hostBridge);
  if (!AGENTS.includes(config.envAgent)) throw new Error("编译环境工具必须是 claude、codex 或 grok");
  if (typeof config.envModel !== "string" || !MODEL_NAME.test(config.envModel)) throw new Error("编译环境模型名无效");
  const quick = config.quickTasks;
  if (!quick || !AGENTS.includes(quick.agent)) throw new Error("快捷任务的工具必须是 claude、codex 或 grok");
  if (typeof quick.model !== "string" || !MODEL_NAME.test(quick.model)) throw new Error("快捷任务的模型名无效");
  for (const [action, text] of Object.entries(config.quickPrompts)) {
    if (!isQuickAction(action) || typeof text !== "string") throw new Error("快捷操作提示词无效");
    if (promptError(text)) throw new Error(promptError(text));
  }
  validateK8sEnvs(config.k8sEnvs);
  const limits = vmLimits();
  if (!Number.isInteger(config.vm.cpus) || config.vm.cpus < limits.minCpus || config.vm.cpus > limits.maxCpus) {
    throw new Error(`虚拟机 CPU 应为 ${limits.minCpus} 到 ${limits.maxCpus} 的整数`);
  }
  const memoryGiB = memoryMiBToGiB(config.vm.memoryMiB);
  if (!Number.isInteger(memoryGiB) || config.vm.memoryMiB < limits.minMemoryMiB || config.vm.memoryMiB > limits.maxMemoryMiB) {
    throw new Error(`虚拟机内存应为 ${memoryMiBToGiB(limits.minMemoryMiB)} 到 ${memoryMiBToGiB(limits.maxMemoryMiB)} G 的整数`);
  }
  const diskLimits = vmLimits(undefined, undefined, Math.max(limits.minDiskGiB, config.vm.diskGiB));
  if (!Number.isInteger(config.vm.diskGiB) || config.vm.diskGiB < limits.minDiskGiB || config.vm.diskGiB > limits.maxDiskGiB) {
    throw new Error(`虚拟机硬盘应为 ${limits.minDiskGiB} 到 ${limits.maxDiskGiB} G 的整数，且只能扩大`);
  }
  if (!Number.isInteger(config.vm.swapGiB) || config.vm.swapGiB < diskLimits.minSwapGiB || config.vm.swapGiB > diskLimits.maxSwapGiB) {
    throw new Error(`虚拟机交换区应为 ${diskLimits.minSwapGiB} 到 ${diskLimits.maxSwapGiB} G 的整数`);
  }
}

function validateK8sEnvs(envs: K8sEnv[]): void {
  if (!Array.isArray(envs) || envs.length > 50) throw new Error("部署环境列表无效");
  const names = new Set<string>();
  for (const env of envs) {
    if (typeof env?.id !== "string" || !env.id) throw new Error("部署环境无效");
    if (typeof env.name !== "string" || !env.name.trim() || !ENV_NAME.test(env.name)) throw new Error("环境名称应为 1 到 40 个字符");
    if (names.has(env.name)) throw new Error(`已有同名环境：${env.name}`);
    names.add(env.name);
    if (typeof env.kubeconfig !== "string" || !path.isAbsolute(env.kubeconfig) || /[\u0000-\u001f]/.test(env.kubeconfig)) {
      throw new Error(`环境“${env.name}”的 kubeconfig 应为文件的完整路径`);
    }
    if (typeof env.context !== "string" || !KUBE_CONTEXT.test(env.context)) throw new Error(`环境“${env.name}”的 context 无效`);
    if (typeof env.namespace !== "string" || !KUBE_NAMESPACE.test(env.namespace)) throw new Error(`环境“${env.name}”的 namespace 无效`);
    if (env.stage && !isK8sStage(env.stage) && env.stage !== "线上") throw new Error(`环境“${env.name}”的类型只能是测试、预发或生产`);
    env.stage = k8sStageOf(env);
    const profiles = [env.profile, ...Object.values(env.projectProfiles ?? {})];
    if (!env.projectProfiles || profiles.some((item) => typeof item !== "string" || !APP_PROFILE.test(item))) {
      throw new Error(`环境“${env.name}”的 profile 无效`);
    }
  }
}

const contains = (parent: string, child: string) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

function assertSharePath(real: string): void {
  // 逗号会破坏 vfkit 参数，引号与反斜杠会破坏虚拟机内挂载脚本。
  if (/[,"'\\\n]/.test(real)) throw new Error("路径不能包含逗号、引号、反斜杠或换行");
  if (real.split(path.sep).some((part) => [".git", ".hg", ".svn"].includes(part))) throw new Error("不能共享版本库内部目录");
}

/** 依赖目录允许的 Library 子路径；整个 Library 仍禁止共享。 */
const DEPENDENCY_LIBRARY_SHARES = [
  ["Library", "Android", "sdk"],
  ["Library", "Java", "JavaVirtualMachines"],
];

/** 拒绝共享的宿主目录；返回解析软链后的真实路径。 */
export function checkWorkspace(dir: string, home = os.homedir(), appHome = paths.home): string {
  const real = fs.realpathSync(path.resolve(dir));
  if (!fs.statSync(real).isDirectory()) throw new Error(`${dir} 不是目录`);
  return checkWorkspacePath(real, home, appHome);
}

/** 同 checkWorkspace，但只看路径，目录可以还不存在。real 须是解析过软链的绝对路径。 */
export function checkWorkspacePath(real: string, home = os.homedir(), appHome = paths.home): string {
  const realHome = fs.realpathSync(home);
  if (contains(real, realHome)) throw new Error("不能共享家目录或包含家目录的上级目录");
  const sensitive = [".ssh", "Library", ".aws", ".gnupg", ".claude", ".claude-cage", ".cursor", ".grok", ".codex", ".config", ".kube", ".docker"].map(
    (name) => path.join(realHome, name),
  );
  sensitive.push(path.resolve(appHome));
  for (const item of sensitive) {
    if (contains(item, real) || contains(real, item)) throw new Error(`不能共享敏感目录：${item}`);
  }
  for (const system of ["/etc", "/private/etc", "/var", "/private/var/db", "/System", "/Library", "/usr", "/bin", "/sbin"]) {
    if (contains(system, real) && !real.startsWith("/private/var/folders/")) throw new Error(`不能共享系统目录：${system}`);
  }
  assertSharePath(real);
  return real;
}

/** 依赖缓存可比项目目录多开放少量 SDK 路径，其余规则与工作区相同。 */
export function checkDependency(dir: string, home = os.homedir(), appHome = paths.home): string {
  const real = fs.realpathSync(path.resolve(dir));
  if (!fs.statSync(real).isDirectory()) throw new Error(`${dir} 不是目录`);
  const realHome = fs.realpathSync(home);
  for (const parts of DEPENDENCY_LIBRARY_SHARES) {
    const allowed = path.join(realHome, ...parts);
    if (!fs.existsSync(allowed)) continue;
    const allowedReal = fs.realpathSync(allowed);
    if (contains(allowedReal, real)) {
      assertSharePath(real);
      return real;
    }
  }
  return checkWorkspace(dir, home, appHome);
}

/**
 * 保存共享列表：仍存在的目录做校验，已经删掉的旧目录保留原路径。
 * 新加入且不存在的目录仍按校验失败处理。
 */
export function resolveShareList(
  dirs: string[],
  previous: readonly string[],
  check: (dir: string) => string,
): string[] {
  const known = new Set(previous);
  return [
    ...new Set(
      dirs.map((dir) => {
        if (!fs.existsSync(dir) && known.has(dir)) return dir;
        return check(dir);
      }),
    ),
  ];
}

/** 实际要挂进虚拟机的依赖目录：开启本机编译时自动带上识别到的缓存，再加上手动添加的。 */
export function mountDependencies(config: Config, home = os.homedir()): string[] {
  const auto = config.hostBridge.hostBuild ? suggestedDependencies(home) : [];
  return [...new Set([...auto, ...(config.dependencies ?? [])])];
}

/** 本机已存在、适合自动挂载的缓存目录。固定清单，不含带账号密钥的配置目录。 */
export function suggestedDependencies(home = os.homedir()): string[] {
  const candidates = [
    path.join(home, ".m2", "repository"),
    path.join(home, ".gradle", "caches"),
    path.join(home, ".gradle", "wrapper"),
    path.join(home, ".gradle", "jdks"),
    path.join(home, ".npm"),
    path.join(home, ".pub-cache"),
    path.join(home, ".konan"),
    path.join(home, ".swiftpm"),
    path.join(home, "go", "pkg", "mod"),
    path.join(home, ".cargo", "registry"),
    path.join(home, "Library", "Android", "sdk"),
    path.join(home, "Library", "Java", "JavaVirtualMachines"),
  ];
  const found: string[] = [];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) found.push(checkDependency(dir, home));
    } catch {
      // 目录存在但不符合共享规则时跳过。
    }
  }
  return found;
}

export function workspaceFor(cwd: string, workspaces: string[]): string | undefined {
  const real = fs.realpathSync(cwd);
  return workspaces.find((root) => contains(root, real));
}

/** 取真实路径并去重，去掉已被其他目录包含的子目录，避免父子目录嵌套挂载。 */
export function outermostDirs(dirs: string[]): string[] {
  const reals: string[] = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    const real = fs.realpathSync(dir);
    if (!reals.includes(real)) reals.push(real);
  }
  return reals.filter((dir) => !reals.some((other) => other !== dir && contains(other, dir)));
}

/** 目录是否已被某个已挂载路径覆盖。 */
export function coveredBy(dir: string, mounts: string[]): boolean {
  return mounts.some((mount) => contains(mount, dir));
}

/** 把分组里的路径对齐到已解析的项目目录，再补上尚未入组的项目。 */
export function normalizeProjectTree(tree: unknown, workspaces: string[]): ProjectTreeNode[] {
  return syncProjectTree(remapProjectTreePaths(tree, workspaces), workspaces);
}

function remapProjectTreePaths(tree: unknown, workspaces: string[]): unknown {
  if (!Array.isArray(tree)) return tree;
  const match = (value: string): string => {
    if (workspaces.includes(value)) return value;
    try {
      if (!fs.existsSync(value)) return value;
      const real = fs.realpathSync(value);
      return workspaces.find((dir) => dir === real || (fs.existsSync(dir) && fs.realpathSync(dir) === real)) ?? value;
    } catch {
      return value;
    }
  };
  const walk = (nodes: unknown[]): unknown[] =>
    nodes.map((item) => {
      if (!item || typeof item !== "object") return item;
      const node = item as Record<string, unknown>;
      if (node.type === "project" && typeof node.path === "string") return { ...node, path: match(node.path) };
      if (node.type === "group") return { ...node, children: Array.isArray(node.children) ? walk(node.children) : node.children };
      return item;
    });
  return walk(tree);
}
