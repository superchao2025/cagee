// 网络检查页的数据整理：整体状态、工具状态、检查项分组和证据、日志解析。不碰 DOM。
import type { HostVerdict, State, Verdict } from "../core/checks/exitPolicy";
import { failures, type Check, type Report } from "../core/checks/report";
import type { ExitRule, UpstreamConfig } from "../core/config";
import type { Status } from "../core/daemon";
import { AGENTS, agentCheckHosts, agentSlug, type Agent } from "../core/gateway/agents";
import { formatLogLine } from "../core/logTime";
import { countryInputValue } from "./countries";

/** ok 通过，warn 待确认，bad 失败，busy 进行中，idle 未运行。 */
export type Tone = "ok" | "warn" | "bad" | "busy" | "idle";

export const toneOf: Record<State, Tone> = { passed: "ok", failed: "bad", unknown: "warn" };
export const stateName: Record<State, string> = { passed: "通过", failed: "未通过", unknown: "无法验证" };

export const isBusy = (phase: Status["phase"]): boolean => phase === "starting" || phase === "installing" || phase === "checking";

export const countryName = (code?: string): string => (code === "CN" ? "中国大陆" : countryInputValue(code));

const joinPlace = (parts: (string | undefined)[]): string => [...new Set(parts.filter(Boolean))].join(" · ");

export const placeOf = (location: { countryCode: string; region?: string; city?: string }): string =>
  joinPlace([countryName(location.countryCode), location.region, location.city]);

export function ruleText(rule: ExitRule): string {
  if (rule.mode === "static") return rule.ip ? `固定 ${rule.ip}` : "固定 IP · 待绑定";
  if (rule.scope === "any") return "不限地区";
  const place = joinPlace([
    countryName(rule.countryCode),
    rule.scope !== "country" ? rule.region : "",
    rule.scope === "city" ? rule.city : "",
  ]);
  return place ? `限 ${place}` : "限定地区 · 待绑定";
}

/** 只显示主机和端口，代理地址里的账号密码不露出来。 */
export function upstreamText(upstream: UpstreamConfig): string {
  if (upstream.mode === "system-proxy") return "经系统代理";
  if (upstream.mode === "system") return upstream.bindAddress ? `经本机网络 ${upstream.bindAddress}` : "经本机网络";
  try {
    return `经代理 ${new URL(upstream.url).host}`;
  } catch {
    return "经本机代理";
  }
}

export function span(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 && minutes < 10 ? `${minutes} 分 ${seconds % 60} 秒` : `${minutes} 分钟`;
  return `${Math.floor(minutes / 60)} 小时`;
}

export function agoText(at: number | null | undefined, now: number): string {
  if (!at) return "尚未检查";
  const ms = now - at;
  return ms < 10_000 ? "刚刚" : `${span(ms)}前`;
}

export function nextText(status: Pick<Status, "phase" | "nextCheckAt">, now: number): string {
  if (status.phase === "checking") return "正在检查";
  if (!status.nextCheckAt) return "没有安排下次检查";
  const left = status.nextCheckAt - now;
  if (status.phase === "ready") return left <= 0 ? "正在复核" : left <= 10_000 ? "持续自动复核" : `${span(left)}后复核`;
  return left <= 0 ? "即将重试" : `${span(left)}后自动重试`;
}

export function countChecks(report: Report | null | undefined): { total: number; passed: number; failed: number; unknown: number } {
  const checks = report?.checks ?? [];
  const count = (state: State) => checks.filter((item) => item.state === state).length;
  return { total: checks.length, passed: count("passed"), failed: count("failed"), unknown: count("unknown") };
}

export interface Overview {
  tone: Tone;
  title: string;
  desc: string;
  /** 阻断原因来自检查列表，可以跳过去看。 */
  fromChecks?: boolean;
}

export function overview(status: Status): Overview {
  const { phase, message } = status;
  const { total, passed } = countChecks(status.report);
  if (status.channel?.state === "lost") {
    return status.channel.action === "restart"
      ? { tone: "busy", title: "正在重启虚拟机", desc: message }
      : { tone: "bad", title: "虚拟机连接已中断", desc: message };
  }
  if (status.gate.suspended?.all) {
    return { tone: "warn", title: "网络波动，已暂停转发", desc: `${message || status.gate.suspended.all}。恢复后原有连接继续传输。` };
  }
  switch (phase) {
    case "ready": {
      const limited = AGENTS.filter((agent) => status.blocked?.[agent] || status.gate.suspended?.[agent]).length;
      const rest = message.replace(/^网络已放行；?/, "");
      const base = total ? `${passed} / ${total} 项关键检查通过，虚拟机流量全部经过检查网关` : "虚拟机流量全部经过检查网关";
      return { tone: "ok", title: "外网已放行", desc: limited && rest ? rest : base };
    }
    case "starting":
      return { tone: "busy", title: "环境启动中", desc: message };
    case "installing":
      return { tone: "busy", title: "正在安装组件", desc: message };
    case "checking":
      return { tone: "busy", title: "网络检查中", desc: `${message || "正在执行关键检查"}，全部通过后自动放行` };
    case "paused":
      return { tone: "idle", title: "网络已暂停", desc: "虚拟机仍在运行，外网连接已断开。恢复时会重新检查。" };
    case "stopped":
      return { tone: "idle", title: "环境未启动", desc: ["", "尚未启动", "已停止"].includes(message) ? "启动后自动执行网络检查，全部通过才放行外网" : message };
    case "blocked": {
      const listed = status.report ? failures(status.report) : [];
      if (listed.length && listed.join("\n") === message) {
        const names = status.report!.checks.filter((item) => item.critical && item.state !== "passed").map((item) => item.title);
        const shown = names.length > 3 ? `${names.slice(0, 3).join("、")} 等 ${names.length} 项` : names.join("、");
        return { tone: "bad", title: "网络已阻断", desc: `${shown}没有通过，处理后重新检查`, fromChecks: true };
      }
      return { tone: "bad", title: "网络已阻断", desc: message || status.gate.reason };
    }
  }
}

// ---------- 工具 ----------

function inferHostState(detail: string, fallback: State): State {
  if (/无法验证|尚未检查|无法确认/.test(detail)) return "unknown";
  if (/中国大陆|不一致/.test(detail)) return "failed";
  if (/^\d+\.\d+\.\d+\.\d+/.test(detail)) return "passed";
  return fallback;
}

export function hostResults(agent: Agent, verdict: Verdict | undefined): HostVerdict[] {
  const hosts = [...agentCheckHosts[agent]];
  if (!verdict) return hosts.map((host) => ({ host, state: "unknown", detail: "尚未检查" }));
  if (verdict.skipped) return hosts.map((host) => ({ host, state: "unknown", detail: "没有账号，未检查" }));
  if (verdict.hosts?.length) return verdict.hosts;
  return hosts.map((host) => {
    const marker = `${host}：`;
    const start = verdict.detail.indexOf(marker);
    if (start < 0) return { host, state: verdict.state, detail: verdict.detail || stateName[verdict.state] };
    const from = start + marker.length;
    let end = verdict.detail.length;
    for (const other of hosts) {
      if (other === host) continue;
      const next = verdict.detail.indexOf(`${other}：`, from);
      if (next >= 0 && next < end) end = next;
    }
    const detail = verdict.detail.slice(from, end).replace(/；$/, "").trim() || stateName[verdict.state];
    return { host, state: inferHostState(detail, verdict.state), detail };
  });
}

/** 通过的结果是 “IP（国家）”，拆开显示。 */
export function hostExit(item: HostVerdict): { ip: string; country: string } | undefined {
  if (item.state !== "passed") return undefined;
  const match = /^(\d+\.\d+\.\d+\.\d+)（([A-Za-z]{2})）$/.exec(item.detail);
  return match ? { ip: match[1]!, country: match[2]!.toUpperCase() } : undefined;
}

const proxyHosts: Record<Agent, string> = {
  claude: "claude.ai 和 anthropic.com",
  cursor: "cursor.sh",
  codex: "chatgpt.com 和 openai.com",
};

export interface ToolView {
  agent: Agent;
  tone: Tone;
  label: string;
  /** 标题下的一行：账号和安装情况。 */
  sub: string;
  noAccount: boolean;
  hosts: HostVerdict[];
  install?: { state: string; message: string; progress: number | null };
  hint: string;
  /** 卡片底部给出的处理办法。 */
  fix?: "check" | "install" | "settings";
}

export function toolView(status: Status, agent: Agent): ToolView {
  const accounts = status.accounts.filter((account) => account.agent === agent);
  const verdict = status.targets?.[agent];
  const install = status.vm.install?.[agent];
  const open = status.gate.mode === "open";
  const base: ToolView = { agent, tone: "idle", label: "", sub: "", noAccount: false, hosts: [], hint: "" };
  if (!accounts.length) return { ...base, label: "无账号", sub: "添加账号后开始检查", noAccount: true };

  const logged = accounts.filter((account) => account.loggedIn).length;
  const accountText = logged ? `${accounts.length} 个账号` : "账号未登录";
  const view: ToolView = {
    ...base,
    sub: install?.state === "installed" ? `${accountText} · 已安装` : accountText,
    hosts: hostResults(agent, verdict?.skipped ? undefined : verdict),
  };
  if (install && install.state !== "installed") view.install = install;

  if (status.phase === "checking" || status.phase === "starting") {
    return { ...view, tone: "busy", label: "检查中", install: undefined };
  }
  if (!verdict || verdict.skipped) return { ...view, label: "尚未检查", install: undefined };

  const blocked = status.blocked?.[agent];
  const held = status.gate.suspended?.[agent];
  if (verdict.state !== "passed" || blocked || held) {
    const detail = `${verdict.detail} ${blocked ?? ""} ${held ?? ""}`;
    const failed = verdict.state === "failed";
    // 因目标域名没通过而暂不安装时，安装说明只是重复原因。
    const shown = install?.state === "failed" || install?.state === "installing" ? view.install : undefined;
    const common = { ...view, install: shown, tone: (failed ? "bad" : "warn") as Tone };
    if (held && !blocked) return { ...common, label: "暂停转发", hint: "目标域名暂时无法验证，正在重试，恢复后自动继续。", fix: "check" };
    const label = blocked && open ? "当前受限" : failed ? "未通过" : "无法验证";
    if (detail.includes("中国大陆")) {
      return { ...common, label, hint: `代理或 VPN 让部分域名直连了。请让 ${proxyHosts[agent]} 走代理，或切到全局模式。`, fix: "check" };
    }
    if (detail.includes("不一致")) return { ...common, label, hint: "这个工具看到的出口国家与出口规则不符，请检查代理分流或修改出口规则。", fix: "settings" };
    return { ...common, label, hint: "只有这个工具受影响，目标域名检查通过后自动恢复。", fix: "check" };
  }

  if (view.install) {
    const { state, progress } = view.install;
    if (state === "installing") return { ...view, tone: "busy", label: progress == null ? "安装中" : `安装中 ${Math.round(progress)}%` };
    if (state === "failed") return { ...view, tone: "bad", label: "安装失败", fix: open ? "install" : undefined };
    return { ...view, label: state === "skipped" ? "暂不安装" : "等待安装", fix: open ? "install" : undefined };
  }
  if (!open) return { ...view, label: "检查通过" };
  if (status.gate.suspended?.all) return { ...view, tone: "warn", label: "暂停转发" };
  return { ...view, tone: "ok", label: "可用" };
}

// ---------- 检查项 ----------

export type CheckFix = "check" | "restart" | "settings" | "projects";

export const checkInfo: Record<string, { about: string; fixes: CheckFix[] }> = {
  egress_policy: { about: "虚拟机没有虚拟网卡，不能绕过网关直连公网。", fixes: ["restart"] },
  proxy_transport: { about: "虚拟机里的终端能经检查网关访问外网。", fixes: ["check", "settings"] },
  dns_transport: { about: "域名只能经网关解析，直连 DNS 会被拒绝。", fixes: ["restart"] },
  guest_settings: { about: "虚拟机系统的时区和语言与出口所在地一致。", fixes: ["check"] },
  browser_settings: { about: "虚拟机浏览器的时区与出口所在地一致。", fixes: ["check", "restart"] },
  filesystem_boundary: { about: "虚拟机只能看到已共享的目录，读不到本机的私有文件。", fixes: ["projects", "restart"] },
  management_boundary: { about: "虚拟机访问不到本机和局域网里的其他设备。", fixes: ["check", "restart"] },
  fail_closed: { about: "模拟代理故障，确认终端、DNS 和浏览器都会断开，不会改为直连。", fixes: ["check"] },
  udp_policy: { about: "UDP 流量不能绕过网关发出。", fixes: ["restart"] },
  ipv6_policy: { about: "虚拟机没有 IPv6 出口，避免绕过 IPv4 的出口检查。", fixes: ["restart"] },
  exit_consistency: { about: "本机、终端和浏览器看到的出口都符合已保存的出口规则。", fixes: ["settings", "check"] },
};

export const checkGroups: { title: string; ids: string[] }[] = [
  { title: "出口与通道", ids: ["exit_consistency", "proxy_transport", "dns_transport", "fail_closed"] },
  { title: "隔离边界", ids: ["egress_policy", "management_boundary", "filesystem_boundary", "udp_policy", "ipv6_policy"] },
  { title: "时区与语言", ids: ["guest_settings", "browser_settings"] },
];

const rank: Record<State, number> = { failed: 0, unknown: 1, passed: 2 };

/** 有问题的排在最前，其余按类别分组。 */
export function groupChecks(checks: Check[], onlyIssues = false): { title: string; checks: Check[] }[] {
  const issues = checks.filter((item) => item.state !== "passed").sort((a, b) => rank[a.state] - rank[b.state]);
  const groups = issues.length ? [{ title: "需要处理", checks: issues }] : [];
  if (onlyIssues) return groups;
  const passed = checks.filter((item) => item.state === "passed");
  for (const group of checkGroups) {
    const items = group.ids.flatMap((id) => passed.filter((item) => item.id === id));
    if (items.length) groups.push({ title: group.title, checks: items });
  }
  const known = new Set(checkGroups.flatMap((group) => group.ids));
  const rest = passed.filter((item) => !known.has(item.id));
  if (rest.length) groups.push({ title: "其他", checks: rest });
  return groups;
}

export interface Evidence {
  summary: string;
  rows: { label?: string; text: string }[];
  shares: { tag: string; title: string }[];
}

const shareTitle = (tag: string): string =>
  /^ws\d+$/.test(tag) ? "项目目录" : /^dep\d+$/.test(tag) ? "依赖缓存" : tag === "cageshares" ? "项目目录总入口" : tag === "cagetmp" ? "临时交换目录" : tag === "cageprobe" ? "检查探针目录" : tag;

export function evidenceOf(check: Check): Evidence {
  const { evidence } = check;
  const passed = check.state === "passed";
  const parts = evidence.split("；").filter(Boolean);

  if (check.id === "filesystem_boundary") {
    const match = /^挂载 ([^；]*)$/.exec(parts[0] ?? "");
    if (match) {
      const tags = match[1]!.split(",").filter(Boolean);
      const count = (prefix: string) => tags.filter((tag) => tag.startsWith(prefix)).length;
      const kinds = [count("ws") && `${count("ws")} 个项目目录`, count("dep") && `${count("dep")} 个依赖缓存`].filter(Boolean);
      const rows = parts.slice(1).map((text) => ({
        text: text === "宿主私有文件 unreachable" ? "宿主私有文件不可访问" : text === "共享读写 ok" ? "共享目录读写正常" : text,
      }));
      return {
        summary: passed ? [`${tags.length} 个共享目录${kinds.length ? `（${kinds.join("、")}）` : ""}`, ...rows.map((row) => row.text)].join("，") : evidence,
        rows,
        shares: tags.map((tag) => ({ tag, title: shareTitle(tag) })),
      };
    }
  }

  if (check.id === "exit_consistency") {
    const rows = parts.map((part) => {
      const match = /^(宿主|终端|浏览器) (.*)$/s.exec(part);
      return match ? { label: match[1]!, text: match[2]! } : { text: part };
    });
    if (rows.every((row) => row.label)) {
      const same = rows.every((row) => row.text === rows[0]!.text);
      const summary = passed && same && rows.length > 1 ? `${rows.map((row) => row.label).join("、")}一致：${rows[0]!.text}` : evidence;
      return { summary, rows, shares: [] };
    }
  }

  const rows = parts.flatMap((part) => (passed ? part.split("，") : [part])).map((text) => ({ text }));
  return { summary: evidence, rows, shares: [] };
}

export function reportText(status: Status): string {
  const lines = [`Cagemate 网络检查：${overview(status).title}`, status.message];
  if (status.lastCheckAt) lines.push(`检查时间：${new Date(status.lastCheckAt).toLocaleString()}`);
  if (status.exit) lines.push(`出口：${status.exit.ip} ${placeOf(status.exit.location)}`);
  lines.push(`出口规则：${ruleText(status.config.exitRule)}（${upstreamText(status.config.upstream)}）`, "");
  for (const check of status.report?.checks ?? []) {
    lines.push(`[${stateName[check.state]}] ${check.title}：${check.evidence}${check.state === "passed" ? "" : `（建议：${check.remedy}）`}`);
  }
  lines.push("");
  for (const agent of AGENTS) {
    const view = toolView(status, agent);
    lines.push(`${agentSlug(agent)}：${view.label}`);
    for (const host of view.hosts) lines.push(`  [${stateName[host.state]}] ${host.host}：${host.detail}`);
  }
  return lines.join("\n");
}

// ---------- 日志 ----------

export interface LogLine {
  raw: string;
  date: string;
  time: string;
  text: string;
  tone: Tone;
  issue: boolean;
}

const phaseTone: Record<string, Tone> = { ready: "ok", blocked: "bad", starting: "busy", installing: "busy", checking: "busy", paused: "idle", stopped: "idle" };

export function parseLog(line: string): LogLine {
  const raw = formatLogLine(line);
  const stamp = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d+)? ?/.exec(raw);
  const body = stamp ? raw.slice(stamp[0].length) : raw;
  const phase = /^\[(\w+)\] /.exec(body);
  const known = phase && phaseTone[phase[1]!];
  const text = known ? body.slice(phase[0].length) : body;
  let tone: Tone = known || "idle";
  if (tone === "ok" && /暂停转发|受限|未通过/.test(text)) tone = "warn";
  if (!known && /失败|出错|失效|超时|未通过|意外/.test(text)) tone = "warn";
  return { raw, date: stamp?.[1] ?? "", time: stamp?.[2] ?? "", text, tone, issue: tone === "bad" || tone === "warn" };
}

export const filterLogs = (lines: LogLine[], query: string, onlyIssues: boolean): LogLine[] =>
  lines.filter((line) => (!onlyIssues || line.issue) && (!query || line.raw.toLowerCase().includes(query)));

/** 把文本按关键词切段，奇数段是命中的部分。 */
export function splitMatch(text: string, query: string): string[] {
  if (!query) return [text];
  const lower = text.toLowerCase();
  if (lower.length !== text.length) return [text];
  const out: string[] = [];
  let from = 0;
  for (let at = lower.indexOf(query); at >= 0; at = lower.indexOf(query, from)) {
    out.push(text.slice(from, at), text.slice(at, at + query.length));
    from = at + query.length;
  }
  out.push(text.slice(from));
  return out;
}
