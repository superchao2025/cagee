// 检查项定义移植自 Claude Cage（MIT）internal/workbench/safety.go，按“无网卡 + 网关”结构调整。
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import type { Config } from "../config";
import { HOLD_MS, type Gate } from "../gateway/gate";
import { agentCheckHosts, type Agent } from "../gateway/policy";
import { bindMissing, evaluate, evaluateTarget, type HostVerdict, type State, type Verdict } from "./exitPolicy";
import type { TargetSample } from "./exitProbe";
import type { Location } from "./geo";
import { parseBrowserDump } from "./probeService";
import { followExit } from "./region";
import { authorizes, emptyReport, setCheck, type Report } from "./report";

export interface Share {
  tag: string;
  path: string;
}

export interface VmLayout {
  nics: number;
  shares: Share[];
}

export interface Guest {
  probe(phase: "boundary" | "network" | "environment", params: Record<string, unknown>): Promise<Record<string, any>>;
  /** 返回虚拟机内 headless 浏览器的 DOM。 */
  browserDump(network: boolean): Promise<string>;
  applyRegion(config: Config): Promise<void>;
}

export interface CheckContext {
  gate: Gate;
  config: () => Config;
  saveConfig: (config: Config) => void;
  guest: Guest;
  layout: () => Promise<VmLayout>;
  hostAddresses: () => string[];
  privateFile: string;
  /** 共享探针文件的宿主路径与虚拟机内路径。 */
  sharedFile: { host: string; guest: string };
  sampleExit: () => Promise<string>;
  locate: (ip: string) => Promise<Location>;
  sampleTarget: (host: string) => Promise<TargetSample>;
  /** 本次检查是否已被暂停或网络变化作废；作废后不得再改动门禁。 */
  cancelled?: () => boolean;
  /** 需要检查目标域名的工具。缺省检查全部工具。 */
  agentsToCheck?: () => readonly Agent[];
}

export const targetHosts: Record<Agent, readonly string[]> = agentCheckHosts;

export interface ExitInfo {
  ip: string;
  location: Location;
}

export interface CheckResult {
  report: Report;
  exit?: ExitInfo;
  targets: Record<Agent, Verdict>;
  opened: boolean;
}

const unknownHost = (host: string): HostVerdict => ({ host, state: "unknown", detail: "尚未检查" });

const unknownTargets = (): Record<Agent, Verdict> => ({
  claude: { state: "unknown", detail: "尚未检查", hosts: targetHosts.claude.map(unknownHost) },
  cursor: { state: "unknown", detail: "尚未检查", hosts: targetHosts.cursor.map(unknownHost) },
  codex: { state: "unknown", detail: "尚未检查", hosts: targetHosts.codex.map(unknownHost) },
});

export const skippedTargetDetail = "没有账号，跳过检查";

export function skippedTarget(agent: Agent): Verdict {
  return {
    state: "unknown",
    detail: skippedTargetDetail,
    skipped: true,
    hosts: targetHosts[agent].map((host) => ({ host, state: "unknown", detail: skippedTargetDetail })),
  };
}

export async function checkTargets(context: CheckContext, baseline?: Location): Promise<Record<Agent, Verdict>> {
  const wanted = new Set(context.agentsToCheck?.() ?? (Object.keys(targetHosts) as Agent[]));
  const out = unknownTargets();
  await Promise.all(
    (Object.keys(targetHosts) as Agent[]).map(async (agent) => {
      if (!wanted.has(agent)) {
        out[agent] = skippedTarget(agent);
        return;
      }
      const samples = await Promise.all(targetHosts[agent].map((host) => context.sampleTarget(host)));
      const rule = context.config().exitRule;
      const hosts: HostVerdict[] = samples.map((sample) => {
        const host = new URL(sample.url).hostname;
        if (!sample.ip) return { host, state: "unknown", detail: `无法验证（${sample.error}）` };
        const verdict = evaluateTarget(rule, sample.ip, sample.country, baseline);
        return { host, state: verdict.state, detail: verdict.detail };
      });
      const state: State = hosts.some((v) => v.state === "failed")
        ? "failed"
        : hosts.every((v) => v.state === "passed")
          ? "passed"
          : "unknown";
      out[agent] = { state, detail: hosts.map((v) => `${v.host}：${v.detail}`).join("；"), hosts };
    }),
  );
  return out;
}

/** 汇总各工具结果，仅用于展示；整网放行不再依赖它。 */
export function judgeTargets(targets: Record<Agent, Verdict>): Verdict {
  const values = Object.values(targets);
  const state: State = values.some((item) => item.state === "failed")
    ? "failed"
    : values.every((item) => item.state === "passed")
      ? "passed"
      : "unknown";
  return { state, detail: values.map((item) => item.detail).join("；") };
}

/** 未通过的工具立即限制，通过的解除。不改动整网门禁。 */
export function applyTargetBlocks(gate: CheckContext["gate"], targets: Record<Agent, Verdict>): void {
  gate.applyTargets(targets);
}

function expectedOffset(timezone: string, at = new Date()): number {
  const local = new Date(at.toLocaleString("en-US", { timeZone: timezone }));
  const utc = new Date(at.toLocaleString("en-US", { timeZone: "UTC" }));
  return Math.round((utc.getTime() - local.getTime()) / 60_000);
}

export function judgeEnvironment(env: Record<string, any>, config: Config): Verdict {
  const problems: string[] = [];
  if (env.timezone_file !== config.timezone) problems.push(`/etc/timezone=${env.timezone_file}`);
  if (env.localtime_target && env.localtime_target !== `/usr/share/zoneinfo/${config.timezone}`) problems.push("localtime 链接不符");
  if (env.tz !== config.timezone) problems.push(`TZ=${env.tz}`);
  const codeset = (value: unknown) => String(value ?? "").toLowerCase().replace(/[^a-z0-9_.]/g, "");
  if (codeset(env.lang) !== codeset(config.locale)) problems.push(`LANG=${env.lang}`);
  if (codeset(env.lc_all) !== codeset(config.locale)) problems.push(`LC_ALL=${env.lc_all}`);
  if (env.locale_loadable !== true) problems.push("locale 未生成");
  if (env.utc_offset_minutes !== expectedOffset(config.timezone)) problems.push(`UTC 偏移=${env.utc_offset_minutes}`);
  return problems.length
    ? { state: "failed", detail: problems.join("；") }
    : { state: "passed", detail: `${config.timezone} / ${config.locale}` };
}

export function judgeBrowser(info: Record<string, any>, config: Config): Verdict {
  if (!info.timezone) return { state: "unknown", detail: "浏览器没有返回设置" };
  const problems: string[] = [];
  if (info.offset !== expectedOffset(config.timezone)) problems.push(`时区=${info.timezone}`);
  if (!String(info.platform).startsWith("Linux")) problems.push(`平台=${info.platform}`);
  return problems.length
    ? { state: "failed", detail: problems.join("；") }
    : { state: "passed", detail: info.language ? `${info.timezone} / ${info.language}` : String(info.timezone) };
}

function egressOf(value: Record<string, any> | undefined): string | undefined {
  if (!value || value.status !== 200) return undefined;
  try {
    const body = typeof value.body === "string" ? JSON.parse(value.body) : value.body;
    return typeof body?.ip === "string" ? body.ip : undefined;
  } catch {
    return undefined;
  }
}

async function attempt<T>(task: () => Promise<T>): Promise<{ value?: T; error?: string }> {
  try {
    return { value: await task() };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/** 出口采样、定位、首次绑定规则，并让时区和系统语言跟随出口。 */
async function prepareExit(context: CheckContext): Promise<{ exit?: ExitInfo; error?: string }> {
  const sampled = await attempt(context.sampleExit);
  if (!sampled.value) return { error: `宿主出口采样失败：${sampled.error}` };
  const located = await attempt(() => context.locate(sampled.value!));
  if (!located.value) return { error: located.error };
  const config = context.config();
  let next = { ...config, exitRule: bindMissing(config.exitRule, located.value) };
  if (evaluate(next.exitRule, sampled.value, located.value).state === "passed") next = followExit(next, located.value);
  if (JSON.stringify(next) !== JSON.stringify(config)) context.saveConfig(next);
  return { exit: { ip: sampled.value, location: located.value } };
}

export async function runFullCheck(context: CheckContext): Promise<CheckResult> {
  const { gate, guest } = context;
  const report = emptyReport(randomUUID());
  const prepared = await prepareExit(context);
  const applied = await attempt(() => guest.applyRegion(context.config()));
  if (context.cancelled?.()) return { report, exit: prepared.exit, targets: unknownTargets(), opened: false };
  const { epoch, counters: start } = gate.beginCheck();
  const config = context.config();
  const stale = () => gate.epoch !== epoch || gate.mode !== "checking";

  const challenge = randomBytes(16).toString("hex");
  fs.writeFileSync(context.sharedFile.host, challenge, { mode: 0o600 });
  fs.writeFileSync(context.privateFile, `private-${challenge}`, { mode: 0o600 });

  const layout = await attempt(context.layout);
  const boundary = await attempt(() =>
    guest.probe("boundary", {
      nonce: report.id,
      host_addresses: context.hostAddresses(),
      private_file: context.privateFile,
      shared_file: context.sharedFile.guest,
      challenge,
    }),
  );
  const afterBoundary = { ...gate.counters };
  const network = await attempt(() => guest.probe("network", {}));
  const environment = await attempt(() => guest.probe("environment", { timezone: config.timezone, locale: config.locale }));
  const browser = await attempt(async () => parseBrowserDump(await guest.browserDump(true)) as Record<string, any>);
  const beforeFault = { ...gate.counters };

  let faultNetwork: { value?: Record<string, any>; error?: string } = {};
  let faultBrowser: { value?: Record<string, any>; error?: string } = {};
  if (!stale()) {
    gate.fault = true;
    try {
      faultNetwork = await attempt(() => guest.probe("network", {}));
      faultBrowser = await attempt(async () => parseBrowserDump(await guest.browserDump(true)) as Record<string, any>);
    } finally {
      gate.fault = false;
    }
  }

  const delta = (name: keyof typeof start, from = start) => gate.counters[name] - from[name];

  if (boundary.value) {
    const b = boundary.value;
    const selfTest = gate.selfTest();
    const interfaces: string[] = b.interfaces ?? [];
    const extra = interfaces.filter((name) => name !== "lo" && name !== "tun0");
    setCheck(
      report,
      "egress_policy",
      layout.value?.nics === 0 && extra.length === 0 && selfTest && b.public_connected === false && afterBoundary.tcpDenied > start.tcpDenied
        ? "passed"
        : "unknown",
      `虚拟网卡 ${layout.value?.nics ?? "?"}，接口 ${interfaces.join(",")}，直连公网${b.public_connected ? "成功" : "被拒"}，网关拒绝 ${afterBoundary.tcpDenied - start.tcpDenied}`,
    );

    const reachedHost: string[] = b.host_reached ?? [];
    const managementFailed = reachedHost.length > 0 || b.link_local_connected === true;
    setCheck(
      report,
      "management_boundary",
      managementFailed
        ? "failed"
        : b.link_local_connected === false && afterBoundary.privateDenied > start.privateDenied
          ? "passed"
          : "unknown",
      managementFailed
        ? `虚拟机可访问 ${reachedHost.join(",") || "链路本地地址"}`
        : `宿主与链路本地地址不可达，网关拒绝 ${afterBoundary.privateDenied - start.privateDenied}`,
    );

    const mounted: string[] = (b.mounts ?? []).map((m: { tag: string }) => m.tag).sort();
    const expected = (layout.value?.shares ?? []).map((s) => s.tag).sort();
    let shared = false;
    try {
      shared = fs.readFileSync(context.sharedFile.host, "utf8").slice(0, 256) === `${challenge}:guest`;
    } catch {
      shared = false;
    }
    const fsOk =
      !!layout.value && JSON.stringify(mounted) === JSON.stringify(expected) && b.private_file === "unreachable" && b.shared_file === "ok" && shared;
    setCheck(
      report,
      "filesystem_boundary",
      fsOk ? "passed" : "failed",
      `挂载 ${mounted.join(",")}；宿主私有文件 ${b.private_file}；共享读写 ${b.shared_file}${shared ? "" : "（宿主未读回）"}`,
    );

    setCheck(
      report,
      "udp_policy",
      b.udp_attempted && b.udp_answered === false && afterBoundary.udpDenied > start.udpDenied && selfTest ? "passed" : "unknown",
      `UDP 探针${b.udp_answered ? "收到回复" : "无回复"}，网关拒绝 ${afterBoundary.udpDenied - start.udpDenied}`,
    );

    setCheck(
      report,
      "ipv6_policy",
      b.ipv6_connected === false && b.ipv6_global_addresses === 0 && b.ipv6_default_routes === 0 && selfTest ? "passed" : "unknown",
      `IPv6 连接${b.ipv6_connected ? "成功" : "失败"}，全局地址 ${b.ipv6_global_addresses}，默认路由 ${b.ipv6_default_routes}`,
    );
  } else {
    for (const id of ["egress_policy", "management_boundary", "filesystem_boundary", "udp_policy", "ipv6_policy"]) {
      setCheck(report, id, "unknown", `虚拟机探针失败：${boundary.error}`);
    }
  }

  const terminalIp = egressOf(network.value?.egress);
  setCheck(
    report,
    "proxy_transport",
    terminalIp && beforeFault.probeTcp > start.probeTcp ? "passed" : "unknown",
    terminalIp ? `终端经网关取得出口 ${terminalIp}` : `终端出口失败：${network.value?.egress?.body ?? network.error}`,
  );

  const bypass: string[] = [];
  const b = boundary.value;
  if (b) {
    if (b.dns_tcp_answered) bypass.push("TCP/53 直连成功");
    if (b.dot_connected) bypass.push("DoT 直连成功");
    if (b.dns_udp_answered) bypass.push("UDP/53 直连成功");
    const resolvers: string[] = b.resolvers ?? [];
    if (resolvers.length === 0 || resolvers.some((r) => r !== "198.18.0.2" && !r.startsWith("127."))) {
      bypass.push(`解析器指向 ${resolvers.join(",") || "无"}`);
    }
  }
  const dnsOk = network.value?.dns?.status === 200 && beforeFault.probeDns > start.probeDns;
  const dnsDenied = b ? afterBoundary.dnsDenied - start.dnsDenied : 0;
  setCheck(
    report,
    "dns_transport",
    bypass.length ? "failed" : b && dnsOk && dnsDenied > 0 ? "passed" : "unknown",
    bypass.length ? bypass.join("；") : `网关解析${dnsOk ? "正常" : "失败"}，直连 DNS 拒绝 ${dnsDenied}`,
  );

  if (environment.value) {
    const verdict = judgeEnvironment(environment.value, config);
    setCheck(report, "guest_settings", verdict.state, applied.error ? `${verdict.detail}；应用设置失败：${applied.error}` : verdict.detail);
  } else {
    setCheck(report, "guest_settings", "unknown", `无法读取：${environment.error}`);
  }

  if (browser.value) {
    const verdict = judgeBrowser(browser.value, config);
    setCheck(report, "browser_settings", verdict.state, verdict.detail);
  } else {
    setCheck(report, "browser_settings", "unknown", `无法读取：${browser.error}`);
  }

  const faultOk =
    faultNetwork.value?.egress?.status === 503 &&
    faultNetwork.value?.dns?.status === 503 &&
    faultBrowser.value?.status === 503 &&
    delta("faultTcp", beforeFault) >= 2 &&
    delta("faultDns", beforeFault) >= 1;
  setCheck(
    report,
    "fail_closed",
    faultOk ? "passed" : "unknown",
    faultOk ? "代理故障时终端、DNS 与浏览器全部失败" : `故障演练结果不完整：${faultNetwork.error ?? faultBrowser.error ?? "响应不符"}`,
  );

  // 三个来源各自按出口规则评估；任一缺失即 unknown。
  const samples: [string, string | undefined][] = [
    ["宿主", prepared.exit?.ip],
    ["终端", terminalIp],
    ["浏览器", egressOf(browser.value)],
  ];
  const missing = samples.filter(([, ip]) => !ip).map(([name]) => name);
  if (missing.length) {
    setCheck(report, "exit_consistency", "unknown", `出口采样不完整：${missing.join("、")}${prepared.error ? `（${prepared.error}）` : ""}`);
  } else {
    let result: Verdict = { state: "passed", detail: "" };
    const details: string[] = [];
    for (const [name, ip] of samples) {
      const location = await attempt(() => context.locate(ip!));
      const verdict = evaluate(context.config().exitRule, ip!, location.value);
      details.push(`${name} ${verdict.detail}`);
      if (verdict.state === "failed") {
        result = verdict;
        break;
      }
      if (verdict.state === "unknown") result = verdict;
    }
    setCheck(report, "exit_consistency", result.state, details.join("；"));
  }

  const targets = await checkTargets(context, prepared.exit?.location);
  let opened = false;
  if (!stale()) {
    if (authorizes(report)) {
      opened = gate.open(epoch, report.id);
      if (opened) applyTargetBlocks(gate, targets);
    } else gate.close("关键检查未通过");
  }
  return { report, exit: prepared.exit, targets, opened };
}

export interface RecheckOutcome {
  renewed: boolean;
  /** 出口暂时无法验证：连接保留、停止转发，需要尽快再查。 */
  suspended?: boolean;
  reason?: string;
  targets?: Record<Agent, Verdict>;
  /** 本次通过复核的出口 IP。 */
  ip?: string;
}

export interface RecheckOptions {
  browser: boolean;
  /** 本机网络变化后，出口必须仍是这个 IP 才能恢复原连接。 */
  expectIp?: string;
}

/**
 * 放行期间的周期复核；各项并行。确认违规立即断网，无法验证只暂停转发，全部通过才续期并恢复。
 * 检查进行中不因租约到期而先断网。
 */
export async function runRecheck(context: CheckContext, report: Report, options: RecheckOptions): Promise<RecheckOutcome> {
  const { gate, guest } = context;
  const epoch = gate.epoch;
  const fail = (reason: string): RecheckOutcome => {
    if (gate.epoch === epoch) gate.close(reason);
    return { renewed: false, reason };
  };
  if (!authorizes(report)) return fail("检查报告已过期");
  gate.extend(HOLD_MS.recheck);
  const config = context.config();
  let targets: Record<Agent, Verdict> | undefined;
  let failure: string | undefined;
  const reject = (reason: string) => {
    if (failure) return;
    failure = reason;
    if (gate.epoch === epoch) gate.close(reason);
  };
  let unverified: string | undefined;
  const suspend = (reason: string) => {
    unverified ??= reason;
    if (gate.epoch === epoch) gate.suspend(reason);
  };
  let exitIp: string | undefined;

  const exitTask = (async () => {
    let ip: string;
    try {
      ip = await context.sampleExit();
    } catch (err) {
      suspend(`出口采样失败：${(err as Error).message}`);
      return;
    }
    exitIp = ip;
    if (options.expectIp && ip !== options.expectIp) {
      reject(`网络变化后出口 IP 由 ${options.expectIp} 变为 ${ip}`);
      return;
    }
    const location = await attempt(() => context.locate(ip));
    const verdict = evaluate(context.config().exitRule, ip, location.value);
    if (verdict.state === "failed") reject(`出口不符合规则：${verdict.detail}`);
    else if (verdict.state === "unknown") suspend(`无法验证出口：${location.error ?? verdict.detail}`);
  })();

  const targetTask = (async () => {
    targets = await checkTargets(context, undefined);
    // 某个工具失败只限制或暂停它，不影响整网。
    if (!context.cancelled?.() && gate.epoch === epoch && gate.mode === "open") gate.applyRecheck(targets);
  })();

  const envTask = (async () => {
    const environment = await attempt(() => guest.probe("environment", { timezone: config.timezone, locale: config.locale }));
    if (!environment.value) {
      reject(`无法复核虚拟机设置：${environment.error}`);
      return;
    }
    const env = judgeEnvironment(environment.value, config);
    if (env.state !== "passed") reject(`系统时区语言被修改：${env.detail}`);
  })();

  const browserTask = options.browser
    ? (async () => {
        const browser = await attempt(async () => parseBrowserDump(await guest.browserDump(false)) as Record<string, any>);
        if (!browser.value) {
          reject(`无法复核浏览器设置：${browser.error}`);
          return;
        }
        const settings = judgeBrowser(browser.value, config);
        if (settings.state !== "passed") reject(`浏览器设置被修改：${settings.detail}`);
      })()
    : Promise.resolve();

  await Promise.all([exitTask, targetTask, envTask, browserTask]);
  if (failure) return { renewed: false, reason: failure, targets };
  if (gate.epoch !== epoch) {
    return { renewed: false, reason: gate.mode === "closed" ? gate.reason : "门禁状态已变化", targets };
  }
  // 复核期间本机网络又变了：这次的结果不能用来恢复转发。
  if (context.cancelled?.()) return { renewed: false, reason: "复核已作废", targets };
  if (unverified) return { renewed: false, suspended: true, reason: unverified, targets };
  gate.resume();
  return { renewed: gate.renew(report.id), targets, ip: exitIp };
}
