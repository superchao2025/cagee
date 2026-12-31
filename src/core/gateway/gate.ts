import { EventEmitter } from "node:events";
import net from "node:net";
import { agentForHost, installDomains, isPublicIPv4, isPublicName, matchesDomain, type Agent } from "./policy";
import { hostAddresses, type Target } from "./upstream";

export type GateMode = "closed" | "checking" | "open" | "install";

export const PROBE_HOST = "198.18.0.254";

/** 放行租约：到期前会提前复核，通过则续期；检查本身可能超过一分钟，租约必须留足余量。 */
export const LEASE_MS = { checking: 5 * 60_000, open: 5 * 60_000, install: 5 * 60_000 };
/** 复核进行中把到期时间至少推后这么久，避免检查尚未结束就断网。 */
export const HOLD_MS = { recheck: 2 * 60_000, install: 2 * 60_000 };
/** 无法验证时最多暂停这么久，超过仍验证不了才断开。 */
export const SUSPEND_MS = 60_000;

/** 暂停范围：整网，或某个工具的域名。 */
export type SuspendScope = "all" | Agent;

interface Suspension {
  reason: string;
  deadlineMono: number;
  deadlineWall: number;
}

/** 一条放行中的转发：虚拟机一侧和上游一侧。 */
interface Link {
  host: string;
  client: net.Socket;
  upstream: net.Socket;
}

const normalizeHost = (host: string) => host.toLowerCase().replace(/\.$/, "");

export interface Counters {
  tcpDenied: number;
  udpDenied: number;
  ipv6Denied: number;
  privateDenied: number;
  dnsDenied: number;
  probeTcp: number;
  probeDns: number;
  faultTcp: number;
  faultDns: number;
}

const zeroCounters = (): Counters => ({
  tcpDenied: 0,
  udpDenied: 0,
  ipv6Denied: 0,
  privateDenied: 0,
  dnsDenied: 0,
  probeTcp: 0,
  probeDns: 0,
  faultTcp: 0,
  faultDns: 0,
});

export type Verdict = { allow: true; route: "probe" | "upstream" } | { allow: false; reason: string };

export interface Clock {
  mono(): number;
  wall(): number;
}

const realClock: Clock = {
  mono: () => Number(process.hrtime.bigint() / 1_000_000n),
  wall: () => Date.now(),
};

const MAX_CONNECTIONS = 2048;

/**
 * 出网门禁。运行在宿主进程中，虚拟机内的任何进程（包括 root）都改不了它。
 * 默认关闭；放行是有时限的租约。到期前复核，通过则续期并保持连接；不通过或逾期未复核才断开。
 */
export class Gate extends EventEmitter {
  mode: GateMode = "closed";
  reason = "等待关键检查";
  epoch = 0;
  reportId: string | null = null;
  fault = false;
  counters: Counters = zeroCounters();
  /** 经上游转发的累计字节数。 */
  traffic = { up: 0, down: 0 };
  /** 最近一次经上游建立连接的耗时（毫秒）。 */
  latency: number | null = null;
  private deadlineMono = 0;
  private deadlineWall = 0;
  private connections = new Set<net.Socket>();
  /** 已放行连接对应的目标主机，用来在某个工具被限制时只断开它的连接。 */
  private hosts = new Map<net.Socket, string>();
  /** 目标域名检查未通过的工具：只拦它的域名，不影响整网。 */
  private blocked = new Map<Agent, string>();
  private suspensions = new Map<SuspendScope, Suspension>();
  private links = new Set<Link>();
  /** 暂停期间排队的新连接。 */
  private waiting = new Set<() => void>();
  private abort = new AbortController();
  private timer: NodeJS.Timeout | undefined;

  constructor(private clock: Clock = realClock) {
    super();
  }

  get signal(): AbortSignal {
    return this.abort.signal;
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  get expiresAt(): number | null {
    return this.mode === "closed" ? null : this.deadlineWall;
  }

  private transition(mode: GateMode, reason: string): number {
    this.mode = mode;
    this.reason = reason;
    this.epoch += 1;
    this.fault = false;
    this.abort.abort();
    this.abort = new AbortController();
    for (const socket of this.connections) socket.destroy();
    this.connections.clear();
    this.hosts.clear();
    this.links.clear();
    this.suspensions.clear();
    this.flow();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (mode !== "closed") {
      const lease = LEASE_MS[mode];
      this.deadlineMono = this.clock.mono() + lease;
      this.deadlineWall = this.clock.wall() + lease;
      // 轮询而不是单次定时器：休眠唤醒后两个时钟都要重新核对。
      this.timer = setInterval(() => this.expireIfNeeded(), 1_000);
      this.timer.unref();
    }
    this.emit("change", this.mode);
    return this.epoch;
  }

  private expired(): boolean {
    return this.clock.mono() >= this.deadlineMono || this.clock.wall() >= this.deadlineWall;
  }

  /** `expired` 事件只表示租约或暂停期限自己到期；主动 close() 不会触发，避免暂停后又被自动恢复。 */
  expireIfNeeded(): void {
    if (this.mode === "closed") return;
    if (this.expired()) {
      this.close("复核逾期");
      this.emit("expired");
      return;
    }
    const mono = this.clock.mono();
    const wall = this.clock.wall();
    for (const [scope, item] of this.suspensions) {
      if (mono < item.deadlineMono && wall < item.deadlineWall) continue;
      if (scope === "all") {
        this.close(`超过 ${SUSPEND_MS / 1000} 秒仍无法验证：${item.reason}`);
        this.emit("expired");
        return;
      }
      this.suspensions.delete(scope);
      this.blocked.set(scope, item.reason);
      this.dropBlocked();
      this.flow();
    }
  }

  /**
   * 暂时无法验证时停止转发但保留连接，恢复后原连接继续传输。只在放行状态下有效。
   * 重复暂停不重新计时。
   */
  suspend(reason: string, scope: SuspendScope = "all"): boolean {
    this.expireIfNeeded();
    if (this.mode !== "open") return false;
    const current = this.suspensions.get(scope);
    if (current) current.reason = reason;
    else {
      this.suspensions.set(scope, {
        reason,
        deadlineMono: this.clock.mono() + SUSPEND_MS,
        deadlineWall: this.clock.wall() + SUSPEND_MS,
      });
      this.flow();
    }
    return true;
  }

  resume(scope: SuspendScope = "all"): void {
    this.expireIfNeeded();
    if (this.suspensions.delete(scope)) this.flow();
  }

  suspensionReasons(): Partial<Record<SuspendScope, string>> {
    return Object.fromEntries([...this.suspensions].map(([scope, item]) => [scope, item.reason]));
  }

  /** 这个目标当前是否暂停转发。 */
  held(host: string): boolean {
    if (this.suspensions.has("all")) return true;
    const agent = agentForHost(normalizeHost(host));
    return !!agent && this.suspensions.has(agent);
  }

  /** 暂停结束（恢复、限制或关闭）时返回；调用方须重新 authorize。 */
  whenReleased(host: string): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        if (this.held(host)) return;
        this.waiting.delete(check);
        resolve();
      };
      this.waiting.add(check);
      check();
    });
  }

  /** 双向转发一对已放行的连接；暂停期间两端都停止读取。 */
  relay(client: net.Socket, upstream: net.Socket, host: string): void {
    const link: Link = { host: normalizeHost(host), client, upstream };
    this.links.add(link);
    const forward = (from: net.Socket, to: net.Socket, direction: "up" | "down") => {
      from.on("data", (chunk: Buffer) => {
        this.traffic[direction] += chunk.length;
        if (!to.write(chunk)) from.pause();
      });
      to.on("drain", () => {
        if (!this.held(link.host)) from.resume();
      });
      from.on("end", () => to.end());
    };
    forward(client, upstream, "up");
    forward(upstream, client, "down");
    client.once("close", () => this.links.delete(link));
    this.apply(link);
  }

  private apply({ host, client, upstream }: Link): void {
    const held = this.held(host);
    for (const socket of [client, upstream]) {
      if (socket.destroyed) continue;
      if (held) socket.pause();
      else socket.resume();
    }
  }

  private flow(): void {
    for (const link of this.links) this.apply(link);
    for (const check of this.waiting) check();
  }

  /** 检查尚未结束时推迟到期，避免先断网再根据结果恢复。已关闭则不复活。 */
  extend(ms: number): boolean {
    this.expireIfNeeded();
    if (this.mode === "closed") return false;
    this.deadlineMono = Math.max(this.deadlineMono, this.clock.mono() + ms);
    this.deadlineWall = Math.max(this.deadlineWall, this.clock.wall() + ms);
    return true;
  }

  close(reason: string): void {
    this.reportId = null;
    this.transition("closed", reason);
  }

  beginCheck(): { epoch: number; counters: Counters } {
    this.reportId = null;
    const epoch = this.transition("checking", "正在检查");
    return { epoch, counters: { ...this.counters } };
  }

  open(epoch: number, reportId: string): boolean {
    if (this.mode !== "checking" || this.epoch !== epoch || this.expired()) return false;
    this.reportId = reportId;
    this.transition("open", "已放行");
    return true;
  }

  renew(reportId: string): boolean {
    this.expireIfNeeded();
    if (this.mode !== "open" || this.reportId !== reportId) return false;
    this.deadlineMono = this.clock.mono() + LEASE_MS.open;
    this.deadlineWall = this.clock.wall() + LEASE_MS.open;
    return true;
  }

  install(): void {
    this.reportId = null;
    this.transition("install", "安装软件（仅软件源域名）");
  }

  renewInstall(): void {
    if (this.mode !== "install") return;
    this.deadlineMono = this.clock.mono() + LEASE_MS.install;
    this.deadlineWall = this.clock.wall() + LEASE_MS.install;
  }

  countUdp(): void {
    this.counters.udpDenied += 1;
  }

  countIpv6(): void {
    this.counters.ipv6Denied += 1;
  }

  blockedAgents(): Partial<Record<Agent, string>> {
    return Object.fromEntries(this.blocked);
  }

  /**
   * 按各工具的目标域名检查结果更新限制。未通过或无法验证的立即限制并断开已有连接；
   * 恢复通过后自动解除。整网门禁状态不变。
   */
  applyTargets(targets: Partial<Record<Agent, { state: string; detail: string; skipped?: boolean }>>): void {
    for (const [agent, verdict] of Object.entries(targets) as [Agent, { state: string; detail: string; skipped?: boolean }][]) {
      this.suspensions.delete(agent);
      if (!verdict || verdict.skipped || verdict.state === "passed") this.blocked.delete(agent);
      else this.blocked.set(agent, verdict.detail);
    }
    this.dropBlocked();
    this.flow();
  }

  /** 放行期间的复核结果：无法验证的工具先暂停，确认违规的照常限制。 */
  applyRecheck(targets: Partial<Record<Agent, { state: string; detail: string; skipped?: boolean }>>): void {
    for (const [agent, verdict] of Object.entries(targets) as [Agent, { state: string; detail: string; skipped?: boolean }][]) {
      if (verdict.skipped) {
        this.applyTargets({ [agent]: verdict });
        continue;
      }
      // 已经受限的工具不改为暂停，否则新连接会一直排队。
      if (verdict.state === "unknown" && !this.blocked.has(agent) && this.suspend(verdict.detail, agent)) continue;
      this.applyTargets({ [agent]: verdict });
    }
  }

  private dropBlocked(): void {
    for (const [socket, host] of this.hosts) {
      const agent = agentForHost(host);
      if (agent && this.blocked.has(agent)) socket.destroy();
    }
  }

  authorize(target: Target): Verdict {
    this.expireIfNeeded();
    const deny = (counter: keyof Counters, reason: string): Verdict => {
      this.counters[counter] += 1;
      return { allow: false, reason };
    };
    const host = target.host.toLowerCase().replace(/\.$/, "");
    if (net.isIPv6(host)) return deny("ipv6Denied", "不支持 IPv6");
    if (host === PROBE_HOST) {
      if (target.port === 80 && (this.mode === "checking" || this.mode === "open")) return { allow: true, route: "probe" };
      return deny("tcpDenied", "探测服务当前不可用");
    }
    if (target.port === 53 || target.port === 853) return deny("dnsDenied", "只能使用网关解析 DNS");
    if (net.isIPv4(host)) {
      if (!isPublicIPv4(host) || hostAddresses().has(host)) return deny("privateDenied", "禁止访问本机或内网");
    } else if (!isPublicName(host)) {
      return deny("privateDenied", "禁止访问本机或内网");
    }
    if (this.mode === "closed") return deny("tcpDenied", `网络已关闭：${this.reason}`);
    if (this.mode === "checking") return deny("tcpDenied", "检查期间不放行公网");
    if (this.mode === "install") {
      if ((target.port === 443 || target.port === 80) && matchesDomain(host, installDomains)) {
        return { allow: true, route: "upstream" };
      }
      return deny("tcpDenied", "安装阶段只允许软件源域名");
    }
    const agent = agentForHost(host);
    if (agent && this.blocked.has(agent)) return deny("tcpDenied", `${agent} 当前受限：${this.blocked.get(agent)}`);
    return { allow: true, route: "upstream" };
  }

  /** 登记一条放行中的连接；状态切换时会被立即销毁。host 用于按工具断开。 */
  track(socket: net.Socket, host?: string): boolean {
    if (this.connections.size >= MAX_CONNECTIONS) return false;
    this.connections.add(socket);
    if (host) this.hosts.set(socket, normalizeHost(host));
    socket.once("close", () => {
      this.connections.delete(socket);
      this.hosts.delete(socket);
    });
    return true;
  }

  /** 网关规则自测，作为出站检查的证据之一。 */
  selfTest(): boolean {
    const probe = new Gate(this.clock);
    probe.mode = "open";
    probe.deadlineMono = this.clock.mono() + 1_000;
    probe.deadlineWall = this.clock.wall() + 1_000;
    const allowed = (host: string, port: number) => probe.authorize({ host, port }).allow;
    return (
      allowed("1.1.1.1", 443) &&
      !allowed("2606:4700:4700::1111", 443) &&
      !allowed("127.0.0.1", 17777) &&
      !allowed("192.168.1.1", 80) &&
      !allowed("169.254.169.254", 80) &&
      !allowed("1.1.1.1", 53) &&
      !allowed("localhost", 80)
    );
  }
}
