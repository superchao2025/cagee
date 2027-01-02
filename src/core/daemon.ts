// 编排层：虚拟机、网关、检查调度和会话分配。CLI 与界面都只通过控制接口调用它。
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import type http from "node:http";
import net from "node:net";
import path from "node:path";
import { AGENT_LABEL, crossArgs, exhausted } from "../guest/common";
import { configCommand } from "./agentConfig";
import { AccountStore, type Account, type UsageWindow } from "./accounts";
import { LIST_CODEX_THREADS, parseCodexSessionMeta, pickCodexThread, type CodexThreadMeta } from "./codexSessions";
import { evaluate, bindMissing, type Verdict } from "./checks/exitPolicy";
import { probeExitIp, sampleTarget } from "./checks/exitProbe";
import { lookupLocation } from "./checks/geo";
import { createProbeService } from "./checks/probeService";
import { failures, type Report } from "./checks/report";
import {
  checkTargets,
  runFullCheck,
  runRecheck,
  skippedTarget,
  type CheckContext,
  type ExitInfo,
  type Guest,
  type VmLayout,
} from "./checks/runner";
import type { SessionState } from "../guest/hook";
import {
  loadConfig,
  saveConfig,
  validateConfig,
  workspaceFor,
  checkWorkspace,
  checkDependency,
  mountDependencies,
  resolveShareList,
  normalizeProjectTree,
  coveredBy,
  suggestedDependencies,
  vmLimits,
  CONFIG_DOCUMENT,
  INTENT_DOCUMENT,
  type Config,
} from "./config";
import { CONFIG_CONFLICT } from "./configRevision";
import { documentRevision, readDocument, transaction, writeDocument } from "./db";
import { Gate, HOLD_MS } from "./gateway/gate";
import { probeableHostAddresses, watchHostNetwork } from "./gateway/hostnet";
import { AGENTS, agentSlug, isAgent, type Agent } from "./gateway/policy";
import { HostBridge, type BridgeInfo } from "./hostBridge";
import { hostEnv, resetHostEnv } from "./hostBridge/build";
import { listenGateway } from "./gateway/socks";
import { createDialer, gatewayDialer, type Dialer } from "./gateway/upstream";
import { gitIdentityEnv } from "./gitIdentity";
import type { ChatContext } from "./chatContext";
import { sameTool } from "./chatRewind";
import { deleteChatItems, loadChatItems, loadChatText, saveChatItems, saveChatTexts, truncateChatItems, type ChatEntry, type ChatOrigin } from "./chats";
import { convertible, exportScript, importTranscript, mergeChain, resumesNatively, type ChainMember, type ConvertResult, type Transcript } from "./chatImport";
import { SESSION_ID } from "../guest/purge";
import { KeyedLock } from "./keyedLock";
import { formatLogTime } from "./logTime";
import { MCP_PAYLOAD } from "../guest/mcp";
import {
  agentCommand,
  dismissRemove,
  findMcp,
  isProxied,
  loadMcp,
  maskMcp,
  MCP_DOCUMENT,
  MCP_INSTALL_TITLE,
  mcpInstallError,
  mcpInstallPrompt,
  mcpEntryOf,
  mcpPayload,
  mcpProxyKey,
  missingSecrets,
  readMcpInput,
  removeServer,
  saveServer,
  setServerEnabled,
  updateMcp,
  type AgentResult,
  type McpServer,
  type McpTool,
} from "./mcp";
import { McpOauth } from "./mcpOauth";
import { listenMcpProxy } from "./mcpProxy";
import { readFlatKubeconfig } from "./kubeconfig";
import { cleanTmp, ensureDirs, paths } from "./paths";
import { PortForwarder, type PortForwarderLike } from "./ports";
import {
  ACTION_TITLE,
  actionFlags,
  actionPrompt,
  builtinFlags,
  builtinModel,
  taskLabel,
  type BuiltinTask,
  type PreparedTask,
  cleanSerials,
  GENERAL_AGENT_DIR,
  GIT_TASKS,
  isDeployAction,
  isDeviceAction,
  isAppDir,
  isQuickAction,
  quickTaskOf,
  repairQuickTask,
  sessionTitle,
  APP_PROFILE,
  type DeployTarget,
  type PromptOptions,
  type QuickAction,
} from "./quickActions";
import { isSessionCli, SessionStore, type LimitWait, type SessionCli, type SessionRecord } from "./sessions";
import type { PurgeResult } from "../guest/purge";
import { envAgentArgs } from "./toolchain/prompt";
import { loadRegistry } from "./toolchain/registry";
import { EnvService, type EnvInfo } from "./toolchain/service";
import { components, PROBE_SHARE, VmManager, type Component, type InstallUpdate } from "./vm/manager";
import { requiredExtras, type Extra } from "./vm/bridgeGuest";
import { onSshFailure, quote, sshExec, type ExecOptions } from "./vm/ssh";
import { CHANNEL_REASON, decideRestart, probeSshChannel, type ChannelProbe } from "./vm/sshChannel";
import { controlMaster } from "./vm/sshMaster";
import type { VmProcess, VmStats } from "../guest/vmstat";

const LIB = "/usr/local/lib/cage";

/** 编译后的脚本在 dist/guest；测试直接跑源码时改从 dist 读取。 */
function guestJs(name: string): Buffer {
  const compiled = path.join(__dirname, "..", "guest", name);
  const file = fs.existsSync(compiled) ? compiled : path.join(__dirname, "..", "..", "dist", "guest", name);
  if (!fs.existsSync(file)) throw new Error("找不到 MCP 工具脚本");
  return fs.readFileSync(file);
}

const BACKOFF_S = [15, 30, 60, 120, 240, 300];
const RECHECK_MS = 5_000;
const DROP_RECHECK_MS = 3_000;
/** 暂停转发期间的重试间隔。 */
const SUSPEND_RETRY_MS = 2_000;
const INSTALL_WATCH_MS = 5_000;
/** 租约到期前至少提前这么久开始复核；平时仍按 5 秒节奏。 */
const RECHECK_LEAD_MS = 2 * 60_000;
const USAGE_REFRESH_MS = 30 * 60_000;
const CHANNEL_PROBE_MS = 60_000;
const CHANNEL_WAIT_MS = 5_000;
const RESTART_WINDOW_MS = 60 * 60_000;
/** 环境 agent 一次扫描或安装的最长时间。 */
const ENV_AGENT_TIMEOUT_MS = 50 * 60_000;

export type Phase = "stopped" | "starting" | "installing" | "checking" | "ready" | "blocked" | "paused";

export interface VmLike {
  guest: Guest;
  running: boolean;
  mountedWorkspaces: string[];
  /** 能否不重启就增减项目目录。 */
  liveShares?: boolean;
  syncWorkspaces?(workspaces: string[]): Promise<void>;
  mountedDependencies: string[];
  appliedHostBuild: boolean;
  appliedCpus: number;
  appliedMemoryMiB: number;
  appliedDiskGiB: number;
  appliedSwapGiB: number;
  start(config: Config, progress: (message: string) => void): Promise<void>;
  stop(): Promise<void>;
  onExit(listener: () => void): void;
  layout(): Promise<VmLayout>;
  missingComponents(): Promise<Component[]>;
  installComponent(component: Component, progress: (update: InstallUpdate) => void): Promise<void>;
  /** 对话页的 ACP 适配器，首次使用 Claude 或 Codex 对话时才安装。 */
  adaptersReady?(): Promise<boolean>;
  installAdapters?(progress: (update: InstallUpdate) => void): Promise<void>;
  /** 应用设备与 Docker 的虚拟机内设置，返回还需安装的附加组件。 */
  applyBridge?(config: Config, stdioMcp?: boolean): Promise<Extra[]>;
  installExtra?(name: Extra, progress: (update: InstallUpdate) => void): Promise<void>;
}

export type InstallState = "installed" | "pending" | "installing" | "failed" | "skipped";

export interface ComponentInstall {
  state: InstallState;
  message: string;
  progress: number | null;
}

const pendingInstall = (message = "等待安装"): ComponentInstall => ({ state: "pending", message, progress: null });
const installedNow = (): ComponentInstall => ({ state: "installed", message: "已安装", progress: 100 });

export interface NetworkProbes {
  sampleExit: (dialer: Dialer) => Promise<string>;
  locate: typeof lookupLocation;
  sampleTarget: typeof sampleTarget;
}

export interface DaemonOptions {
  vm?: VmLike;
  probes?: NetworkProbes;
  exec?: (command: string, options?: ExecOptions) => Promise<string>;
  gate?: Gate;
  ports?: PortForwarderLike;
  /** 探测 SSH 通道；测试注入。 */
  probeChannel?: () => Promise<ChannelProbe>;
}

/** 本机确认框。 */
export type Confirm = (title: string, detail: string) => Promise<boolean>;

export interface SessionRequest {
  agent: Agent;
  cwd: string;
  args: string[];
  account?: string;
  /** 续接回收站里的会话。 */
  resume?: string;
  /** 接着另一个工具的回收站会话继续（会话 ID）。 */
  from?: string;
  /** 命令行发起的会话在守护进程看来始终算忙，重启前要等它结束。 */
  owner?: "desktop" | "cli";
  /** 旧版调用方还会传；现在一律启动 Grok。 */
  cli?: SessionCli;
  /** 项目快捷按钮：新建会话时带内置指令。 */
  action?: QuickAction;
  /** 部署对话框里选的目标。 */
  target?: DeployTarget;
  /** 设置页 Agent 方式添加 MCP：用户粘贴的安装说明。 */
  mcpInstall?: string;
}

export interface Run {
  runId: string;
  chain: string;
  sessionId: string;
  accountId: string;
  accountName: string;
  remoteCommand: string;
  agent: Agent;
  cli?: SessionCli;
  cwd: string;
  args: string[];
  /** 启动前这个会话就已经有内容。 */
  resumed: boolean;
  /** 本次跨工具接力新建的记录，没用起来就丢弃。 */
  fresh: boolean;
  /** 本次是从另一个工具接过来的。 */
  handoffFrom?: Agent;
}

/** 对话页启动一个工具；带 chainId 时在已有对话里续接或换工具。 */
export interface ChatStartRequest {
  agent: Agent;
  cli?: SessionCli;
  cwd: string;
  chainId?: string;
  /** 新开的是内置任务的对话。 */
  action?: QuickAction;
  mcpInstall?: boolean;
}

export interface ChatStart {
  sessionId: string;
  chainId: string;
  agent: Agent;
  cli?: SessionCli;
  cwd: string;
  accountId: string;
  accountName: string;
  remoteCommand: string;
  /** 本工具上次的 ACP 会话 ID，用来续接。 */
  nativeId?: string;
  /** 原生会话已经包含到历史里的第几条；之后的内容要交接给它。 */
  seenSeq: number;
  context?: ChatContext;
  /** 项目目录之外需要读取的目录。 */
  additionalDirectories: string[];
  /** 守护进程支持修改已发出的消息。 */
  rewind?: boolean;
  /** 内置任务的对话：这个工具该用的模型，空字符串表示工具默认。 */
  builtin?: { model: string };
}

export interface LimitReport extends SessionRequest {
  chain: string;
  accountId: string;
  sessionId: string;
  /** 启动时分配的会话 ID，与 CLI 实际使用的不同时用来找回记录。 */
  recordId?: string;
  resetAt: number | null;
  /** 谁在等额度恢复。命令行发起的等待桌面应用不接管。 */
  owner?: LimitWait["owner"];
}

export interface LimitAccountOption {
  id: string;
  name: string;
  available: boolean;
  reason?: string;
}

export interface LimitAgentOption {
  agent: Agent;
  available: boolean;
  reason?: string;
  accounts: LimitAccountOption[];
}

export interface LimitSessionOption {
  id: string;
  agent: Agent;
  title: string;
  open: boolean;
}

export interface LimitChoice {
  agent: Agent;
  accountId: string;
  /** current 接续当前会话，new 新建，其余为已有会话 ID。 */
  target: "current" | "new" | string;
  carry: boolean;
}

export interface LimitProposal {
  action: "choose" | "wait";
  reason?: string;
  sessionId: string;
  chain: string;
  agent: Agent;
  cwd: string;
  title: string;
  accountId: string;
  accountName: string;
  resetAt: number | null;
  canResume: boolean;
  suggested: LimitChoice | null;
  agents: LimitAgentOption[];
  sessions: LimitSessionOption[];
}

export interface ContinueRequest {
  sessionId: string;
  agent: Agent;
  accountId: string;
  target: "current" | "new" | string;
  carry: boolean;
}

export type ResumeLimitResult = { ready: true; run: Run } | { ready: false; reason: string; resetAt: number | null };

interface RunOptions {
  chain: string;
  sessionId: string;
  resume: boolean;
  seedFrom: string;
  quotaResume?: boolean;
  handoff?: { from: Agent; sessionId: string; resume: boolean; incremental: boolean; offset: number };
}

export class Daemon extends EventEmitter {
  readonly gate: Gate;
  readonly accounts = new AccountStore();
  phase: Phase = "stopped";
  message = "尚未启动";
  report: Report | undefined;
  exit: ExitInfo | undefined;
  targets: Record<Agent, Verdict> | undefined;
  lastCheckAt: number | null = null;
  nextCheckAt: number | null = null;
  installed: Partial<Record<Component, boolean>> = {};
  installs: Record<Component, ComponentInstall> = Object.fromEntries(components.map((name) => [name, pendingInstall("尚未检查")])) as Record<
    Component,
    ComponentInstall
  >;

  private readonly vm: VmLike;
  private readonly probes: NetworkProbes;
  private readonly exec: (command: string, options?: ExecOptions) => Promise<string>;
  private dialerCache: Dialer;
  private queue: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private failureCount = 0;
  private rechecks = 0;
  /** 最近一次通过检查的出口 IP。 */
  private verifiedIp: string | undefined;
  /** 本机网络变化后等待复核：出口必须仍是这个 IP。 */
  private expectedIp: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private usageTimer: NodeJS.Timeout | undefined;
  private nativeTimer: NodeJS.Timeout | undefined;
  private installRunning = false;
  private adapterJob: Promise<void> | undefined;
  private installToken = 0;
  private usageJobs = new Map<string, Promise<Account>>();
  private modelCache = new Map<Agent, { at: number; models: { id: string; name: string }[] }>();
  private modelJobs = new Map<Agent, Promise<{ agent: Agent; models: { id: string; name: string }[] }>>();
  private gateway: net.Server | undefined;
  private bridge: HostBridge | undefined;
  /** MCP 代理和 OAuth 的出站请求经检查网关。 */
  private readonly mcpDialer: Dialer = gatewayDialer(paths.gateSocket);
  private readonly mcpOauth: McpOauth;
  private mcpProxy: http.Server | undefined;
  private confirm: Confirm = async () => false;
  /** 桌面端设置了确认框后才为 true。 */
  private confirmable = false;
  private readonly toolchain: EnvService;
  /** 首次自动扫描本机环境只尝试一次，失败后由用户手动重扫。 */
  private scanTried = false;
  /** cagemate-config 的改动正在等用户确认。 */
  private configPending = false;
  /** 附加组件（adb、docker）的安装状态。 */
  private extras: Partial<Record<Extra, ComponentInstall>> = {};
  /** 安装进行中开关又变了，结束后再核对一次。 */
  private extrasDirty = false;
  private stopWatching: (() => void) | undefined;
  private logs: string[] = [];
  private readonly ports: PortForwarderLike;
  readonly sessions = new SessionStore();
  private statsJob: Promise<HostVmStats> | undefined;
  private readonly probeChannel: () => Promise<ChannelProbe>;
  /** 桌面端报告的忙碌状态：有会话正在执行或正在登录。 */
  private desktopBusy: () => boolean = () => false;
  private channelTimer: NodeJS.Timeout | undefined;
  private channelWait: NodeJS.Timeout | undefined;
  private channelProbe: Promise<void> | undefined;
  private channelFailures = 0;
  private channel: { state: "ok" | "lost"; reason: string; action: "restart" | "wait" | "manual" } = { state: "ok", reason: "", action: "manual" };
  private restarts: number[] = [];
  private liveSharesFailed = false;
  private cliSessions = new Set<string>();
  /** 切换账号后、会话尚未用新账号续接前，记下原来的账号，供 Claude 带上引导状态。 */
  private accountSwitchFrom = new Map<string, string>();
  /** 按会话串行化跨 await 的读写。 */
  private readonly locks = new KeyedLock();
  /** 正在彻底删除、不能再接手的会话。 */
  private readonly purging = new Set<string>();
  private nativeSync: Promise<void> | undefined;
  private configCache: { revision: number; value: Config } | undefined;

  /** 当前配置：按数据库版本号缓存，别处写入后下次读取即生效。 */
  get config(): Config {
    const revision = documentRevision(CONFIG_DOCUMENT);
    if (this.configCache?.revision !== revision) this.configCache = { revision, value: loadConfig() };
    return this.configCache.value;
  }

  /** 虚拟机磁盘大小会影响配置里的上限，启动前按现状重新读取。 */
  private reloadConfig(): Config {
    this.configCache = undefined;
    return this.config;
  }

  constructor(options: DaemonOptions = {}) {
    super();
    ensureDirs();
    this.gate = options.gate ?? new Gate();
    this.vm = options.vm ?? new VmManager();
    this.probes = options.probes ?? { sampleExit: (dialer) => probeExitIp(dialer), locate: lookupLocation, sampleTarget };
    this.exec = options.exec ?? sshExec;
    this.ports = options.ports ?? new PortForwarder({ log: (message) => this.log(message) });
    this.probeChannel = options.probeChannel ?? (() => probeSshChannel(paths.sshSocket));
    this.dialerCache = createDialer(this.config.upstream);
    this.mcpOauth = new McpOauth({
      dialer: this.mcpDialer,
      servers: () => loadMcp(),
      changed: () => this.emit("status"),
      log: (message) => this.log(message),
    });
    cleanTmp();
    this.toolchain = new EnvService({
      runAgent: (prompt) => this.runEnvAgent(prompt),
      canConfirm: () => this.confirmable,
      confirm: (title, detail) => this.confirm(title, detail),
      env: hostEnv,
      refreshEnv: resetHostEnv,
      shared: () => this.writableShares(),
      changed: () => this.toolchainChanged(),
      progress: () => this.emit("status"),
      log: (message) => this.log(message),
    });
    // 复核逾期（例如休眠唤醒后错过提前检查）时自动重新检查。
    this.gate.on("expired", () => {
      if (this.phase === "ready") {
        this.setPhase("blocked", this.gate.reason);
        this.schedule(DROP_RECHECK_MS, "check");
      }
    });
    this.repairQuickAgents();
  }

  /** 网关和网络检查共用的上游拨号器，顺带记录建立连接的耗时。 */
  private readonly dialer = (): Dialer => async (target, signal) => {
    const started = performance.now();
    const socket = await this.dialerCache(target, signal);
    this.gate.latency = Math.round(performance.now() - started);
    return socket;
  };

  log(message: string): void {
    const line = `${formatLogTime(new Date())} ${message}`;
    this.logs.push(line);
    if (this.logs.length > 200) this.logs.shift();
    try {
      // 同步写：退出前的最后几行不能丢。
      fs.appendFileSync(path.join(paths.logs, "daemon.log"), `${line}\n`, { mode: 0o600 });
    } catch {
      // 日志写不进去不影响运行。
    }
  }

  private setPhase(phase: Phase, message: string): void {
    this.phase = phase;
    this.message = message;
    this.log(`[${phase}] ${message}`);
    void this.bridge?.refresh();
    this.emit("status");
    if (phase === "ready") {
      this.startUsageRefresh();
      this.startNativeSync();
    } else {
      this.stopUsageRefresh();
      this.stopNativeSync();
    }
  }

  /** 网络放行后每 30 分钟刷新各工具额度，账号页不用每次手点。 */
  private startUsageRefresh(): void {
    if (this.usageTimer) return;
    void this.refreshAllUsage();
    this.usageTimer = setInterval(() => void this.refreshAllUsage(), USAGE_REFRESH_MS);
    this.usageTimer.unref();
  }

  private stopUsageRefresh(): void {
    if (!this.usageTimer) return;
    clearInterval(this.usageTimer);
    this.usageTimer = undefined;
  }

  private async refreshAllUsage(): Promise<void> {
    if (this.phase !== "ready" || this.gate.mode !== "open") return;
    for (const agent of AGENTS) {
      if (this.agentBlocked(agent)) continue;
      for (const account of this.accounts.list(agent)) {
        if (!account.loggedIn) continue;
        await this.refreshUsage(account.id).catch((err: Error) => this.log(`刷新账号 ${account.name} 额度失败：${err.message}`));
      }
    }
  }

  private hasAccount(agent: Agent): boolean {
    return this.accounts.list(agent).length > 0;
  }

  private agentsWithAccounts(): Agent[] {
    return AGENTS.filter((agent) => this.hasAccount(agent));
  }

  /** 目标域名未通过或无法验证时，只限制该工具。没有账号的工具不检查，也不因此受限。 */
  private agentBlocked(agent: Agent): boolean {
    if (!this.hasAccount(agent)) return false;
    const verdict = this.targets?.[agent];
    return !verdict || !!verdict.skipped || verdict.state !== "passed";
  }

  async listen(): Promise<void> {
    this.gateway = await listenGateway(paths.gateSocket, {
      gate: this.gate,
      dialer: this.dialer,
      probe: createProbeService({ gate: this.gate, dialer: this.dialer }),
      log: (message) => this.log(message),
    });
    // 代理启动失败只影响远程 MCP 服务。
    this.mcpProxy = await listenMcpProxy(paths.mcpSocket, {
      servers: () => loadMcp(),
      key: mcpProxyKey,
      dialer: this.mcpDialer,
      oauth: this.mcpOauth,
      unavailable: () => (this.gate.mode === "open" ? "" : `网络未放行：${this.message}`),
      log: (message) => this.log(message),
    }).catch((err: Error) => {
      this.log(`MCP 代理启动失败：${err.message}`);
      return undefined;
    });
    this.bridge = new HostBridge({
      config: () => this.config.hostBridge,
      vmRunning: () => this.vm.running,
      paused: () => this.phase === "paused" || this.phase === "stopped",
      shared: () => this.sharedWorkspaces(),
      ports: this.ports,
      log: (message) => this.log(message),
      confirm: (title, detail) => this.confirm(title, detail),
      toolchain: (args, note) => this.toolchain.handle(args, note),
      mcp: (args, cwd) => this.agentMcp(args, cwd),
      agentConfig: (args, cwd, cancelled) => this.agentConfig(args, cwd, cancelled),
    });
    // 通道启动失败只影响设备与 Docker，不能拖垮网关。
    await this.bridge.listen().catch((err: Error) => this.log(`设备与 Docker 通道启动失败：${err.message}`));
    this.stopWatching = watchHostNetwork(() => this.networkChanged());
    onSshFailure(() => this.suspectChannel());
    this.channelTimer = setInterval(() => this.suspectChannel(), CHANNEL_PROBE_MS);
    this.channelTimer.unref();
    if (readDocument<{ enabled?: boolean }>(INTENT_DOCUMENT, {}).enabled) void this.up();
  }

  /** 桌面端提供忙碌判断；命令行单独运行守护进程时没有桌面会话。 */
  setDesktopBusy(probe: () => boolean): void {
    this.desktopBusy = probe;
  }

  /** 桌面端提供确认框；命令行守护进程一律拒绝需要确认的操作。 */
  setConfirm(confirm: Confirm): void {
    this.confirm = confirm;
    this.confirmable = true;
  }

  envInfo(): EnvInfo {
    return this.toolchain.info();
  }

  /** 手动重新扫描本机编译环境；进度由 envInfo 查询。 */
  scanToolchains(): EnvInfo {
    if (!this.config.hostBridge.hostBuild) throw new Error("请先开启“在 Mac 上编译和安装”");
    this.envAccount();
    void this.toolchain.scan().catch(() => undefined);
    return this.envInfo();
  }

  /** 环境 agent 用的工具账号；网络未放行、未安装或未登录时抛错。 */
  private envAccount(): Account {
    const agent = this.config.envAgent;
    this.requireOpen(agent);
    const account = this.loggedInAccount(agent);
    if (!account) throw new Error(`编译环境由 ${AGENT_LABEL[agent]} 查找，还没有已登录的账号`);
    return account;
  }

  /** 在虚拟机里无界面运行环境 agent，不写入会话列表。 */
  private async runEnvAgent(prompt: string): Promise<void> {
    const account = this.envAccount();
    const args = envAgentArgs(account.agent, prompt, this.config.envModel);
    // 安装要等用户确认和下载，放宽 Claude 的命令超时。
    const env = "export CAGEMATE_ENV_AGENT=1 BASH_DEFAULT_TIMEOUT_MS=2700000 BASH_MAX_TIMEOUT_MS=2700000";
    const run = this.remote("/home/cage", account.agent, account, ["--args", Buffer.from(JSON.stringify(args)).toString("base64")]);
    await this.exec(`${env}; ${run}`, { timeoutMs: ENV_AGENT_TIMEOUT_MS, fresh: true });
  }

  /** 网络放行且还没扫描过时自动扫描一次。 */
  private maybeScan(): void {
    if (this.scanTried || !this.config.hostBridge.hostBuild || this.phase !== "ready" || this.gate.mode !== "open") return;
    if (loadRegistry().scannedAt) return;
    try {
      this.envAccount();
    } catch {
      // 工具还没装好或没登录，下次复核通过后再看。
      return;
    }
    this.scanTried = true;
    void this.toolchain.scan().catch(() => undefined);
  }

  /** 登记表变化后更新本机构建环境和会话说明。 */
  private toolchainChanged(): void {
    resetHostEnv();
    void this.syncBridgeGuest().catch((err: Error) => this.log(`会话说明更新失败：${err.message}`));
    this.emit("status");
  }

  /** 虚拟机可写的目录，里面的程序不登记为本机环境。 */
  private writableShares(): string[] {
    const shares = [...this.config.workspaces, paths.tmp];
    return shares.flatMap((dir) => (fs.existsSync(dir) ? [fs.realpathSync(dir)] : []));
  }

  async bridgeInfo(): Promise<BridgeInfo> {
    if (!this.bridge) throw new Error("守护进程尚未就绪");
    return this.bridge.info();
  }

  private sharedWorkspaces(): string[] {
    return this.config.workspaces.flatMap((dir) => (fs.existsSync(dir) ? [fs.realpathSync(dir)] : []));
  }

  /** 按开关设置虚拟机，记下还缺哪些附加组件。 */
  private async syncBridgeGuest(): Promise<Extra[]> {
    if (!this.vm.running || !this.vm.applyBridge) return [];
    const stdioMcp = this.needsMcpRuntime();
    const missing = await this.vm.applyBridge(this.config, stdioMcp);
    this.extras = Object.fromEntries(
      requiredExtras(this.config.hostBridge, stdioMcp).map((name) => {
        if (!missing.includes(name)) return [name, installedNow()];
        const known = this.extras[name];
        return [name, known && known.state !== "installed" ? known : pendingInstall()];
      }),
    );
    this.emit("status");
    return missing;
  }

  private async runInstallExtras(token: number): Promise<void> {
    const missing = await this.syncBridgeGuest().catch((err: Error) => {
      this.log(`设备与 Docker 设置失败：${err.message}`);
      return [] as Extra[];
    });
    for (const name of missing) {
      if (token !== this.installToken || this.gate.mode !== "open" || !this.vm.running || !this.vm.installExtra) return;
      const set = (patch: Partial<ComponentInstall>) => {
        this.extras[name] = { ...(this.extras[name] ?? pendingInstall()), ...patch };
        this.emit("status");
      };
      set({ state: "installing", message: `正在安装 ${name}`, progress: 0 });
      try {
        await this.vm.installExtra(name, (update) => {
          if (token === this.installToken) set({ state: "installing", message: update.message, progress: update.progress });
        });
        if (token !== this.installToken) return;
        set(installedNow());
      } catch (err) {
        if (token !== this.installToken) return;
        set({ state: "failed", message: (err as Error).message, progress: null });
        this.log(`安装 ${name} 失败，稍后重试：${(err as Error).message}`);
      }
    }
    // 装好后重新核对状态。
    if (missing.length && token === this.installToken && this.vm.running) {
      await this.syncBridgeGuest().catch((err: Error) => this.log(`设备与 Docker 设置失败：${err.message}`));
    }
  }

  /** SSH 命令失败或定时到达时探测通道。并发调用共用一次探测。 */
  suspectChannel(): Promise<void> {
    // 排队执行：恢复时要停启虚拟机，不能和检查、启动交错。
    this.channelProbe ??= this.serial(() => this.inspectChannel()).finally(() => {
      this.channelProbe = undefined;
    });
    return this.channelProbe;
  }

  private async inspectChannel(): Promise<void> {
    if (!this.vm.running || this.phase === "starting" || this.phase === "stopped") return;
    if (this.channel.state === "lost") {
      await this.recoverChannel();
      return;
    }
    const result = await this.probeChannel();
    if (result === "ok") {
      this.channelFailures = 0;
      return;
    }
    this.channelFailures += 1;
    this.log(`SSH 通道探测失败（${result === "silent" ? "连接后没有响应" : "连接被拒绝"}，第 ${this.channelFailures} 次）`);
    if (this.channelFailures < 2) return;
    this.channelFailures = 0;
    this.channel = { state: "lost", reason: CHANNEL_REASON, action: "wait" };
    this.cancel();
    this.stopInstall();
    // 共用连接还活着时仍能复核；否则无法验证虚拟机状态，按规则关闭网络。
    if (controlMaster.alive() && this.gate.mode === "open") this.schedule(this.nextRecheckDelay(), "recheck");
    else this.gate.close(CHANNEL_REASON);
    this.setPhase("blocked", CHANNEL_REASON);
    await this.recoverChannel();
  }

  private busySessions(): boolean {
    if (this.desktopBusy()) return true;
    for (const id of this.cliSessions) {
      const record = this.sessions.get(id);
      if (record?.open && !record.stopped) return true;
      this.cliSessions.delete(id);
    }
    return false;
  }

  /** 通道失效后的恢复：空闲就重启，忙就等，自动重启次数用完就只提示。 */
  private async recoverChannel(forced = false): Promise<void> {
    if (this.channel.state !== "lost") return;
    const now = Date.now();
    this.restarts = this.restarts.filter((at) => now - at < RESTART_WINDOW_MS);
    const decision = decideRestart({ busy: this.busySessions(), recentRestarts: this.restarts.length, forced });
    if (decision !== "restart") {
      const action = decision;
      const message =
        action === "wait" ? `${CHANNEL_REASON}。有会话正在执行，空闲后自动重启` : `${CHANNEL_REASON}。一小时内已自动重启两次，请手动重启`;
      if (this.channel.action !== action || this.message !== message) {
        this.channel = { ...this.channel, action };
        this.setPhase("blocked", message);
      }
      if (action === "wait") this.scheduleChannelWait();
      return;
    }
    if (!forced) this.restarts.push(now);
    this.channel = { ...this.channel, action: "restart" };
    this.log(forced ? "用户要求重启虚拟机以恢复 SSH 通道" : "SSH 通道失效，正在重启虚拟机");
    this.setPhase("starting", "SSH 通道失效，正在重启虚拟机");
    // 界面先放开终端，重启完成后才能自动续接会话。
    this.emit("release-terminals");
    // 调用方已在串行队列中。
    this.cancel();
    await this.ports.stop();
    await this.vm.stop();
    this.channel = { state: "ok", reason: "", action: "manual" };
    this.failureCount = 0;
    await this.bringUp(this.generation);
  }

  private scheduleChannelWait(): void {
    if (this.channelWait) return;
    this.channelWait = setTimeout(() => {
      this.channelWait = undefined;
      void this.serial(() => this.recoverChannel());
    }, CHANNEL_WAIT_MS);
    this.channelWait.unref();
  }

  /** 用户点“立即重启”。 */
  restartVm(): Promise<void> {
    if (!this.vm.running) return this.up();
    if (this.channel.state === "lost") return this.serial(() => this.recoverChannel(true));
    this.emit("release-terminals");
    return this.serial(async () => {
      this.cancel();
      await this.ports.stop();
      await this.vm.stop();
      await this.bringUp(this.generation);
    });
  }

  private setIntent(enabled: boolean): void {
    writeDocument(INTENT_DOCUMENT, { enabled });
  }

  /** 所有耗时操作串行执行。 */
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private cancel(): void {
    this.generation += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.nextCheckAt = null;
  }

  private schedule(delayMs: number, kind: "up" | "check" | "recheck"): void {
    if (this.timer) clearTimeout(this.timer);
    const generation = this.generation;
    this.nextCheckAt = Date.now() + delayMs;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.serial(async () => {
        if (generation !== this.generation) return;
        if (kind === "recheck") await this.recheck(generation);
        else if (kind === "check" && this.vm.running) await this.check(generation);
        else await this.bringUp(generation);
      });
    }, delayMs);
    this.timer.unref();
  }

  private retryLater(kind: "up" | "check"): void {
    const delay = BACKOFF_S[Math.min(this.failureCount, BACKOFF_S.length - 1)];
    this.failureCount += 1;
    this.schedule(delay * 1_000, kind);
  }

  up(): Promise<void> {
    this.setIntent(true);
    // 已经放行且没有要做的事时不重复检查，避免切断正在进行的会话。
    this.reloadConfig();
    if (this.liveShares() && this.workspacesChanged() && !this.needsRestart()) {
      return this.serial(async () => {
        await this.syncWorkspaces();
        if (this.workspacesChanged()) this.liveSharesFailed = true;
      }).then(() => this.up());
    }
    const complete = components.every((name) => this.installed[name]);
    // 网络已经放行时，缺工具只继续安装，不重新检查、不断网。
    if (this.phase === "ready" && this.gate.mode === "open" && !this.needsRestart()) {
      if (!complete) this.installTools();
      else if (Object.values(this.extras).some((item) => item.state !== "installed")) this.installTools();
      return Promise.resolve();
    }
    this.cancel();
    this.failureCount = 0;
    const generation = this.generation;
    return this.serial(() => this.bringUp(generation));
  }

  private async bringUp(generation: number): Promise<void> {
    const stale = () => generation !== this.generation;
    if (stale()) return;
    try {
      this.reloadConfig();
      this.dialerCache = createDialer(this.config.upstream);
      if (!this.needsRestart()) await this.syncWorkspaces();
      if (this.vm.running && this.needsRestart()) {
        this.setPhase("starting", "虚拟机配置已变化，正在重启");
        this.gate.close("虚拟机配置已变化，正在重启");
        await this.ports.stop();
        await this.vm.stop();
      }
      if (!this.vm.running) {
        this.setPhase("starting", "正在启动虚拟机");
        await this.vm.start(this.config, (message) => this.setPhase("starting", message));
        this.liveSharesFailed = false;
        this.vm.onExit(() => this.vmExited());
        // 启动期间又改过项目列表。
        await this.syncWorkspaces();
      }
      // 启动期间被停止或退出：不能把虚拟机留在后台。
      if (stale()) return;
      await this.syncPortForward();
      await this.syncBridgeGuest().catch((err: Error) => this.log(`设备与 Docker 设置失败：${err.message}`));
      await this.syncMcpGuest().catch((err: Error) => this.log(`MCP 配置写入虚拟机失败：${err.message}`));
      await this.refreshInstalled();
      await this.ensureBase(generation);
      if (stale()) return;
      await this.check(generation);
      if (!stale() && this.phase === "ready" && this.gate.mode === "open") this.installTools();
    } catch (err) {
      if (stale()) return;
      this.gate.close("启动失败");
      this.setPhase("blocked", (err as Error).message);
      this.retryLater("up");
    }
  }

  private vmExited(): void {
    if (this.phase === "stopped" || this.phase === "paused") return;
    this.cancel();
    this.stopInstall();
    this.gate.close("虚拟机已退出");
    void this.ports.stop();
    void controlMaster.close();
    this.channel = { state: "ok", reason: "", action: "manual" };
    this.setPhase("stopped", "虚拟机意外退出，请重新启动");
  }

  private async syncPortForward(): Promise<void> {
    if (this.vm.running && this.config.forwardPorts) await this.ports.start();
    else await this.ports.stop();
  }

  private context(generation: number): CheckContext {
    const dialer = this.dialer();
    return {
      gate: this.gate,
      config: () => this.config,
      saveConfig,
      guest: this.vm.guest,
      layout: () => this.vm.layout(),
      hostAddresses: () => probeableHostAddresses(),
      privateFile: path.join(paths.private, "probe.txt"),
      sharedFile: { host: path.join(paths.probe, "shared.txt"), guest: `${PROBE_SHARE.guest}/shared.txt` },
      sampleExit: () => this.probes.sampleExit(dialer),
      locate: (ip) => this.probes.locate(dialer, ip),
      sampleTarget: (host) => this.probes.sampleTarget(dialer, host),
      cancelled: () => generation !== this.generation,
      agentsToCheck: () => this.agentsWithAccounts(),
    };
  }

  /** 宿主侧出口预检：安装阶段在浏览器就绪之前用它代替完整检查。 */
  private async preflight(generation: number): Promise<ExitInfo> {
    const context = this.context(generation);
    const ip = await context.sampleExit();
    const location = await context.locate(ip);
    const rule = bindMissing(this.config.exitRule, location);
    const verdict = evaluate(rule, ip, location);
    if (verdict.state !== "passed") throw new Error(`出口检查未通过：${verdict.detail}`);
    if (JSON.stringify(rule) !== JSON.stringify(this.config.exitRule)) context.saveConfig({ ...this.config, exitRule: rule });
    return { ip, location };
  }

  private async refreshInstalled(): Promise<Component[]> {
    const missing = await this.vm.missingComponents();
    this.installed = Object.fromEntries(components.map((name) => [name, !missing.includes(name)]));
    for (const name of components) {
      if (!missing.includes(name)) this.installs[name] = installedNow();
      else if (this.installs[name].state !== "installing" && this.installs[name].state !== "failed" && this.installs[name].state !== "skipped") {
        this.installs[name] = pendingInstall();
      }
    }
    this.emit("status");
    return missing;
  }

  private setInstall(name: Component, patch: Partial<ComponentInstall>): void {
    this.installs[name] = { ...this.installs[name], ...patch };
    if (patch.state === "failed") this.repairQuickAgents();
    this.emit("status");
  }

  private onInstallProgress(name: Component, update: InstallUpdate): void {
    this.setInstall(name, {
      state: "installing",
      message: update.message,
      progress: update.progress,
    });
  }

  /** 基础组件含 Chromium，完整网络检查前必须先装好。工具安装放到检查通过之后。 */
  private async ensureBase(generation: number): Promise<void> {
    const missing = await this.refreshInstalled();
    if (!missing.includes("base")) return;
    this.setPhase("installing", "正在安装基础组件");
    this.setInstall("base", { state: "installing", message: "正在安装基础组件", progress: 0 });
    const exit = await this.preflight(generation);
    this.exit = exit;
    const targets = await checkTargets(this.context(generation), exit.location);
    this.targets = targets;
    this.gate.applyTargets(targets);
    if (generation !== this.generation) return;

    this.gate.install();
    const epoch = this.gate.epoch;
    let watching = false;
    const watchdog = setInterval(() => {
      if (watching) return;
      watching = true;
      this.gate.extend(HOLD_MS.install);
      void this.watchInstall(generation)
        .then(() => {
          if (this.gate.mode === "install" && this.gate.epoch === epoch) this.gate.renewInstall();
        })
        .catch((err: Error) => {
          if (this.gate.epoch === epoch) this.gate.close(err.message);
        })
        .finally(() => {
          watching = false;
        });
    }, INSTALL_WATCH_MS);
    try {
      if (this.gate.mode !== "install" || this.gate.epoch !== epoch) throw new Error(`安装被中断：${this.gate.reason}`);
      await this.vm.installComponent("base", (update) => {
        this.onInstallProgress("base", update);
        this.setPhase("installing", update.message || "正在安装基础组件");
      });
    } catch (err) {
      this.setInstall("base", { state: "failed", message: (err as Error).message, progress: null });
      throw err;
    } finally {
      clearInterval(watchdog);
      if (this.gate.epoch === epoch) this.gate.close("基础组件安装结束");
      await this.refreshInstalled().catch(() => undefined);
    }
  }

  private stopInstall(): void {
    this.installToken += 1;
  }

  /** 网络已放行后在后台安装工具，不改变网关状态，也不打断复核。 */
  private installTools(): void {
    if (this.installRunning) return;
    this.installRunning = true;
    this.extrasDirty = false;
    const token = this.installToken;
    void this.runInstallTools(token)
      .then(() => this.runInstallExtras(token))
      .finally(() => {
        this.installRunning = false;
        // 安装被网络中断后，若检查已经重新放行，继续装剩下的工具。
        if ((token !== this.installToken || this.extrasDirty) && this.phase === "ready" && this.gate.mode === "open") this.installTools();
        else this.maybeScan();
      });
  }

  private async runInstallTools(token: number): Promise<void> {
    const missing = await this.refreshInstalled().catch(() => components.filter((name) => this.installed[name] === false));
    for (const name of missing) {
      if (name === "base") continue;
      if (token !== this.installToken || this.gate.mode !== "open" || !this.vm.running) return;
      if (!this.hasAccount(name)) {
        this.setInstall(name, { state: "skipped", message: "没有账号，暂不安装", progress: null });
        this.log(`跳过安装 ${agentSlug(name)}：没有账号`);
        continue;
      }
      if (this.targets?.[name]?.state !== "passed" || this.targets[name]?.skipped) {
        this.setInstall(name, {
          state: "skipped",
          message: `目标域名未通过，暂不安装（${this.targets?.[name]?.detail ?? "尚未检查"}）`,
          progress: null,
        });
        this.log(`跳过安装 ${agentSlug(name)}：目标域名未通过（${this.targets?.[name]?.detail ?? "尚未检查"}）`);
        continue;
      }
      this.setInstall(name, { state: "installing", message: `正在安装 ${agentSlug(name)}`, progress: 0 });
      try {
        await this.vm.installComponent(name, (update) => {
          if (token === this.installToken) this.onInstallProgress(name, update);
        });
        if (token !== this.installToken) return;
        await this.refreshInstalled();
        if (this.installed[name]) this.setInstall(name, installedNow());
        else this.setInstall(name, { state: "failed", message: "安装结束但未检测到组件", progress: null });
      } catch (err) {
        if (token !== this.installToken) return;
        this.setInstall(name, { state: "failed", message: (err as Error).message, progress: null });
        this.log(`安装 ${agentSlug(name)} 失败，稍后重试：${(err as Error).message}`);
      }
    }
  }

  private async check(generation: number): Promise<void> {
    if (generation !== this.generation) return;
    // 通道失效时全量检查只会逐项超时，交给通道恢复处理。
    if (this.channel.state === "lost") return this.recoverChannel();
    this.setPhase("checking", "正在执行关键检查");
    this.expectedIp = undefined;
    try {
      const result = await runFullCheck(this.context(generation));
      if (generation !== this.generation) return;
      this.report = result.report;
      this.exit = result.exit;
      this.targets = result.targets;
      this.lastCheckAt = Date.now();
      if (result.opened) {
        this.verifiedIp = result.exit?.ip;
        this.failureCount = 0;
        this.rechecks = 0;
        this.gate.applyTargets(result.targets);
        await this.catchUpAccountTargets();
        this.setPhase("ready", this.readyMessage());
        this.schedule(this.nextRecheckDelay(), "recheck");
        void this.restoreClaudeIfReplaced();
        // 有账号且还没装时交给 installTools，避免同时装两份。
        if (!(this.installed.cursor === false && this.hasAccount("cursor"))) void this.ensureGrokCli();
        this.installTools();
        return;
      }
      this.setPhase("blocked", failures(result.report).join("\n") || "检查未通过");
    } catch (err) {
      if (generation !== this.generation) return;
      this.gate.close("检查出错");
      this.setPhase("blocked", `检查出错：${(err as Error).message}`);
    }
    this.retryLater("check");
  }

  /** 到期前预留复核时间；剩余不足提前量时立即检查，通过则续期，不先断网。 */
  private nextRecheckDelay(): number {
    const expiresAt = this.gate.expiresAt;
    if (expiresAt == null) return RECHECK_MS;
    const remaining = expiresAt - Date.now();
    if (remaining <= RECHECK_LEAD_MS) return 0;
    return Math.min(RECHECK_MS, remaining - RECHECK_LEAD_MS);
  }

  private async recheck(generation: number): Promise<void> {
    if (this.channel.state === "lost" && !controlMaster.alive()) return this.recoverChannel();
    this.gate.expireIfNeeded();
    if (this.gate.mode !== "open" || !this.report) return this.check(generation);
    this.rechecks += 1;
    this.gate.extend(HOLD_MS.recheck);
    try {
      const outcome = await runRecheck(this.context(generation), this.report, {
        browser: this.rechecks % 6 === 0,
        expectIp: this.expectedIp,
      });
      if (generation !== this.generation) return;
      if (outcome.targets) this.targets = outcome.targets;
      if (this.gate.mode === "open") await this.catchUpAccountTargets();
      if (outcome.renewed) {
        this.expectedIp = undefined;
        this.verifiedIp = outcome.ip;
        this.lastCheckAt = Date.now();
        this.setReadyMessage(this.readyMessage());
        const suspended = Object.keys(this.gate.suspensionReasons()).length > 0;
        this.schedule(suspended ? SUSPEND_RETRY_MS : this.nextRecheckDelay(), "recheck");
        this.installTools();
      } else if (outcome.suspended) {
        this.setReadyMessage(`网络波动，已暂停转发：${outcome.reason}`);
        this.schedule(SUSPEND_RETRY_MS, "recheck");
      } else {
        this.setPhase("blocked", outcome.reason ?? "复核未通过");
        this.schedule(DROP_RECHECK_MS, "check");
      }
    } catch (err) {
      if (generation !== this.generation) return;
      this.gate.close("复核出错");
      this.setPhase("blocked", `复核出错：${(err as Error).message}`);
      this.schedule(DROP_RECHECK_MS, "check");
    }
  }

  /** 安装看门狗：出口失败才中断安装；某个工具的目标域名失败只记下，跳过该组件。 */
  private async watchInstall(generation: number): Promise<void> {
    await this.preflight(generation);
    const targets = await checkTargets(this.context(generation), this.exit?.location);
    this.targets = targets;
    this.gate.applyTargets(targets);
  }

  private readyMessage(): string {
    const suspensions = this.gate.suspensionReasons();
    const names = (agents: Agent[]) => agents.map((agent) => AGENT_LABEL[agent]).join("、");
    const held = AGENTS.filter((agent) => suspensions[agent] !== undefined);
    const blocked = AGENTS.filter((agent) => this.agentBlocked(agent) && !held.includes(agent));
    const parts = ["网络已放行"];
    if (held.length) parts.push(`${names(held)} 的目标域名暂时无法验证，已暂停转发`);
    if (blocked.length) parts.push(`${names(blocked)} 因目标域名检查未通过而受限`);
    return parts.join("；");
  }

  /** 放行期间更新提示；内容变化才记日志和通知界面。 */
  private setReadyMessage(message: string): void {
    if (this.phase === "ready" && this.message !== message) this.setPhase("ready", message);
  }

  checkNow(): Promise<void> {
    if (!this.vm.running) return this.up();
    this.cancel();
    this.failureCount = 0;
    const generation = this.generation;
    return this.serial(() => this.check(generation));
  }

  /** 立即断网并重新检查；启动或安装还没走完时重走完整流程。 */
  private revoke(reason: string, delayMs: number): void {
    if (this.phase === "paused" || this.phase === "stopped") return;
    const booting = this.phase === "starting" || this.phase === "installing";
    this.cancel();
    this.stopInstall();
    this.failureCount = 0;
    this.gate.close(reason);
    this.setPhase(booting ? "starting" : "blocked", `${reason}，重新检查`);
    this.schedule(delayMs, booting ? "up" : "check");
  }

  private networkChanged(): void {
    // 放行中的网络抖动先暂停转发，出口没变就保留原连接。
    if (this.phase === "ready" && this.report && this.verifiedIp && this.gate.suspend("宿主网络发生变化")) {
      // 作废正在进行的复核，它看到的还是变化前的网络。
      this.cancel();
      this.expectedIp = this.verifiedIp;
      this.setReadyMessage("宿主网络发生变化，已暂停转发，正在复核出口");
      this.schedule(SUSPEND_RETRY_MS, "recheck");
      return;
    }
    this.revoke("宿主网络发生变化", 3_000);
  }

  pause(): void {
    this.setIntent(false);
    this.cancel();
    this.stopInstall();
    this.gate.close("用户已暂停网络");
    this.setPhase("paused", "网络已暂停");
  }

  async down(): Promise<void> {
    this.setIntent(false);
    this.cancel();
    this.stopInstall();
    this.gate.close("虚拟机关闭");
    this.setPhase("stopped", "正在关闭虚拟机");
    await this.syncCodexNativeIds();
    await this.stopVm();
    this.setPhase("stopped", "已停止");
  }

  /** 进程退出：关虚拟机但保留启动意图，下次自动恢复。 */
  async dispose(): Promise<void> {
    this.log("正在退出");
    this.cancel();
    this.stopInstall();
    this.stopUsageRefresh();
    this.stopNativeSync();
    this.toolchain.close();
    await this.syncCodexNativeIds();
    this.gate.close("Cagemate 退出");
    this.phase = "stopped";
    this.stopWatching?.();
    if (this.channelTimer) clearInterval(this.channelTimer);
    this.channelTimer = undefined;
    if (this.channelWait) clearTimeout(this.channelWait);
    this.channelWait = undefined;
    onSshFailure(undefined);
    await this.stopVm();
    await controlMaster.close();
    this.mcpOauth.close();
    this.mcpProxy?.close();
    this.mcpProxy?.closeAllConnections();
    this.mcpProxy = undefined;
    this.gateway?.close();
    this.gateway = undefined;
    await this.bridge?.close();
    this.bridge = undefined;
    this.log("虚拟机与网关已关闭");
  }

  /** 先立即停，再排队停一次：正在进行中的启动结束后不会留下虚拟机。 */
  private async stopVm(): Promise<void> {
    await this.ports.stop();
    await this.vm.stop();
    await this.serial(() => this.vm.stop());
  }

  private workspacesChanged(): boolean {
    if (!this.vm.running) return false;
    // 已删除的共享目录按原路径比较，不让状态查询因此报错。
    const resolve = (dirs: string[]) => dirs.map((dir) => (fs.existsSync(dir) ? fs.realpathSync(dir) : dir));
    const wantedShares = this.config.workspaces;
    const existingShares = wantedShares.flatMap((dir) => (fs.existsSync(dir) ? [fs.realpathSync(dir)] : []));
    const listedShares = new Set(resolve(wantedShares));
    const mountedShares = this.vm.mountedWorkspaces;
    return existingShares.some((dir) => !coveredBy(dir, mountedShares)) || mountedShares.some((dir) => !listedShares.has(dir));
  }

  private liveShares(): boolean {
    return !!this.vm.liveShares && !!this.vm.syncWorkspaces && !this.liveSharesFailed;
  }

  /** 把项目目录的增减直接应用到运行中的虚拟机。失败后改回重启。须在串行队列里调用。 */
  private async syncWorkspaces(): Promise<void> {
    if (!this.liveShares() || !this.workspacesChanged()) return;
    try {
      await this.vm.syncWorkspaces!(this.config.workspaces);
    } catch (err) {
      this.liveSharesFailed = true;
      this.log(`运行中更新项目目录失败，改为重启虚拟机：${(err as Error).message}`);
    }
    this.emit("status");
  }

  private needsRestart(): boolean {
    if (!this.vm.running) return false;
    return (
      (!this.liveShares() && this.workspacesChanged()) ||
      this.dependenciesChanged() ||
      this.config.vm.cpus !== this.vm.appliedCpus ||
      this.config.vm.memoryMiB !== this.vm.appliedMemoryMiB ||
      this.config.vm.diskGiB !== this.vm.appliedDiskGiB ||
      this.config.vm.swapGiB !== this.vm.appliedSwapGiB
    );
  }

  private dependenciesChanged(): boolean {
    const real = (dirs: string[]) => dirs.filter((dir) => fs.existsSync(dir)).map((dir) => fs.realpathSync(dir));
    const wanted = real(mountDependencies(this.config));
    // 缓存目录由构建陆续生成，新出现的等下次启动再挂，不打断会话；开关切换和手动添加立即生效。
    const required =
      this.config.hostBridge.hostBuild === this.vm.appliedHostBuild ? real(this.config.dependencies ?? []) : wanted;
    const mounted = this.vm.mountedDependencies;
    return required.some((dir) => !mounted.includes(dir)) || mounted.some((dir) => !wanted.includes(dir) && fs.existsSync(dir));
  }

  /** baseRevision 是调用方读到的配置版本；别处已经改过时拒绝，避免整组覆盖。 */
  async updateConfig(patch: Partial<Config>, baseRevision?: number): Promise<Config> {
    // 版本核对、合并和写入在同一个事务里，第一个 await 之前就已生效。
    const { before, next } = transaction(() => {
      if (baseRevision !== undefined && documentRevision(CONFIG_DOCUMENT) !== baseRevision) throw new Error(CONFIG_CONFLICT);
      const before = this.config;
      const next: Config = {
        ...before,
        ...patch,
        vm: { ...before.vm, ...patch.vm },
        exitRule: { ...before.exitRule, ...patch.exitRule },
        hostBridge: { ...before.hostBridge, ...patch.hostBridge },
        quickTasks: patch.quickTasks ?? before.quickTasks,
        // 按动作合并；空字符串表示恢复默认。
        quickPrompts: Object.fromEntries(Object.entries({ ...before.quickPrompts, ...patch.quickPrompts }).filter(([, text]) => text !== "")),
      };
      next.workspaces = resolveShareList(next.workspaces, before.workspaces, checkWorkspace);
      next.dependencies = resolveShareList(next.dependencies ?? [], before.dependencies ?? [], checkDependency);
      next.projectTree = normalizeProjectTree(next.projectTree, next.workspaces);
      if (patch.quickTasks && next.quickTasks.agent !== before.quickTasks.agent && isAgent(next.quickTasks.agent) && !this.loggedInAccount(next.quickTasks.agent)) {
        throw new Error("快捷任务只能选已登录账号的工具");
      }
      if (patch.envAgent && patch.envAgent !== before.envAgent && patch.envModel === undefined) next.envModel = "";
      validateConfig(next);
      saveConfig(next);
      return { before, next };
    });
    const network = (config: Config) =>
      JSON.stringify([config.upstream, config.exitRule, config.timezone, config.locale, config.language, config.autoTimezone, config.autoLanguage]);
    if (network(before) !== network(next)) {
      this.dialerCache = createDialer(next.upstream);
      this.revoke("网络设置已修改", 500);
    }
    if (before.forwardPorts !== next.forwardPorts) void this.syncPortForward();
    // 正在启动时排在启动后面；和检查排在同一队列，检查看到的挂载前后一致。
    if (this.vm.running && this.liveShares() && this.workspacesChanged() && !this.needsRestart()) await this.serial(() => this.syncWorkspaces());
    const context = (config: Config) =>
      JSON.stringify([config.workspaces, config.dependencies, config.sessionContext, config.forwardPorts]);
    if (JSON.stringify(before.hostBridge) !== JSON.stringify(next.hostBridge)) {
      // 需要重启时启动流程会重新写入虚拟机，这里只更新本机通道。
      if (this.needsRestart()) void this.bridge?.refresh();
      else this.bridgeChanged();
    } else if (context(before) !== context(next) && !this.needsRestart()) {
      // 需要重启时启动流程会重新写入。
      void this.syncBridgeGuest().catch((err: Error) => this.log(`会话说明更新失败：${err.message}`));
    }
    this.emit("status");
    if (this.vm.running && this.needsRestart()) {
      this.emit("release-terminals");
      await this.up();
    }
    return next;
  }

  private bridgeChanged(): void {
    void this.bridge?.refresh();
    this.extrasChanged();
  }

  /** 需要的附加组件可能变了：核对后在后台补装。 */
  private extrasChanged(): void {
    void this.syncBridgeGuest()
      .then(() => {
        this.extrasDirty = true;
        if (this.phase === "ready" && this.gate.mode === "open") this.installTools();
      })
      .catch((err: Error) => this.log(`设备与 Docker 设置失败：${err.message}`));
  }

  private needsMcpRuntime(): boolean {
    return loadMcp().some((server) => server.state === "enabled" && server.transport === "stdio");
  }

  /** 把启用的服务写进虚拟机并改写各工具配置。密钥经标准输入传，不出现在命令行里。 */
  private syncMcpGuest(): Promise<void> {
    return this.locks.run(["mcp"], async () => {
      // 从没用过 MCP 管理时不碰虚拟机；删光之后仍要下发空列表。
      if (!this.vm.running || documentRevision(MCP_DOCUMENT) === 0) return;
      await this.exec(
        `sudo install -d -m 755 /etc/cagee && sudo install -m 600 -o cage -g cage /dev/stdin ${MCP_PAYLOAD} && ${LIB}/node ${LIB}/mcp.js`,
        { input: JSON.stringify(mcpPayload(loadMcp(), mcpProxyKey())), timeoutMs: 30_000 },
      );
    });
  }

  private async changeMcp(change: (servers: McpServer[]) => McpServer[]): Promise<void> {
    const runtime = this.needsMcpRuntime();
    if (!updateMcp(change)) return;
    this.mcpOauth.prune(loadMcp());
    this.emit("status");
    if (runtime !== this.needsMcpRuntime()) this.extrasChanged();
    await this.syncMcpGuest().catch((err: Error) => {
      this.log(`MCP 配置写入虚拟机失败：${err.message}`);
      throw new Error(`已保存，但写入虚拟机失败：${err.message}`);
    });
  }

  /** 页面里新增或修改；original 是修改前的名称。 */
  async saveMcp(server: Record<string, unknown>, original: string): Promise<void> {
    const input = readMcpInput(server);
    return this.changeMcp((servers) => saveServer(servers, input, original));
  }

  toggleMcp(name: string, enabled: boolean): Promise<void> {
    return this.changeMcp((servers) => setServerEnabled(servers, name, enabled));
  }

  removeMcp(name: string): Promise<void> {
    return this.changeMcp((servers) => removeServer(servers, name));
  }

  dismissMcpRemove(name: string): Promise<void> {
    return this.changeMcp((servers) => dismissRemove(servers, name));
  }

  /** 虚拟机里的 cagemate-mcp。新增仍是待启用；修改和删除立即写回各工具配置。 */
  async agentMcp(args: string[], cwd: string): Promise<string> {
    const runtime = this.needsMcpRuntime();
    let reply: AgentResult | undefined;
    const changed = updateMcp((servers) => (reply = agentCommand(servers, args, cwd)).servers);
    this.log(`agent MCP：${reply!.log}`);
    if (!changed) return reply!.output;
    this.mcpOauth.prune(loadMcp());
    this.emit("status");
    if (runtime !== this.needsMcpRuntime()) this.extrasChanged();
    await this.syncMcpGuest().catch((err: Error) => {
      this.log(`MCP 配置写入虚拟机失败：${err.message}`);
      throw new Error(`已保存，但写入虚拟机失败：${err.message}`);
    });
    return reply!.output;
  }

  /** 虚拟机里的 cagemate-config。修改要在桌面端确认；cancelled 表示命令已经断开。 */
  async agentConfig(args: string[], cwd: string, cancelled: () => boolean): Promise<string> {
    const command = configCommand(this.config, args, cwd);
    if ("output" in command) return command.output;
    const { title, lines, patch } = command.change;
    if (!this.confirmable) throw new Error("当前没有桌面界面，无法确认，不能修改配置");
    if (this.configPending) throw new Error("还有一个配置改动在等待确认，处理完再试");
    // 先试算一次，无效的改动不弹框。
    const draft = patch(this.config);
    validateConfig(structuredClone({ ...this.config, ...draft, quickPrompts: { ...this.config.quickPrompts, ...draft.quickPrompts } }));
    const agent = draft.quickTasks?.agent;
    if (agent && agent !== this.config.quickTasks.agent && !this.loggedInAccount(agent)) throw new Error("快捷任务只能选已登录账号的工具");
    this.configPending = true;
    try {
      if (!(await this.confirm(`Agent 请求${title}`, lines.join("\n")))) throw new Error("用户拒绝了这次修改，不要换个方式重试");
      if (cancelled()) throw new Error("命令已经中断，改动没有生效");
      // 确认期间配置可能在界面上改过，按最新值重算。
      await this.updateConfig(patch(this.config));
      this.log(`agent 配置：${title}`);
      return "已保存。";
    } finally {
      this.configPending = false;
    }
  }

  /** 连上一个已保存的 MCP 服务，列出它提供的工具。密钥只经标准输入进虚拟机。 */
  async listMcpTools(name: string): Promise<McpTool[]> {
    if (!this.vm.running) throw new Error("虚拟机尚未启动");
    const server = findMcp(loadMcp(), name);
    const missing = missingSecrets(server);
    if (missing.length) throw new Error(`请先填写：${missing.join("、")}`);
    if (isProxied(server)) {
      if (server.state !== "enabled") throw new Error("启用后才能查看服务列表");
      if (server.auth === "oauth" && !this.mcpOauth.authorized(server)) throw new Error("请先点“登录”");
    }
    const script = guestJs("mcpTools.js");
    await this.exec(`sudo install -m 644 /dev/stdin ${LIB}/mcpTools.js`, { input: script, timeoutMs: 15_000 });
    const raw = await this.exec(`${LIB}/node ${LIB}/mcpTools.js`, {
      input: JSON.stringify(mcpEntryOf(server, mcpProxyKey())),
      timeoutMs: 45_000,
    });
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("服务列表无法解析");
    }
    if (!Array.isArray(parsed)) throw new Error("服务列表无法解析");
    return parsed.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const tool = item as { name?: unknown; description?: unknown };
      if (typeof tool.name !== "string" || !tool.name.trim()) return [];
      return [{ name: tool.name.trim(), description: typeof tool.description === "string" ? tool.description.trim() : "" }];
    });
  }

  /** 登录 OAuth 服务，返回要在本机浏览器打开的地址。令牌保存在宿主，所有工具和账号共用。 */
  async authorizeMcp(name: string): Promise<{ url: string }> {
    const server = findMcp(loadMcp(), name);
    if (server.auth !== "oauth" || server.state !== "enabled") throw new Error(`${server.name} 没有启用 OAuth 登录`);
    this.gate.expireIfNeeded();
    if (this.gate.mode !== "open") throw new Error(`网络未放行，无法登录：${this.message}`);
    return { url: await this.mcpOauth.authorize(server) };
  }

  logoutMcp(name: string): void {
    this.mcpOauth.forget(findMcp(loadMcp(), name).name);
  }

  private requireOpen(agent: Agent): void {
    if (!isAgent(agent)) throw new Error("只支持 claude、grok 或 codex");
    this.gate.expireIfNeeded();
    if (this.gate.mode !== "open") throw new Error(`网络未放行，拒绝启动：${this.message}`);
    if (this.installed[agent] === false) throw new Error(`虚拟机内尚未安装 ${agentSlug(agent)}，请运行 cagemate up`);
    if (this.agentBlocked(agent)) {
      throw new Error(`${AGENT_LABEL[agent]} 当前受限：${this.targets?.[agent]?.detail ?? "目标域名尚未检查"}`);
    }
  }

  /** 检查进行中新加了账号时，补上该工具的目标域名检查。 */
  private async catchUpAccountTargets(): Promise<void> {
    for (const agent of this.agentsWithAccounts()) {
      if (this.targets?.[agent]?.skipped || !this.targets?.[agent]) await this.checkOneAgent(agent);
    }
  }

  private async checkOneAgent(agent: Agent): Promise<void> {
    if (!this.vm.running) return;
    const generation = this.generation;
    const result = await checkTargets({ ...this.context(generation), agentsToCheck: () => [agent] }, this.exit?.location);
    if (generation !== this.generation) return;
    this.targets = { ...(this.targets ?? result), [agent]: result[agent] };
    if (this.gate.mode === "open") this.gate.applyTargets({ [agent]: result[agent] });
    this.emit("status");
  }

  private async installOne(agent: Agent): Promise<void> {
    await this.refreshInstalled().catch(() => undefined);
    if (this.installed[agent] !== false) return;
    if (this.targets?.[agent]?.state !== "passed" || this.targets[agent]?.skipped) return;
    this.setInstall(agent, { state: "installing", message: `正在安装 ${agentSlug(agent)}`, progress: 0 });
    try {
      await this.vm.installComponent(agent, (update) => this.onInstallProgress(agent, update));
      await this.refreshInstalled();
      if (this.installed[agent]) this.setInstall(agent, installedNow());
      else this.setInstall(agent, { state: "failed", message: "安装结束但未检测到组件", progress: null });
    } catch (err) {
      this.setInstall(agent, { state: "failed", message: (err as Error).message, progress: null });
      this.log(`安装 ${agentSlug(agent)} 失败，稍后重试：${(err as Error).message}`);
    }
  }

  /** 有账号的工具补做目标域名检查。安装仍走后台，避免堵住开会话。 */
  private async syncAccountTargets(): Promise<void> {
    if (!this.vm.running || this.gate.mode !== "open") return;
    await this.catchUpAccountTargets();
  }

  /** 有账号后才检查该工具网络。网络未放行时留给后续完整检查。 */
  private async prepareAgent(agent: Agent): Promise<void> {
    if (!this.hasAccount(agent) || this.gate.mode !== "open" || !this.vm.running) return;
    if (this.targets?.[agent]?.skipped || !this.targets?.[agent] || this.targets[agent]?.state !== "passed") {
      await this.checkOneAgent(agent);
    }
  }

  async addAccount(agent: Agent, name: string): Promise<Account> {
    if (!isAgent(agent)) throw new Error("账号类型必须是 claude、grok 或 codex");
    const first = !this.hasAccount(agent);
    const account = this.accounts.add(agent, name);
    this.emit("status");
    if (first) {
      await this.serial(async () => {
        await this.prepareAgent(agent);
        if (this.targets?.[agent]?.state === "passed" && !this.targets[agent]?.skipped) {
          this.installTools();
          await this.installOne(agent);
        }
      });
    }
    return account;
  }

  removeAccount(id: string): void {
    const account = this.accounts.get(id);
    this.accounts.remove(id);
    this.repairQuickAgents();
    if (!this.hasAccount(account.agent) && this.targets) {
      const skipped = skippedTarget(account.agent);
      this.targets = { ...this.targets, [account.agent]: skipped };
      this.gate.applyTargets({ [account.agent]: skipped });
    }
    this.emit("status");
  }

  private remote(cwd: string, agent: Agent, account: Account, extra: string[], env: string[] = []): string {
    const args = ["--agent", agent, "--account", account.id, "--account-name", account.name, ...extra];
    const prefix = env.length ? `env ${env.map(quote).join(" ")} ` : "";
    return `cd ${quote(cwd)} && exec ${prefix}${LIB}/node ${LIB}/run.js ${args.map(quote).join(" ")}`;
  }

  private sessionCli(request: Pick<SessionRequest, "agent">): SessionCli | undefined {
    return request.agent === "cursor" ? "grok" : undefined;
  }

  private catchupId(record: SessionRecord): string {
    return record.agent === "codex" ? record.nativeId || record.id : record.id;
  }

  private buildRun(request: SessionRequest, account: Account, options: RunOptions): Run {
    const runId = randomUUID();
    const { handoff } = options;
    const record = this.sessions.get(options.sessionId);
    const cli = this.sessionCli(request);
    const args = record?.action
      ? [...actionFlags(record.action, record.agent, this.config.quickTasks), ...request.args]
      : record?.mcpInstall
        ? [...builtinFlags(record.agent, this.config.quickTasks), ...request.args]
        : request.args;
    const extra = [
      "--session", options.sessionId,
      "--run", runId,
      "--on-limit", this.config.switchMode,
      "--seed-from", options.seedFrom,
      "--args", Buffer.from(JSON.stringify(args)).toString("base64"),
      "--handoff-chain", options.chain,
      ...(cli ? ["--cli", cli] : []),
      ...(record?.nativeId ? ["--native", record.nativeId] : []),
      ...(options.resume ? ["--resume"] : []),
      ...(options.quotaResume ? ["--resume-quota"] : []),
      ...(handoff ? ["--handoff-from", `${handoff.from}:${handoff.sessionId}`] : []),
      ...(handoff?.resume ? ["--handoff-resume"] : []),
      ...(handoff?.incremental ? ["--handoff-incremental"] : []),
      ...(handoff ? ["--handoff-offset", String(handoff.offset)] : []),
    ];
    this.sessions.update(options.sessionId, { lastRunId: runId, stopped: undefined, ...(cli ? { cli } : {}) });
    return {
      runId,
      chain: options.chain,
      sessionId: options.sessionId,
      accountId: account.id,
      accountName: account.name,
      remoteCommand: this.remote(request.cwd, request.agent, account, extra, record?.action && GIT_TASKS.includes(quickTaskOf(record.action)) ? gitIdentityEnv(request.cwd) : []),
      agent: request.agent,
      cli,
      cwd: request.cwd,
      args: request.args,
      resumed: options.resume || !!request.resume || !!handoff?.resume,
      fresh: !!handoff && !handoff.resume,
      handoffFrom: handoff?.from,
    };
  }

  /**
   * 等锁、等虚拟机期间用户停止或删除了会话时放弃，不能把它重新拉起。
   * before 是调用时读到的记录；返回当前记录。
   */
  private stillWanted(before: SessionRecord): SessionRecord {
    const latest = this.sessions.get(before.id);
    if (!latest || this.purging.has(before.id)) throw new Error("找不到这个会话");
    if (latest.ui === "chat") throw new Error("对话页的会话请在对话页继续");
    if ((before.open && !latest.open) || (!before.stopped && latest.stopped)) throw new Error("会话已停止或删除");
    return latest;
  }

  /** 接着 source 继续：可指定目标会话；同一接力链上已有该工具的会话就续接，否则新建。 */
  private async handoffRun(
    source: SessionRecord,
    request: SessionRequest,
    account: Account,
    chain: string,
    pick?: { targetId?: string; forceNew?: boolean },
  ): Promise<Run> {
    const chainId = source.chainId || chain || source.id;
    let peer: SessionRecord | undefined;
    if (pick?.targetId) {
      peer = this.sessions.get(pick.targetId);
      if (!peer || peer.agent !== request.agent || peer.cwd !== source.cwd) throw new Error("找不到要继续的会话");
    } else if (!pick?.forceNew) {
      peer = this.sessions.chainPeer(chainId, request.agent, source.cwd, source.id);
    }
    if (source.agent === "codex") await this.ensureCodexNative(source);
    if (peer?.agent === "codex") await this.ensureCodexNative(peer);
    // 上面的等待里记录可能已经变化，以下按最新记录处理。
    const from = this.stillWanted(source);
    if (peer) {
      const latest = this.sessions.get(peer.id);
      const usable = !!latest && !this.purging.has(peer.id) && !(peer.open && !latest.open);
      if (!usable && pick?.targetId) throw new Error("找不到要继续的会话");
      peer = usable ? latest : undefined;
    }
    const sessionId = peer?.id ?? randomUUID();
    const seedFrom = peer?.accountId ?? "";
    transaction(() => {
      if (!from.chainId) this.sessions.update(from.id, { chainId });
      this.accounts.use(account.id);
      if (peer) {
        this.sessions.update(sessionId, {
          accountId: account.id,
          open: true,
          chainId,
          receivedHandoff: true,
          handoffFromId: from.id,
        });
      } else {
        this.sessions.add({
          id: sessionId,
          agent: request.agent,
          cli: this.sessionCli(request),
          cwd: from.cwd,
          title: from.title,
          // 换工具接手后仍归在“内置 Agent”，并沿用低档模型。
          ...(from.action ? { action: from.action, titleLocked: true } : {}),
          ...(from.mcpInstall ? { mcpInstall: true, titleLocked: true } : {}),
          accountId: account.id,
          chainId,
          receivedHandoff: true,
          handoffFromId: from.id,
        });
      }
    });
    return this.buildRun({ ...request, cwd: from.cwd }, account, {
      chain: chainId,
      sessionId,
      resume: false,
      seedFrom,
      handoff: {
        from: from.agent,
        sessionId: this.catchupId(from),
        resume: !!peer,
        incremental: !!from.receivedHandoff,
        offset: peer?.handoffBytes ?? 0,
      },
    });
  }

  /** 快捷任务的配置只指向有账号、且没有安装失败的工具。 */
  private repairQuickAgents(): void {
    const quickTasks = repairQuickTask(this.config.quickTasks, (agent) => !!this.loggedInAccount(agent) && this.installs[agent]?.state !== "failed");
    if (!quickTasks) return;
    saveConfig({ ...this.config, quickTasks });
  }

  private loggedInAccount(agent: Agent): Account | undefined {
    const current = this.accounts.current(agent);
    if (current?.loggedIn) return current;
    return this.accounts.list(agent).find((item) => item.loggedIn);
  }

  private mountedCwd(cwd: string): string {
    // 通用 Agent 的目录只在虚拟机里，本机没有对应路径。
    if (cwd === GENERAL_AGENT_DIR) return cwd;
    const real = fs.realpathSync(cwd);
    if (!workspaceFor(real, this.vm.mountedWorkspaces)) {
      throw new Error(`当前目录未共享给虚拟机。请先执行：cagemate workspace add ${quote(real)}`);
    }
    return real;
  }

  /** 缺少 Grok CLI 时补装，并让原来的 agent 命令也指向它。 */
  private async ensureGrokCli(): Promise<void> {
    try {
      await this.exec(
        [
          "if [ -x /usr/local/lib/cage/pin-cli.sh ]; then sudo -u cage -H bash /usr/local/lib/cage/pin-cli.sh; fi",
          'if [ ! -x /home/cage/.local/bin/grok ] && [ ! -x /home/cage/.grok/bin/agent-host ]; then',
          "  sudo /usr/local/lib/cage/setup-software.sh grok || true",
          "fi",
          "if [ -x /usr/local/lib/cage/pin-cli.sh ]; then sudo -u cage -H bash /usr/local/lib/cage/pin-cli.sh; fi",
        ].join("\n"),
        { timeoutMs: 180_000 },
      );
    } catch (err) {
      this.log(`检查 Grok CLI 失败：${(err as Error).message}`);
    }
  }

  /** 验收脚本若被中断，可能把虚拟机里的 claude 留成模拟程序；启动会话前恢复正式安装。 */
  private async restoreClaudeIfReplaced(): Promise<void> {
    try {
      await this.exec(
        [
          'link=$(readlink /home/cage/.local/bin/claude 2>/dev/null || true)',
          'real=$(ls -1 /home/cage/.local/share/claude/versions 2>/dev/null | sort | tail -n 1)',
          'if [ -n "$real" ] && { [ "$link" = "/home/cage/fake-claude" ] || [ "$link" = "fake-claude" ] || grep -q "FAKE resumed" /home/cage/.local/bin/claude 2>/dev/null; }; then',
          '  ln -sfn "/home/cage/.local/share/claude/versions/$real" /home/cage/.local/bin/claude',
          "  rm -f /home/cage/fake-claude /home/cage/fake-claude.json",
          "fi",
        ].join("\n"),
      );
    } catch (err) {
      this.log(`检查 Claude 安装失败：${(err as Error).message}`);
    }
  }

  /** 用虚拟机里的 kubectl 测试一套 k8s 配置能否连上集群。kubeconfig 只在测试期间进入虚拟机。 */
  async testK8s(id: string): Promise<string> {
    if (!this.vm.running) throw new Error("虚拟机尚未启动");
    if (this.gate.mode !== "open") throw new Error("网络未放行，无法测试连通性");
    const env = this.config.k8sEnvs.find((item) => item.id === id);
    if (!env) throw new Error("找不到这个部署环境");
    const kubeconfig = readFlatKubeconfig(env.kubeconfig);
    const kubectl = await this.exec("command -v kubectl", { timeoutMs: 10_000 }).catch(() => "");
    if (!kubectl.trim()) throw new Error("虚拟机里还没有安装 k8s 客户端");
    try {
      const raw = await this.exec(
        'umask 077; file=$(mktemp /tmp/cage-kube.XXXXXX); trap \'rm -f "$file"\' EXIT; cat > "$file"; kubectl --kubeconfig "$file" --request-timeout=15s get --raw=/version',
        { input: kubeconfig, timeoutMs: 30_000 },
      );
      const version = raw.trim();
      return version ? `已连通 ${env.name}\n${version}` : `已连通 ${env.name}`;
    } catch (err) {
      const detail = (err as Error).message.replace(/^虚拟机命令失败（\d+）：/, "").trim();
      throw new Error(detail || `无法连通 ${env.name}`);
    }
  }

  /** 快捷操作这次用的提示词选项；部署到服务端时核对目标。 */
  private promptOptions(request: Pick<SessionRequest, "action" | "target">): PromptOptions {
    const prompts = this.config.quickPrompts;
    const app = request.target?.app || undefined;
    if (app && !isAppDir(app)) throw new Error("应用目录无效");
    if (request.action !== "deploy-env") {
      return { prompts, app, devices: [...new Set(request.target?.devices?.filter(isDeviceAction))], serials: cleanSerials(request.target?.serials) };
    }
    const env = this.config.k8sEnvs.find((item) => item.id === request.target?.envId);
    if (!env) throw new Error("找不到这个部署环境");
    if (!fs.existsSync(env.kubeconfig)) throw new Error(`找不到 kubeconfig 文件：${env.kubeconfig}`);
    const profile = request.target?.profile ?? "";
    if (!APP_PROFILE.test(profile)) throw new Error("profile 无效");
    return { prompts, app, target: { env, profile } };
  }

  async startSession(request: SessionRequest): Promise<Run> {
    if (!request.resume && !request.from) return this.launchSession(request);
    // 调用时的快照：之后用户停止或删除了会话就不再拉起。
    const resuming = request.resume ? this.sessions.get(request.resume) : undefined;
    const origin = request.from ? this.sessions.get(request.from) : undefined;
    return this.locks.run([request.resume, request.from], () => this.launchSession(request, resuming, origin));
  }

  private async launchSession(request: SessionRequest, resuming?: SessionRecord, origin?: SessionRecord): Promise<Run> {
    if (request.cli && !isSessionCli(request.cli)) throw new Error("命令行类型无效");
    if (request.cli === "grok" && request.agent !== "cursor") throw new Error("Grok 会话需要使用 Grok 账号");
    if (request.action && !isQuickAction(request.action)) throw new Error("快捷操作无效");
    if (isDeployAction(request.action) && !this.config.hostBridge.hostBuild) throw new Error("部署需要先开启“在 Mac 上编译和安装”");
    if (request.mcpInstall !== undefined) {
      if (request.action) throw new Error("快捷操作和 MCP 安装不能同时进行");
      const error = mcpInstallError(request.mcpInstall);
      if (error) throw new Error(error);
    }
    const promptOptions = this.promptOptions(request);
    if ([request.resume, request.from].some((id) => id && this.sessions.get(id)?.ui === "chat")) {
      throw new Error("对话页的会话请在对话页继续");
    }
    await this.serial(() => this.syncAccountTargets());
    this.requireOpen(request.agent);
    if (request.agent === "claude") await this.restoreClaudeIfReplaced();
    if (request.agent === "cursor") await this.ensureGrokCli();
    let source: SessionRecord | undefined;
    if (request.from) {
      source = this.sessions.get(request.from);
      if (!source) throw new Error("找不到要接力的会话");
      if (source.agent === request.agent) throw new Error("同一工具的会话请直接续接，接力只用于换工具");
      if (request.resume) throw new Error("续接和接力不能同时使用");
    }
    // 接力在原会话的项目目录里进行，与调用时所在目录无关。MCP 安装固定在通用 Agent 里。
    const cwd = this.mountedCwd(source?.cwd ?? (request.mcpInstall !== undefined ? GENERAL_AGENT_DIR : request.cwd));
    if (request.resume) {
      const existing = this.sessions.get(request.resume);
      // Codex 续接要先找到真实 ID。放在选账号之前，选定账号后就不再等待。
      if (existing && existing.agent === request.agent) await this.ensureCodexNative(existing);
      if (resuming) this.stillWanted(resuming);
    }
    let account: Account | undefined;
    if (request.account) {
      account = this.accounts.find(request.agent, request.account);
      if (!account) throw new Error(`没有名为 ${request.account} 的 ${agentSlug(request.agent)} 账号`);
      if (!account.loggedIn) throw new Error(`账号 ${account.name} 尚未登录`);
    } else if (request.resume) {
      // 续接跟当前账号走；用户刚切换账号时，会话应使用刚选中的那个。
      const current = this.accounts.current(request.agent);
      account = current?.loggedIn ? current : this.loggedInAccount(request.agent);
    } else {
      // 额度用完时仍启动当前已登录账号，让 CLI 自己展示限额界面。
      account = this.accounts.candidates(request.agent)[0] ?? this.loggedInAccount(request.agent);
    }
    if (!account) {
      const slug = agentSlug(request.agent);
      throw new Error(`没有已登录的 ${slug} 账号，请先执行 cagemate login ${slug}`);
    }
    if (!account.loggedIn) {
      throw new Error(`账号 ${account.name} 尚未登录`);
    }
    if (source) {
      return await this.handoffRun(origin ?? source, { ...request, cwd }, account, source.chainId || source.id);
    }
    let sessionId: string = randomUUID();
    let args = request.args;
    let chain = sessionId;
    let resume = false;
    if (request.resume) {
      const record = this.sessions.get(request.resume);
      if (!record || record.agent !== request.agent) throw new Error("找不到这个会话");
      sessionId = record.id;
      chain = record.chainId || record.id;
      const previousAccount = this.accountSwitchFrom.get(record.id) || record.accountId;
      this.accountSwitchFrom.delete(record.id);
      // 各部署目标共用一个会话：续接时带上这次的部署指令。
      const followUp = isDeployAction(request.action) ? [actionPrompt(request.action, this.config.hostBridge.hostBuild, promptOptions)] : [];
      // Codex 不能预先指定 ID，续接靠真实 nativeId；拿不到就开新会话。
      if (record.agent === "codex") {
        resume = !!record.nativeId && !followUp.length;
        // 虚拟机端的续接模式会去掉提示词，带指令时直接给出 resume 子命令。
        if (followUp.length) args = [...(record.nativeId ? ["resume", record.nativeId] : []), ...args, ...followUp];
      } else args = ["--resume", record.id, ...args, ...followUp];
      transaction(() => {
        this.accounts.use(account.id);
        this.sessions.update(sessionId, { accountId: account.id, open: true, chainId: chain, limitWait: undefined });
      });
      const seedFrom = previousAccount && previousAccount !== account.id ? previousAccount : "";
      if (request.owner === "cli") this.cliSessions.add(sessionId);
      return this.buildRun({ ...request, args, cwd }, account, { chain, sessionId, resume, seedFrom });
    }
    const { action } = request;
    if (action) args = [actionPrompt(action, this.config.hostBridge.hostBuild, promptOptions)];
    else if (request.mcpInstall) args = [mcpInstallPrompt(request.mcpInstall)];
    transaction(() => {
      this.accounts.use(account.id);
      this.sessions.add({
        id: sessionId,
        agent: request.agent,
        cli: this.sessionCli(request),
        cwd,
        title: action ? sessionTitle(action) : request.mcpInstall ? MCP_INSTALL_TITLE : "",
        ...(action ? { action, titleLocked: true } : {}),
        ...(request.mcpInstall ? { mcpInstall: true, titleLocked: true } : {}),
        accountId: account.id,
        chainId: chain,
      });
    });
    if (request.owner === "cli") this.cliSessions.add(sessionId);
    return this.buildRun({ ...request, args, cwd }, account, { chain, sessionId, resume, seedFrom: "" });
  }

  /** 虚拟机内监督脚本和 hook 记录的本次运行状态；grok 没有 hook。 */
  private async runState(runId: string): Promise<SessionState> {
    if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Error("运行编号无效");
    const out = await this.exec(`cat ~/.cage/runs/${runId}.json 2>/dev/null || echo '{}'`, { timeoutMs: 20_000 });
    return JSON.parse(out) as SessionState;
  }

  /** 本次运行里还没续接的连接中断；count 是连续中断次数。 */
  async interruption(runId: string): Promise<{ at: number; count: number } | null> {
    const state = await this.runState(runId);
    return state.interruptedAt ? { at: state.interruptedAt, count: state.interruptions ?? 1 } : null;
  }

  /** 会话记录之后又启动过别的运行。 */
  private superseded(record: SessionRecord, runId: string): boolean {
    return !!record.lastRunId && record.lastRunId !== runId;
  }

  /** 会话结束：补标题；从未发过提示词的 claude 会话没有可续接的内容，直接删掉。 */
  endSession(ended: {
    agent: Agent;
    runId: string;
    sessionId: string;
    title?: string;
    resumed?: boolean;
    fresh?: boolean;
  }): Promise<void> {
    return this.locks.run([ended.sessionId], () => this.finishSession(ended));
  }

  private async finishSession(ended: Parameters<Daemon["endSession"]>[0]): Promise<void> {
    const before = this.sessions.get(ended.sessionId);
    if (!before || before.ui === "chat") return;
    if (!this.superseded(before, ended.runId)) this.cliSessions.delete(ended.sessionId);
    let state: SessionState;
    try {
      state = await this.runState(ended.runId);
    } catch (err) {
      this.log(`读取会话状态失败：${(err as Error).message}`);
      return;
    }
    const record = this.sessions.get(before.id);
    if (!record) return;
    // 旧运行的结束不能删改正在进行的新一轮，只补上缺失的 Codex ID。
    if (this.superseded(record, ended.runId)) {
      if (!record.nativeId) this.rememberNative(record, state.sessionId);
      return;
    }
    const title = record.titleLocked ? record.title : (ended.title || record.title || state.title || "").slice(0, 80);
    const unused = ended.fresh
      ? !!state.handoffFailed ||
        (ended.agent === "claude" && !state.prompted) ||
        (ended.agent === "codex" && !state.prompted && !state.sessionId)
      : ended.agent === "claude" && !ended.resumed && !record.title && !state.title;
    if (unused) this.sessions.remove(record.id);
    else {
      this.rememberNative(record, state.sessionId);
      this.rememberHandoff(record, state.chainBytes);
      const id = ended.agent === "codex" ? record.id : state.sessionId || record.id;
      if (ended.agent !== "codex") this.sessions.rename(record.id, id);
      this.sessions.update(id, { title, lastRunId: ended.runId });
    }
    this.emit("status");
  }

  private rememberNative(record: SessionRecord, nativeId?: string): void {
    if (record.agent === "codex" && nativeId) this.sessions.update(record.id, { nativeId });
  }

  private startNativeSync(): void {
    if (this.nativeTimer) return;
    this.nativeTimer = setInterval(() => void this.syncCodexNativeIds(), 5_000);
    void this.syncCodexNativeIds();
  }

  private stopNativeSync(): void {
    if (!this.nativeTimer) return;
    clearInterval(this.nativeTimer);
    this.nativeTimer = undefined;
  }

  /** 会话进行中就把 Codex 真实 ID 写进记录，避免退出时虚拟机已关掉读不到。并发调用共用一次。 */
  private syncCodexNativeIds(): Promise<void> {
    this.nativeSync ??= this.runNativeSync()
      .catch((err: Error) => this.log(`同步 Codex 会话 ID 失败：${err.message}`))
      .finally(() => {
        this.nativeSync = undefined;
      });
    return this.nativeSync;
  }

  private async runNativeSync(): Promise<void> {
    if (!this.vm.running) return;
    for (const record of this.sessions.list()) {
      if (record.agent !== "codex" || record.nativeId || record.open === false || record.ui === "chat") continue;
      await this.ensureCodexNative(record);
    }
  }

  private async listCodexThreads(): Promise<CodexThreadMeta[]> {
    const out = await this.exec(LIST_CODEX_THREADS, { timeoutMs: 20_000 });
    return out
      .split("\n")
      .map((line) => parseCodexSessionMeta(line.trim()))
      .filter((item): item is CodexThreadMeta => !!item);
  }

  /**
   * Codex 不能预先指定会话 ID。优先用已保存的 nativeId；
   * 没有时按项目目录和创建时间找回原来的 thread，避免重启后误开新会话。
   */
  private async ensureCodexNative(record: SessionRecord): Promise<string | undefined> {
    if (record.agent !== "codex") return undefined;
    const current = this.sessions.get(record.id) ?? record;
    if (current.nativeId) return current.nativeId;
    // 查找期间别处可能已经记下了 ID，以先记下的为准。
    const adopt = (nativeId: string) => {
      const known = this.sessions.get(current.id)?.nativeId;
      if (known) return known;
      this.rememberNative(current, nativeId);
      return nativeId;
    };
    try {
      const picked = pickCodexThread(await this.listCodexThreads(), current.cwd, current.createdAt);
      if (picked) return adopt(picked);
    } catch (err) {
      this.log(`查找 Codex 会话失败：${(err as Error).message}`);
    }
    if (!current.lastRunId) return undefined;
    try {
      const state = await this.runState(current.lastRunId);
      if (state.sessionId && state.sessionId !== current.id) return adopt(state.sessionId);
    } catch (err) {
      this.log(`读取 Codex 运行状态失败：${(err as Error).message}`);
    }
    return undefined;
  }

  private rememberHandoff(record: SessionRecord, chainBytes?: number): void {
    if (chainBytes == null || !record.handoffFromId) return;
    this.sessions.update(record.handoffFromId, { handoffBytes: chainBytes });
  }

  /** CLI 标题变化时记下名称；用户改过的名称不覆盖，也不改更新时间。 */
  rememberSessionTitle(id: string, title: string): void {
    const record = this.sessions.get(id);
    if (!record || record.titleLocked) return;
    const next = title.trim().slice(0, 80);
    if (!next || next === record.title) return;
    this.sessions.update(id, { title: next }, record.updatedAt);
    this.emit("status");
  }

  /** 用户修改会话显示名称；之后不再被 CLI 标题覆盖。 */
  setSessionTitle(id: string, title: string): void {
    const record = this.sessions.get(id);
    if (!record) throw new Error("会话不存在");
    const next = title.trim().slice(0, 80);
    if (!next) throw new Error("会话名称不能为空");
    this.sessions.update(id, { title: next, titleLocked: true });
    this.emit("status");
  }

  /** 接力被用户拒绝：撤销还没启动过的记录。 */
  discardSession(id: string): void {
    this.sessions.remove(id);
    this.emit("status");
  }

  /** 用户删除进行中的会话，记录进入回收站。重启不会走这里。 */
  closeSession(id: string): void {
    this.sessions.update(id, { open: false, limitWait: undefined, stopped: undefined });
    this.emit("status");
  }

  /** 彻底删除回收站会话：先删虚拟机里的对话文件，成功后再删记录。 */
  async purgeSessions(ids: string[]): Promise<{ purged: string[]; warnings: string[] }> {
    if (!this.vm.running) throw new Error("虚拟机未运行，无法彻底删除会话");
    const unique = [...new Set(ids.map(String).filter(Boolean))];
    if (!unique.length) return { purged: [], warnings: [] };
    return this.locks.run(unique, async () => {
      const targets = unique.map((id) => {
        const record = this.sessions.get(id);
        if (!record) throw new Error("会话不存在");
        if (record.open) throw new Error("只能彻底删除回收站里的会话");
        return record;
      });
      for (const id of unique) this.purging.add(id);
      try {
        return await this.purgeRecords(targets);
      } finally {
        for (const id of unique) this.purging.delete(id);
      }
    });
  }

  private async purgeRecords(targets: SessionRecord[]): Promise<{ purged: string[]; warnings: string[] }> {
    const unique = targets.map((item) => item.id);
    const keep = this.sessions.list().filter((item) => !unique.includes(item.id));
    // 对话页会话在虚拟机里用的是 ACP 返回的 ID，清理和回报都按这个 ID。
    const guestId = (item: SessionRecord) =>
      item.ui === "chat" && item.nativeId && SESSION_ID.test(item.nativeId) ? item.nativeId : item.id;
    // 由终端会话转来、或修改消息之后换了原生会话的，原会话也要清理。
    const leftover = (item: SessionRecord) =>
      [...new Set([item.terminalId, ...(item.replacedIds ?? [])])].filter((id): id is string => !!id && id !== guestId(item));
    const recordIds = new Map(targets.map((item) => [guestId(item), item.id]));
    const leftovers = new Set<string>();
    const payload = {
      sessions: targets.flatMap((item) => {
        const target = {
          id: guestId(item),
          agent: item.agent,
          cli: item.cli,
          nativeId: item.nativeId,
          chainId: item.chainId,
          lastRunId: item.lastRunId,
          accountId: item.accountId,
        };
        const old = leftover(item).filter((id) => !recordIds.has(id) && !leftovers.has(id));
        for (const id of old) leftovers.add(id);
        return [...old.map((id) => ({ ...target, id, nativeId: id })), target];
      }),
      keep: keep.flatMap((item) => {
        const kept = {
          id: guestId(item),
          agent: item.agent,
          nativeId: item.nativeId,
          chainId: item.chainId,
        };
        return [kept, ...leftover(item).map((id) => ({ ...kept, id, nativeId: id }))];
      }),
    };
    let raw: string;
    try {
      raw = await this.exec(
        `${LIB}/node ${LIB}/purge.js ${quote(Buffer.from(JSON.stringify(payload)).toString("base64"))}`,
        { timeoutMs: 120_000 },
      );
    } catch (err) {
      const message = (err as Error).message;
      if (/purge\.js|No such file|Cannot find module|ENOENT/i.test(message)) {
        throw new Error("虚拟机内还没有清理组件，请重启虚拟机后再试");
      }
      throw err;
    }
    let result: PurgeResult;
    try {
      result = JSON.parse(raw.trim().split("\n").pop() ?? "") as PurgeResult;
    } catch {
      throw new Error("虚拟机返回的清理结果无效");
    }
    const purged: string[] = [];
    const warnings: string[] = [];
    const failed: string[] = [];
    for (const item of result.results ?? []) {
      if (leftovers.has(item.id)) {
        if (!item.ok) warnings.push(item.error || "原终端会话的记录没有删掉");
        continue;
      }
      if (item.ok) {
        const id = recordIds.get(item.id) ?? item.id;
        this.sessions.remove(id);
        purged.push(id);
        if (item.warning) warnings.push(item.warning);
      } else {
        failed.push(item.error || "删除失败");
      }
    }
    for (const item of targets) {
      if (item.ui === "chat" && purged.includes(item.id) && !this.chatRecords(item.chainId || item.id).length) {
        deleteChatItems(item.chainId || item.id);
      }
    }
    this.emit("status");
    if (failed.length) throw new Error(failed[0]);
    return { purged, warnings };
  }

  /** 停止进行中的会话但不归档。重启不会自动拉起。 */
  stopSession(id: string): void {
    const record = this.sessions.get(id);
    if (!record || !record.open) return;
    this.sessions.update(id, { stopped: true, limitWait: undefined });
    this.emit("status");
  }

  /**
   * 把终端会话转成对话页的会话。不传 id 时转换全部进行中的会话；传 id 时只转这一个并恢复为进行中。
   * 同一条接力链上的会话合成一个对话。读取失败的保持原样。调用前应先停掉对应的终端。
   */
  async convertToChat(id?: string): Promise<ConvertResult> {
    if (!this.vm.running) throw new Error("虚拟机未运行，无法读取会话记录");
    return this.locks.run(["convert-to-chat"], async () => {
      const result: ConvertResult = { converted: [], failed: [] };
      let targets: SessionRecord[];
      if (id) {
        const record = this.sessions.get(id);
        if (!record) throw new Error("找不到这个会话");
        if (record.ui === "chat") {
          this.setChatOpen(record.chainId || record.id, true);
          return { converted: [{ id, chainId: record.chainId || record.id, cwd: record.cwd }], failed: [] };
        }
        if (!convertible(record)) throw new Error("内置任务的会话只能在终端里继续");
        targets = [record];
      } else targets = this.sessions.list().filter((item) => item.open && convertible(item));

      const groups: SessionRecord[][] = [];
      const kind = (item: SessionRecord) => item.agent;
      for (const record of targets) {
        if (this.cliSessions.has(record.id) || record.limitWait?.owner === "cli") {
          result.failed.push({ id: record.id, title: record.title, error: "正在命令行里使用" });
          continue;
        }
        const group = groups.find(
          (items) => (items[0]!.chainId || items[0]!.id) === (record.chainId || record.id) && items[0]!.cwd === record.cwd && !items.some((item) => kind(item) === kind(record)),
        );
        if (group) group.push(record);
        else groups.push([record]);
      }
      for (const group of groups) {
        try {
          result.converted.push(...(await this.locks.run(group.map((item) => item.id), () => this.convertGroup(group, !!id))));
        } catch (err) {
          const error = (err as Error).message.replace(/^虚拟机命令失败（\d+）：/, "");
          this.log(`转换会话失败：${error}`);
          result.failed.push(...group.map((item) => ({ id: item.id, title: item.title, error })));
        }
      }
      return result;
    });
  }

  private async readTranscript(record: SessionRecord): Promise<ChainMember> {
    const origin: ChatOrigin = record.agent === "cursor" ? { agent: "cursor", cli: record.cli === "grok" ? "grok" : "cursor" } : { agent: record.agent };
    let source: string | undefined = record.id;
    if (record.agent === "codex") {
      source = await this.ensureCodexNative(record);
      // ensureCodexNative 会吞掉读取错误，这里再确认一次确实没有记录。
      if (!source) await this.listCodexThreads();
    }
    let transcript: Transcript = { missing: true, entries: [] };
    if (source) {
      if (!SESSION_ID.test(source)) throw new Error("会话 ID 无效");
      const account = /^[A-Za-z0-9_-]+$/.test(record.accountId) ? record.accountId : "";
      const raw = await this.exec(`${LIB}/node - cage-export`, { input: exportScript(LIB, origin.cli ?? origin.agent, source, account), timeoutMs: 90_000 });
      try {
        transcript = JSON.parse(raw) as Transcript;
      } catch {
        throw new Error("虚拟机返回的会话记录无效");
      }
    }
    const imported = importTranscript(transcript, origin, record.id, record.createdAt);
    return { record, origin, imported, source: transcript.missing ? undefined : source };
  }

  private async convertGroup(group: SessionRecord[], restore: boolean): Promise<ConvertResult["converted"]> {
    const members: ChainMember[] = [];
    for (const item of group) {
      const record = this.sessions.get(item.id);
      if (!record || !convertible(record) || (!restore && !record.open)) continue;
      if (this.purging.has(record.id)) throw new Error("会话正在删除");
      members.push(await this.readTranscript(record));
    }
    const live = members.flatMap((member) => {
      const record = this.sessions.get(member.record.id);
      return record && convertible(record) && (restore || record.open) ? [{ ...member, record }] : [];
    });
    if (!live.length) return [];
    live.sort((a, b) => b.record.updatedAt - a.record.updatedAt);
    const latest = live[0]!.record;
    const taken = (chain: string) => this.chatRecords(chain).length > 0 || loadChatItems(chain).length > 0;
    const chainId = [latest.chainId || latest.id, latest.id].find((chain) => !taken(chain)) ?? randomUUID();
    const { items, seen } = mergeChain(live);
    const named = live.find((member) => member.record.titleLocked && member.record.title) ?? live.find((member) => member.record.title);
    const title = named?.record.title || live.find((member) => member.imported.title)?.imported.title || "";
    transaction(() => {
      saveChatItems(chainId, items.map((item, seq) => ({ seq, item })));
      for (const { record, origin, source } of live) {
        const native = source && resumesNatively(origin) ? source : undefined;
        this.sessions.update(
          record.id,
          {
            cli: origin.cli,
            ui: "chat",
            open: true,
            chainId,
            title,
            titleLocked: named?.record.titleLocked || undefined,
            nativeId: native,
            terminalId: source,
            seenSeq: native ? (seen.get(record.id) ?? 0) : 0,
            peerId: undefined,
            handoffBytes: undefined,
            receivedHandoff: undefined,
            handoffFromId: undefined,
            limitWait: undefined,
            stopped: undefined,
          },
          record.updatedAt,
        );
      }
    });
    this.emit("status");
    return live.map(({ record }) => ({ id: record.id, chainId, cwd: record.cwd }));
  }

  /** 在对话里执行一次内置任务：核对请求，给出这次的指令和模型。带 chainId 时接着原来的对话。 */
  prepareChatTask(request: BuiltinTask & { agent: Agent; chainId?: string }): PreparedTask {
    const { agent, action, mcpInstall, chainId } = request;
    if (!isAgent(agent)) throw new Error("只支持 claude、grok 或 codex");
    const model = builtinModel(agent, this.config.quickTasks);
    if (mcpInstall !== undefined) {
      if (action || chainId) throw new Error("MCP 安装要在新对话里进行");
      const error = mcpInstallError(mcpInstall);
      if (error) throw new Error(error);
      return { label: MCP_INSTALL_TITLE, prompt: mcpInstallPrompt(mcpInstall), model };
    }
    if (!isQuickAction(action)) throw new Error("快捷操作无效");
    if (isDeployAction(action) && !this.config.hostBridge.hostBuild) throw new Error("部署需要先开启“在 Mac 上编译和安装”");
    if (chainId) {
      const previous = this.requireChat(chainId).find((item) => item.action)?.action;
      if (!previous || quickTaskOf(previous) !== quickTaskOf(action)) throw new Error(`这个对话不是用来${ACTION_TITLE[action]}的`);
    }
    const options = this.promptOptions(request);
    return { label: taskLabel(action, options), prompt: actionPrompt(action, this.config.hostBridge.hostBuild, options), model };
  }

  async startChat(request: ChatStartRequest): Promise<ChatStart> {
    const { agent } = request;
    if (!isAgent(agent)) throw new Error("只支持 claude、grok 或 codex");
    if (request.action && !isQuickAction(request.action)) throw new Error("快捷操作无效");
    const cli = this.sessionCli({ agent });
    await this.serial(() => this.syncAccountTargets());
    this.requireOpen(agent);
    if (agent === "claude") await this.restoreClaudeIfReplaced();
    if (agent === "cursor") await this.ensureGrokCli();
    const records = request.chainId ? this.chatRecords(request.chainId) : [];
    if (request.chainId && !records.length) throw new Error("找不到这个对话");
    if (records.some((item) => this.purging.has(item.id))) throw new Error("这个对话正在删除");
    const existing = records.find((item) => item.agent === agent && item.cli === cli);
    const cwd = this.mountedCwd(records[0]?.cwd ?? (request.mcpInstall ? GENERAL_AGENT_DIR : request.cwd));
    // 换工具接手后仍是内置任务。
    const action = records.length ? records.find((item) => item.action)?.action : request.action;
    const mcpInstall = records.length ? records.some((item) => item.mcpInstall) : !!request.mcpInstall;
    const current = this.accounts.current(agent);
    // 续接跟当前账号走；新会话优先挑没有在等额度恢复的账号。
    const preferred = current?.loggedIn ? current : this.loggedInAccount(agent);
    const account = existing ? preferred : (this.accounts.candidates(agent)[0] ?? preferred);
    if (!account) throw new Error(`还没有已登录的 ${AGENT_LABEL[agent]} 账号，请先添加并登录`);
    const sessionId = existing?.id ?? randomUUID();
    const chainId = request.chainId ?? sessionId;
    const accountId = account.id;
    transaction(() => {
      this.accounts.use(accountId);
      if (existing) this.sessions.update(sessionId, { accountId, open: true });
      else {
        this.sessions.add({
          id: sessionId,
          agent,
          cli,
          ui: "chat",
          cwd,
          title: records[0]?.title ?? (action ? sessionTitle(action) : mcpInstall ? MCP_INSTALL_TITLE : ""),
          ...(records[0]?.titleLocked || action || mcpInstall ? { titleLocked: true } : {}),
          ...(action ? { action } : {}),
          ...(mcpInstall ? { mcpInstall: true } : {}),
          accountId,
          chainId,
        });
      }
    });
    const seedFrom = existing && existing.accountId !== accountId ? existing.accountId : "";
    const extra = ["--acp", ...(cli ? ["--cli", cli] : []), ...(seedFrom ? ["--seed-from", seedFrom] : [])];
    return {
      sessionId,
      chainId,
      agent,
      cli,
      cwd,
      accountId,
      accountName: account.name,
      remoteCommand: this.remote(cwd, agent, account, extra, action && GIT_TASKS.includes(quickTaskOf(action)) ? gitIdentityEnv(cwd) : []),
      nativeId: existing?.nativeId,
      seenSeq: existing?.seenSeq ?? 0,
      context: existing?.context,
      additionalDirectories: this.vm.mountedDependencies,
      rewind: true,
      ...(action || mcpInstall ? { builtin: { model: builtinModel(agent, this.config.quickTasks) } } : {}),
    };
  }

  /** 只为读取工具的模型和配置而启动，不建会话记录，也不切换账号。 */
  async probeChat(request: ChatStartRequest): Promise<ChatStart> {
    const { agent } = request;
    if (!isAgent(agent)) throw new Error("只支持 claude、grok 或 codex");
    const cli = this.sessionCli({ agent });
    await this.serial(() => this.syncAccountTargets());
    this.requireOpen(agent);
    if (agent === "cursor") await this.ensureGrokCli();
    const cwd = this.mountedCwd(request.cwd);
    const current = this.accounts.current(agent);
    const account = current?.loggedIn ? current : this.loggedInAccount(agent);
    if (!account) throw new Error(`还没有已登录的 ${AGENT_LABEL[agent]} 账号`);
    return {
      sessionId: "",
      chainId: "",
      agent,
      cli,
      cwd,
      accountId: account.id,
      accountName: account.name,
      remoteCommand: this.remote(cwd, agent, account, ["--acp", ...(cli ? ["--cli", cli] : [])]),
      seenSeq: 0,
      additionalDirectories: [],
    };
  }

  async chatAdapters(): Promise<{ ready: boolean }> {
    return { ready: (await this.vm.adaptersReady?.()) ?? true };
  }

  /** 多个对话同时首次使用时只装一次。 */
  async installChatAdapters(agent: Agent): Promise<void> {
    this.requireOpen(agent);
    this.adapterJob ??= (async () => {
      this.log("正在安装对话适配器");
      await this.vm.installAdapters?.(() => undefined);
      this.log("对话适配器安装完成");
    })().finally(() => {
      this.adapterJob = undefined;
    });
    await this.adapterJob;
  }

  private chatRecords(chainId: string): SessionRecord[] {
    return this.sessions.list().filter((item) => item.ui === "chat" && (item.chainId || item.id) === chainId);
  }

  private requireChat(chainId: string): SessionRecord[] {
    const records = this.chatRecords(chainId);
    if (!records.length) throw new Error("找不到这个对话");
    return records;
  }

  /** ACP 会话建好、每轮结束时记下状态。title 是自动标题，用户改过名称后忽略。 */
  updateChatSession(id: string, patch: { nativeId?: string; seenSeq?: number; title?: string; context?: ChatContext }): void {
    const record = this.sessions.get(id);
    if (!record || record.ui !== "chat") throw new Error("找不到这个对话");
    this.sessions.update(id, {
      ...(patch.nativeId !== undefined ? { nativeId: patch.nativeId } : {}),
      ...(patch.seenSeq !== undefined ? { seenSeq: patch.seenSeq } : {}),
      ...(patch.context ? { context: patch.context } : {}),
    });
    const title = patch.title?.trim().slice(0, 80);
    if (title) {
      for (const item of this.chatRecords(record.chainId || record.id)) {
        if (!item.titleLocked && item.title !== title) this.sessions.update(item.id, { title }, item.updatedAt);
      }
    }
    this.emit("status");
  }

  /**
   * 修改第 seq 条消息：原生会话已经退回到它之前，这里删掉它和之后的历史，换上退回后的原生会话。
   * 同一段对话里其他工具的会话要是见过被删的内容，就不再续接，下次用时带着保留的历史重开。
   */
  rewindChat(id: string, change: { seq: number; nativeId: string; seenSeq: number; title?: string }): void {
    const record = this.sessions.get(id);
    if (!record || record.ui !== "chat") throw new Error("找不到这个对话");
    const { seq, nativeId, seenSeq } = change;
    if (!Number.isInteger(seq) || seq < 0 || !Number.isInteger(seenSeq) || seenSeq < 0 || seenSeq > seq || !nativeId) throw new Error("修改消息的位置无效");
    const chainId = record.chainId || record.id;
    const replaced = (item: SessionRecord, next?: string) => {
      const ids = [...(item.replacedIds ?? [])];
      if (item.nativeId && item.nativeId !== next && SESSION_ID.test(item.nativeId) && !ids.includes(item.nativeId)) ids.push(item.nativeId);
      return ids.length ? { replacedIds: ids } : {};
    };
    const context = (item: SessionRecord) => (item.context ? { context: item.context.compact ? { compact: item.context.compact } : {} } : {});
    const title = change.title?.trim().slice(0, 80);
    transaction(() => {
      const removed = loadChatItems(chainId).filter((entry) => entry.seq >= seq);
      truncateChatItems(chainId, seq);
      for (const item of this.chatRecords(chainId)) {
        const renamed = title && !item.titleLocked ? { title } : {};
        if (item.id === id) this.sessions.update(id, { nativeId, seenSeq, ...replaced(item, nativeId), ...context(item), ...renamed });
        else if ((item.seenSeq ?? 0) > seq || removed.some((entry) => sameTool(entry.item, item))) {
          this.sessions.update(item.id, { nativeId: undefined, seenSeq: 0, ...replaced(item), ...context(item), ...renamed }, item.updatedAt);
        } else if (title && !item.titleLocked) this.sessions.update(item.id, renamed, item.updatedAt);
      }
    });
    this.emit("status");
  }

  chatItems(chainId: string): ChatEntry[] {
    return loadChatItems(chainId);
  }

  saveChat(chainId: string, entries: ChatEntry[]): void {
    this.requireChat(chainId);
    saveChatItems(chainId, entries);
  }

  saveChatTexts(chainId: string, texts: Record<string, string>): void {
    this.requireChat(chainId);
    saveChatTexts(chainId, texts);
  }

  chatText(chainId: string, id: string): { text: string | null } {
    return { text: loadChatText(chainId, id) ?? null };
  }

  setChatTitle(chainId: string, title: string): void {
    const next = title.trim().slice(0, 80);
    if (!next) throw new Error("会话名称不能为空");
    for (const item of this.requireChat(chainId)) this.sessions.update(item.id, { title: next, titleLocked: true }, item.updatedAt);
    this.emit("status");
  }

  /** 删除对话进回收站，或从回收站恢复。 */
  setChatOpen(chainId: string, open: boolean): void {
    for (const item of this.requireChat(chainId)) this.sessions.update(item.id, { open }, item.updatedAt);
    this.emit("status");
  }

  purgeChat(chainId: string): Promise<{ purged: string[]; warnings: string[] }> {
    return this.purgeSessions(this.requireChat(chainId).map((item) => item.id));
  }

  /** 手动换工具继续时的建议。不记额度冷却，账号状态用缓存，弹框可以立刻打开。 */
  async continueProposal(sessionId: string, agent: Agent): Promise<LimitProposal> {
    const record = this.sessions.get(sessionId);
    if (!record) throw new Error("找不到这个会话");
    if (record.ui === "chat") throw new Error("对话页的会话请在对话页继续");
    if (record.agent === agent) throw new Error("同一工具的会话请直接续接，接力只用于换工具");
    await this.serial(() => this.syncAccountTargets());
    const agents = await this.limitAgents(undefined, false);
    const group = agents.find((item) => item.agent === agent);
    const current = this.accounts.current(agent);
    const preferred =
      (current && group?.accounts.find((item) => item.id === current.id)) ||
      group?.accounts.find((item) => item.available) ||
      group?.accounts[0];
    if (record.agent === "codex") await this.ensureCodexNative(record);
    const latest = this.sessions.get(record.id) ?? record;
    const canResume = !(latest.agent === "codex" && !latest.nativeId);
    return {
      action: "choose",
      sessionId: latest.id,
      chain: latest.chainId || latest.id,
      agent: latest.agent,
      cwd: latest.cwd,
      title: latest.title,
      accountId: latest.accountId,
      accountName: this.accounts.list().find((item) => item.id === latest.accountId)?.name ?? latest.accountId,
      resetAt: null,
      canResume,
      suggested: preferred ? { agent, accountId: preferred.id, target: "current", carry: true } : { agent, accountId: "", target: "current", carry: true },
      agents,
      sessions: this.sessions
        .list()
        .filter((item) => item.cwd === record.cwd && item.id !== record.id && item.ui !== "chat")
        .map((item) => ({ id: item.id, agent: item.agent, title: item.title, open: item.open })),
    };
  }

  async reportLimit(report: LimitReport): Promise<LimitProposal> {
    // 只有记录改写需要和同一会话的其他操作排队；生成建议要查额度，不占着锁。
    const known = this.sessions.findNative(report.agent, report.sessionId);
    const { sessionId, resetAt } = await this.locks.run([report.recordId, report.sessionId, known?.id], () => this.recordLimit(report));
    return this.buildProposal(sessionId, report, resetAt);
  }

  /** 记下账号冷却和会话的等待状态。 */
  private async recordLimit(report: LimitReport): Promise<{ sessionId: string; resetAt: number | null }> {
    transaction(() => {
      this.accounts.markLimited(report.accountId, report.resetAt);
      for (const twin of this.accounts.twins(this.accounts.get(report.accountId))) {
        this.accounts.markLimited(twin.id, report.resetAt);
      }
    });
    const record =
      this.sessions.get(report.recordId || "") ||
      this.sessions.get(report.sessionId) ||
      this.sessions.findNative(report.agent, report.sessionId);
    if (record) {
      if (record.agent === "codex") this.rememberNative(record, report.sessionId !== record.id ? report.sessionId : record.nativeId);
      else if (report.recordId) this.sessions.rename(report.recordId, report.sessionId);
    }
    // 记录可能刚改过名。
    const current = record ? this.sessions.get(record.id) ?? this.sessions.get(report.sessionId) ?? record : undefined;
    if (current) {
      try {
        this.rememberHandoff(current, (await this.runState(current.lastRunId || "")).chainBytes);
      } catch {
        // 读不到本次运行状态时，仍按已保存的交接位置继续。
      }
    }
    const sessionId = current?.id ?? report.sessionId;
    const resetAt = this.accounts.get(report.accountId).cooldownUntil ?? report.resetAt;
    const latest = current ? this.sessions.get(sessionId) : undefined;
    // 等待期间用户停止或删除了会话，就不再挂等待状态。
    if (latest?.open && !latest.stopped) {
      this.sessions.update(sessionId, {
        limitWait: { accountId: report.accountId, resetAt, owner: report.owner ?? "desktop" },
      });
    }
    this.emit("status");
    return { sessionId, resetAt };
  }

  /** 重启后根据已保存的等待状态重建建议，不再重复记冷却。 */
  async waitProposal(sessionId: string, owner: LimitWait["owner"] = "desktop"): Promise<LimitProposal> {
    const record = this.sessions.get(sessionId);
    if (!record?.limitWait) throw new Error("这个会话没有在等待额度恢复");
    if (record.limitWait.owner !== owner) throw new Error("这个会话正由另一端等待额度恢复");
    return this.buildProposal(sessionId, {
      agent: record.agent,
      cwd: record.cwd,
      args: [],
      chain: record.chainId || record.id,
      accountId: record.limitWait.accountId,
      sessionId: record.id,
      resetAt: record.limitWait.resetAt,
      owner,
    }, record.limitWait.resetAt);
  }

  async continueSession(choice: ContinueRequest): Promise<Run> {
    // 调用时的快照：之后用户停止或删除了会话就放弃续接。
    const source = this.sessions.get(choice.sessionId);
    if (!source) throw new Error("找不到这个会话");
    const picked = choice.target === "current" || choice.target === "new" ? undefined : this.sessions.get(choice.target);
    return this.locks.run([source.id, picked?.id], () => this.continueFrom(choice, source, picked));
  }

  private async continueFrom(choice: ContinueRequest, before: SessionRecord, picked?: SessionRecord): Promise<Run> {
    if (before.agent === "codex") await this.ensureCodexNative(before);
    const source = this.stillWanted(before);
    if (picked) this.stillWanted(picked);
    this.requireOpen(choice.agent);
    const account = this.accounts.get(choice.accountId);
    if (account.agent !== choice.agent) throw new Error("账号与工具不匹配");
    if (!account.loggedIn) throw new Error(`账号 ${account.name} 尚未登录`);
    if (this.accounts.cooling(account)) throw new Error(`账号 ${account.name} 额度尚未恢复`);
    if (choice.target === "current" && choice.agent === source.agent) {
      const previousAccount = source.accountId;
      transaction(() => {
        this.accounts.use(account.id);
        this.sessions.update(source.id, { accountId: account.id, open: true, limitWait: undefined });
      });
      const resume = source.agent !== "codex" || !!source.nativeId;
      return this.buildRun(
        { agent: source.agent, cli: source.cli, cwd: this.mountedCwd(source.cwd), args: [] },
        account,
        { chain: source.chainId || source.id, sessionId: source.id, resume, seedFrom: previousAccount },
      );
    }
    const run = await this.switchTarget(choice, source, account, picked);
    // 换目标后原会话只停止，仍留在列表；本来就在回收站里的继续留在回收站。
    if (run.sessionId !== source.id) {
      this.sessions.update(source.id, source.open ? { stopped: true, limitWait: undefined } : { limitWait: undefined });
    }
    this.emit("status");
    return run;
  }

  /** 换到另一个会话继续：新建、接力链上的会话，或用户指定的已有会话。 */
  private async switchTarget(choice: ContinueRequest, source: SessionRecord, account: Account, picked?: SessionRecord): Promise<Run> {
    const carry = choice.target === "current" ? true : choice.carry;
    const args = choice.agent === source.agent ? [] : crossArgs(choice.agent, []);
    const cli = choice.agent === source.agent ? source.cli : undefined;
    const request: SessionRequest = { agent: choice.agent, cli, cwd: source.cwd, args };
    const chain = source.chainId || source.id;
    if (choice.target === "new" || (choice.target === "current" && !carry)) {
      if (carry) return this.handoffRun(source, request, account, chain, { forceNew: true });
      return this.startFresh(choice.agent, source.cwd, account, args);
    }
    if (choice.target === "current") return this.handoffRun(source, request, account, chain);
    const target = this.sessions.get(choice.target);
    if (!target || target.agent !== choice.agent || target.cwd !== source.cwd) throw new Error("找不到要继续的会话");
    if (carry) return this.handoffRun(source, { ...request, cli: target.cli ?? cli }, account, chain, { targetId: target.id });
    if (target.agent === "codex") await this.ensureCodexNative(target);
    this.stillWanted(source);
    const latest = this.stillWanted(picked ?? target);
    transaction(() => {
      this.accounts.use(account.id);
      this.sessions.update(latest.id, { accountId: account.id, open: true, limitWait: undefined });
    });
    const resume = latest.agent !== "codex" || !!latest.nativeId;
    return this.buildRun(
      { agent: latest.agent, cli: latest.cli, cwd: this.mountedCwd(latest.cwd), args: resume && latest.agent !== "codex" ? ["--resume", latest.id] : [] },
      account,
      { chain: latest.chainId || latest.id, sessionId: latest.id, resume, seedFrom: "" },
    );
  }

  resumeLimit(sessionId: string): Promise<ResumeLimitResult> {
    return this.locks.run([sessionId], () => this.tryResume(sessionId));
  }

  private async tryResume(sessionId: string): Promise<ResumeLimitResult> {
    const record = this.sessions.get(sessionId);
    if (!record?.limitWait) return { ready: false, reason: "没有等待中的额度", resetAt: null };
    if (!record.open) return { ready: false, reason: "会话已结束", resetAt: null };
    const resetAt = record.limitWait.resetAt;
    if (record.agent === "codex") await this.ensureCodexNative(record);
    if (record.agent === "codex" && !this.sessions.get(record.id)?.nativeId) {
      return { ready: false, reason: "Codex 会话缺少可续接的 ID，请手动处理", resetAt };
    }
    try {
      this.requireOpen(record.agent);
    } catch (err) {
      return { ready: false, reason: (err as Error).message, resetAt };
    }
    let refreshed: Account;
    try {
      refreshed = await this.refreshUsage(record.limitWait.accountId);
    } catch (err) {
      return { ready: false, reason: (err as Error).message, resetAt };
    }
    if (refreshed.usageError) return { ready: false, reason: refreshed.usageError, resetAt };
    if (!refreshed.loggedIn || this.accounts.cooling(refreshed)) {
      return { ready: false, reason: "额度尚未恢复", resetAt: refreshed.cooldownUntil ?? resetAt };
    }
    // 查额度期间可能已经换号、取消等待或删除会话。
    const latest = this.sessions.get(record.id);
    if (!latest?.limitWait || latest.limitWait.accountId !== refreshed.id) return { ready: false, reason: "没有等待中的额度", resetAt: null };
    if (!latest.open) return { ready: false, reason: "会话已结束", resetAt: null };
    const account = this.accounts.get(latest.limitWait.accountId);
    transaction(() => {
      this.sessions.update(latest.id, { limitWait: undefined, accountId: account.id, open: true });
      this.accounts.use(account.id);
    });
    const resume = latest.agent !== "codex" || !!latest.nativeId;
    const run = this.buildRun(
      { agent: latest.agent, cli: latest.cli, cwd: this.mountedCwd(latest.cwd), args: [] },
      account,
      { chain: latest.chainId || latest.id, sessionId: latest.id, resume, seedFrom: "", quotaResume: true },
    );
    this.emit("status");
    return { ready: true, run };
  }

  abandonWait(sessionId: string): void {
    this.sessions.update(sessionId, { limitWait: undefined });
    this.emit("status");
  }

  private startFresh(agent: Agent, cwd: string, account: Account, args: string[]): Run {
    const cli = this.sessionCli({ agent });
    const sessionId = randomUUID();
    transaction(() => {
      this.accounts.use(account.id);
      this.sessions.add({ id: sessionId, agent, cli, cwd, title: "", accountId: account.id, chainId: sessionId });
    });
    return this.buildRun({ agent, cli, cwd: this.mountedCwd(cwd), args }, account, {
      chain: sessionId,
      sessionId,
      resume: false,
      seedFrom: "",
    });
  }

  private async buildProposal(sessionId: string, report: LimitReport, resetAt: number | null): Promise<LimitProposal> {
    await this.serial(() => this.syncAccountTargets());
    const record = this.sessions.get(sessionId);
    if (record?.agent === "codex") await this.ensureCodexNative(record);
    const latest = record ? this.sessions.get(record.id) ?? record : undefined;
    const account = this.accounts.get(report.accountId);
    const canResume = !(report.agent === "codex" && !latest?.nativeId);
    const agents = await this.limitAgents(report.accountId, true);
    const suggested = this.suggestChoice(report.agent, report.accountId, agents);
    const waitReason = !canResume
      ? "Codex 会话缺少可续接的 ID，请手动处理"
      : this.config.switchMode === "off"
        ? "额度已用完；切换处于关闭状态，等待原账号额度恢复"
        : !suggested
          ? "没有可用的备用账号，等待原账号额度恢复"
          : undefined;
    const action = this.config.switchMode === "off" || !suggested ? "wait" : "choose";
    return {
      action,
      reason: waitReason,
      sessionId,
      chain: record?.chainId || report.chain,
      agent: report.agent,
      cwd: record?.cwd ?? report.cwd,
      title: record?.title ?? "",
      accountId: account.id,
      accountName: account.name,
      resetAt,
      canResume,
      suggested,
      agents,
      sessions: this.sessions
        .list()
        .filter((item) => item.cwd === (record?.cwd ?? report.cwd) && item.id !== sessionId)
        .map((item) => ({ id: item.id, agent: item.agent, title: item.title, open: item.open })),
    };
  }

  private suggestChoice(from: Agent, exclude: string, agents: LimitAgentOption[]): LimitChoice | null {
    const same = agents.find((item) => item.agent === from)?.accounts.find((item) => item.available && item.id !== exclude);
    if (same) return { agent: from, accountId: same.id, target: "current", carry: true };
    for (const agent of this.handoffCandidates(from)) {
      const next = agents.find((item) => item.agent === agent)?.accounts.find((item) => item.available);
      if (next) return { agent, accountId: next.id, target: "current", carry: true };
    }
    return null;
  }

  private async limitAgents(exclude?: string, refresh = true): Promise<LimitAgentOption[]> {
    const excluded = exclude ? this.accounts.get(exclude) : undefined;
    const twins = new Set(excluded ? this.accounts.twins(excluded).map((item) => item.id) : []);
    const options: LimitAgentOption[] = [];
    for (const agent of AGENTS) {
      let reason: string | undefined;
      try {
        this.requireOpen(agent);
      } catch (err) {
        reason = (err as Error).message;
      }
      const accounts: LimitAccountOption[] = [];
      for (const account of this.accounts.list(agent)) {
        if (!account.loggedIn) {
          accounts.push({ id: account.id, name: account.name, available: false, reason: "尚未登录" });
          continue;
        }
        if (exclude && (account.id === exclude || twins.has(account.id))) {
          accounts.push({ id: account.id, name: account.name, available: false, reason: "当前账号或同一登录身份" });
          continue;
        }
        if (reason) {
          accounts.push({ id: account.id, name: account.name, available: false, reason });
          continue;
        }
        const refreshed = refresh ? await this.refreshUsage(account.id).catch(() => account) : account;
        const available = refreshed.loggedIn && !this.accounts.cooling(refreshed);
        accounts.push({
          id: account.id,
          name: account.name,
          available,
          reason: available ? undefined : this.accounts.cooling(refreshed) ? "额度尚未恢复" : "当前不可用",
        });
      }
      options.push({
        agent,
        available: !reason && accounts.some((item) => item.available),
        reason: reason ?? (accounts.some((item) => item.available) ? undefined : "没有可用账号"),
        accounts,
      });
    }
    return options;
  }

  /** 当前工具之后按配置顺序轮转，跳过自己。 */
  private handoffCandidates(from: Agent): Agent[] {
    const order = this.config.handoffOrder;
    const start = Math.max(0, order.indexOf(from));
    return [...order.slice(start + 1), ...order.slice(0, start)].filter((agent) => agent !== from);
  }

  /** 依次复查候选账号的额度，返回第一个还能用的。 */
  private async nextAccount(agent: Agent, exclude: string[]): Promise<Account | undefined> {
    const tried = [...exclude];
    for (;;) {
      const next = this.accounts.candidates(agent, tried)[0];
      if (!next) return undefined;
      tried.push(next.id);
      const refreshed = await this.refreshUsage(next.id);
      if (refreshed.loggedIn && !this.accounts.cooling(refreshed)) return refreshed;
    }
  }

  /** 读取 run.js 以 75 退出时写下的结果；顺带记下标题，续接后的提示词不能当标题。 */
  async runResult(runId: string, sessionId: string): Promise<{ sessionId: string; resetAt: number | null }> {
    if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Error("运行编号无效");
    return this.locks.run([sessionId], () => this.readResult(runId, sessionId));
  }

  private async readResult(runId: string, sessionId: string): Promise<{ sessionId: string; resetAt: number | null }> {
    const record = this.sessions.get(sessionId);
    let result: { sessionId: string; resetAt: number | null };
    try {
      const out = await this.exec(`cat ~/.cage/runs/${runId}.result.json`, { timeoutMs: 20_000 });
      result = JSON.parse(out) as { sessionId: string; resetAt: number | null };
    } catch {
      // 监督进程若把限流误报成信号退出，不会写 result.json，改从运行状态和额度补。
      const state = await this.runState(runId).catch(() => ({}) as SessionState);
      const account = record ? this.accounts.get(record.accountId) : undefined;
      const quota = exhausted((state.windows ?? account?.windows ?? []) as UsageWindow[]);
      result = { sessionId: state.sessionId || sessionId, resetAt: quota.resetAt ?? account?.cooldownUntil ?? null };
    }
    if (record) {
      const state = await this.runState(runId).catch(() => ({}) as SessionState);
      const latest = this.sessions.get(record.id);
      if (latest && this.superseded(latest, runId)) {
        // 旧运行的结果不再改标题和交接位置，只补上缺失的 Codex ID。
        if (!latest.nativeId) this.rememberNative(latest, result.sessionId);
      } else if (latest) {
        this.rememberNative(latest, result.sessionId);
        this.rememberHandoff(latest, state.chainBytes);
        if (!latest.titleLocked && !latest.title && state.title) this.sessions.update(latest.id, { title: state.title });
      }
      if (record.agent === "codex") return { sessionId: record.id, resetAt: result.resetAt };
    }
    return result;
  }

  /** CLI 以非 75 退出时，仍可能是额度耗尽：运行状态、用量或冷却都能说明。 */
  async runLimited(runId: string, sessionId: string, accountId: string): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Error("运行编号无效");
    const record = this.sessions.get(sessionId);
    const id = accountId || record?.accountId || "";
    let state: SessionState = {};
    try {
      state = await this.runState(runId);
    } catch {
      state = {};
    }
    if (state.rateLimitedAt) return true;
    if (exhausted((state.windows ?? []) as UsageWindow[]).full) return true;
    if (!id) return false;
    try {
      const account = await this.refreshUsage(id);
      return exhausted((account.windows ?? []) as UsageWindow[]).full || this.accounts.cooling(account);
    } catch {
      try {
        return this.accounts.cooling(this.accounts.get(id));
      } catch {
        return false;
      }
    }
  }

  /** 用对应 CLI 列出该工具当前账号可用的模型。 */
  async listModels(agent: Agent): Promise<{ agent: Agent; models: { id: string; name: string }[] }> {
    if (!isAgent(agent)) throw new Error("工具类型无效");
    if (!this.vm.running) throw new Error("虚拟机未运行");
    await this.serial(() => this.syncAccountTargets());
    this.requireOpen(agent);
    const account = this.loggedInAccount(agent);
    if (!account) throw new Error(`还没有已登录的 ${AGENT_LABEL[agent]} 账号`);
    const cached = this.modelCache.get(agent);
    if (cached && Date.now() - cached.at < 60_000) return { agent, models: cached.models };
    const pending = this.modelJobs.get(agent);
    if (pending) return pending;
    const job = this.queryModels(agent, account).finally(() => this.modelJobs.delete(agent));
    this.modelJobs.set(agent, job);
    return job;
  }

  private async queryModels(agent: Agent, account: Account): Promise<{ agent: Agent; models: { id: string; name: string }[] }> {
    let result: { models?: { id?: string; name?: string }[]; error?: string };
    try {
      const out = await this.exec(`${LIB}/node ${LIB}/models.js ${account.agent} ${account.id}`, { timeoutMs: 45_000 });
      result = JSON.parse(out.trim().split("\n").pop() ?? "") as typeof result;
    } catch (err) {
      const message = (err as Error).message;
      if (/models\.js|No such file|Cannot find module|ENOENT/i.test(message)) {
        throw new Error("虚拟机内还没有模型列表组件，请重启虚拟机后再选择模型");
      }
      throw err;
    }
    if (result.error) throw new Error(result.error);
    const models = (result.models ?? []).flatMap((item) => (item.id ? [{ id: item.id, name: item.name || item.id }] : []));
    if (models.length === 0) throw new Error(`${AGENT_LABEL[agent]} 没有返回可用模型`);
    this.modelCache.set(agent, { at: Date.now(), models });
    return { agent, models };
  }

  async refreshUsage(id: string, manual = false): Promise<Account> {
    const pending = this.usageJobs.get(id);
    if (pending) return pending;
    const job = this.queryUsage(id, manual).finally(() => this.usageJobs.delete(id));
    this.usageJobs.set(id, job);
    return job;
  }

  private async queryUsage(id: string, manual: boolean): Promise<Account> {
    const account = this.accounts.get(id);
    this.requireOpen(account.agent);
    let result: Record<string, any>;
    try {
      const out = await this.exec(`${LIB}/node ${LIB}/usage.js ${account.agent} ${account.id}${manual ? " manual" : ""}`, { timeoutMs: 90_000 });
      result = JSON.parse(out.trim().split("\n").pop() ?? "") as Record<string, any>;
    } catch (err) {
      return this.accounts.update(id, { usageError: (err as Error).message, usageAt: Date.now() });
    }
    const patch: Partial<Account> = { usageError: result.error, usageAt: Date.now() };
    // 查询本身出错时保留原登录状态。
    if (result.loggedIn || !result.error) patch.loggedIn = !!result.loggedIn;
    if (result.loggedIn) {
      patch.identity = result.identity;
      patch.email = result.email;
      patch.windows = result.windows;
      // 重置次数这次没查到时沿用上次的；换了登录身份就不能沿用。
      if (result.resets) patch.resets = result.resets;
      else if (result.identity !== account.identity) patch.resets = undefined;
    } else if (!result.error) {
      patch.resets = undefined;
      // 换成 Grok CLI 后，旧版 Cursor CLI 留下的额度不再有效。
      if (account.agent === "cursor") patch.windows = [];
    }
    const quota = exhausted((result.windows ?? []) as UsageWindow[]);
    const updated = transaction(() => {
      // 查询期间可能刚记过限流，按最新的冷却时间判断。
      const latest = this.accounts.get(id);
      // 用量查询可能落后于 CLI 的限流信号，冷却未到期时不能因为旧额度把账号重新放出来。
      if (result.loggedIn && !result.error && !quota.full && (latest.cooldownUntil ?? 0) <= Date.now()) {
        patch.cooldownUntil = undefined;
      }
      this.accounts.update(id, patch);
      if (quota.full) this.accounts.markLimited(id, quota.resetAt);
      return this.accounts.get(id);
    });
    this.repairQuickAgents();
    this.emit("status");
    return updated;
  }

  /** 读取虚拟机 CPU、内存、磁盘和进程。并发请求共用同一次采集。 */
  vmStats(): Promise<HostVmStats> {
    if (this.statsJob) return this.statsJob;
    this.statsJob = this.collectVmStats().finally(() => {
      this.statsJob = undefined;
    });
    return this.statsJob;
  }

  private async collectVmStats(): Promise<HostVmStats> {
    if (!this.vm.running) throw new Error("虚拟机未运行");
    let raw: string;
    try {
      raw = await this.exec(`${LIB}/node ${LIB}/vmstat.js`, { timeoutMs: 20_000 });
    } catch (err) {
      const message = (err as Error).message;
      if (/vmstat\.js|No such file|Cannot find module|ENOENT/i.test(message)) {
        throw new Error("虚拟机内还没有监控组件，请重启虚拟机后再查看");
      }
      throw err;
    }
    const stats = JSON.parse(raw.trim().split("\n").pop() ?? "") as VmStats;
    return { ...stats, disk: { ...stats.disk, hostAllocatedBytes: hostDiskAllocated() } };
  }

  /** 结束 cage 用户的进程。校验 PID 与启动时间，防止 PID 复用误杀。 */
  async killVmProcess(pid: number, startTime: number, force = false): Promise<{ ok: true }> {
    if (!this.vm.running) throw new Error("虚拟机未运行");
    if (!Number.isInteger(pid) || pid <= 1) throw new Error("不能结束该进程");
    if (!Number.isFinite(startTime) || startTime < 0) throw new Error("结束进程参数无效");
    const args = ["kill", String(pid), String(startTime), force ? "force" : ""].filter(Boolean);
    try {
      await this.exec(`${LIB}/node ${LIB}/vmstat.js ${args.map(quote).join(" ")}`, { timeoutMs: 20_000 });
    } catch (err) {
      const message = (err as Error).message;
      if (/vmstat\.js|No such file|Cannot find module|ENOENT/i.test(message)) {
        throw new Error("虚拟机内还没有监控组件，请重启虚拟机后再试");
      }
      throw err;
    }
    return { ok: true };
  }

  /**
   * 切换当前账号。该工具已登录时，把它名下会话的账号一并改过去；
   * 正在跑的桌面会话由界面按新账号续接。
   */
  useAccount(id: string): { id: string; agent: Agent; name: string; sessions: string[] } {
    const { account, moved } = transaction(() => {
      const account = this.accounts.get(id);
      this.accounts.use(id);
      const moved = account.loggedIn
        ? this.sessions.list().filter((record) => record.agent === account.agent && (record.accountId !== account.id || record.limitWait))
        : [];
      for (const record of moved) this.sessions.update(record.id, { accountId: account.id, limitWait: undefined });
      return { account, moved };
    });
    for (const record of moved) {
      if (record.accountId && record.accountId !== account.id) this.accountSwitchFrom.set(record.id, record.accountId);
    }
    this.emit("status");
    return { id: account.id, agent: account.agent, name: account.name, sessions: moved.map((record) => record.id) };
  }

  /** 登录流程在调用方的终端里运行，登录页在虚拟机浏览器里完成。 */
  async loginCommand(agent: Agent, name: string): Promise<{ account: Account; remoteCommand: string }> {
    const account = this.accounts.find(agent, name) ?? this.accounts.add(agent, name);
    await this.serial(async () => {
      await this.prepareAgent(agent);
      if (this.targets?.[agent]?.state === "passed" && !this.targets[agent]?.skipped) await this.installOne(agent);
    });
    this.requireOpen(agent);
    if (agent === "cursor") await this.ensureGrokCli();
    const cli = this.sessionCli({ agent });
    return { account, remoteCommand: this.remote("/home/cage", agent, account, ["--login", ...(cli ? ["--cli", cli] : [])]) };
  }

  status() {
    return {
      phase: this.phase,
      message: this.message,
      gate: {
        mode: this.gate.mode,
        reason: this.gate.reason,
        expiresAt: this.gate.expiresAt,
        connections: this.gate.connectionCount,
        counters: this.gate.counters,
        suspended: this.gate.suspensionReasons(),
      },
      exit: this.exit ?? null,
      report: this.report ?? null,
      targets: this.targets ?? null,
      blocked: this.gate.blockedAgents(),
      lastCheckAt: this.lastCheckAt,
      nextCheckAt: this.nextCheckAt,
      vm: {
        running: this.vm.running,
        installed: this.installed,
        install: this.installs,
        workspaces: this.vm.mountedWorkspaces,
        dependencies: this.vm.mountedDependencies,
        needsRestart: this.needsRestart(),
        liveShares: this.liveShares(),
        appliedCpus: this.vm.appliedCpus,
        appliedMemoryMiB: this.vm.appliedMemoryMiB,
        appliedDiskGiB: this.vm.appliedDiskGiB,
        appliedSwapGiB: this.vm.appliedSwapGiB,
        extras: this.extras,
      },
      vmLimits: vmLimits(undefined, undefined, this.config.vm.diskGiB),
      suggestedDependencies: suggestedDependencies(),
      // 版本号要先于配置读取：万一中间被改过，只会让提交按冲突重试，不会覆盖。
      configRevision: documentRevision(CONFIG_DOCUMENT),
      config: this.config,
      mcp: loadMcp().map((server) => maskMcp(server, this.mcpOauth.authorized(server))),
      accounts: this.accounts.list().map((account) => ({
        ...account,
        current: this.accounts.current(account.agent)?.id === account.id,
        cooling: this.accounts.cooling(account),
      })),
      // 对话页的记录单独给，终端会话的列表、历史和回收站都不用再过滤。
      sessions: this.sessions.list().filter((item) => item.ui !== "chat"),
      chatSessions: this.sessions.list().filter((item) => item.ui === "chat"),
      ports: this.ports.list(),
      channel: this.channel,
      traffic: this.gate.traffic,
      latency: this.gate.latency,
      logs: this.logs.slice(-50),
    };
  }
}

export type Status = ReturnType<Daemon["status"]>;

export type { VmProcess, VmStats };
export type HostVmStats = VmStats & { disk: VmStats["disk"] & { hostAllocatedBytes: number | null } };

function hostDiskAllocated(): number | null {
  try {
    const stat = fs.statSync(path.join(paths.vm, "disk.raw"));
    return stat.blocks * 512;
  } catch {
    return null;
  }
}
