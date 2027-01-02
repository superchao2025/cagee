import type { State } from "./exitPolicy";

export interface Check {
  id: string;
  title: string;
  state: State;
  critical: boolean;
  evidence: string;
  remedy: string;
}

export interface Report {
  id: string;
  createdAt: number;
  checks: Check[];
}

export const criticalChecks: readonly [id: string, title: string, remedy: string][] = [
  ["egress_policy", "环境外出站约束", "确认虚拟机由 Cagemate 启动且没有虚拟网卡"],
  ["proxy_transport", "终端检测通道", "检查本机网络或代理是否可用"],
  ["dns_transport", "DNS 与解析约束", "重启虚拟机，确认隧道服务正常"],
  ["guest_settings", "系统时区与语言", "重新执行检查以应用时区设置"],
  ["browser_settings", "浏览器时区与语言", "确认虚拟机内 Chromium 安装完整"],
  ["filesystem_boundary", "共享文件与宿主私有目录", "检查工作区配置后重启虚拟机"],
  ["management_boundary", "宿主与局域网隔离", "检查网关是否被替换"],
  ["fail_closed", "代理故障关闭", "重新检查"],
  ["udp_policy", "UDP 出站约束", "重启虚拟机"],
  ["ipv6_policy", "IPv6 出站约束", "重启虚拟机"],
  ["exit_consistency", "出口符合已保存规则", "切换本机代理节点，或在设置中修改出口规则"],
];

export function emptyReport(id: string, now = Date.now()): Report {
  return {
    id,
    createdAt: now,
    checks: criticalChecks.map(([checkId, title, remedy]) => ({
      id: checkId,
      title,
      remedy,
      critical: true,
      state: "unknown",
      evidence: "尚未取得证据",
    })),
  };
}

export function setCheck(report: Report, id: string, state: State, evidence: string): void {
  const check = report.checks.find((item) => item.id === id);
  if (!check) throw new Error(`未知检查项 ${id}`);
  check.state = state;
  check.evidence = evidence;
}

/** 放行条件：11 项关键检查齐全、全部通过且带证据。unknown 不算通过。目标域名按工具单独判定，不参与整网放行。 */
export function authorizes(report: Report, now = Date.now()): boolean {
  if (report.createdAt > now + 60_000 || now - report.createdAt > 24 * 3_600_000) return false;
  const ids = new Set<string>();
  for (const check of report.checks) {
    if (ids.has(check.id)) return false;
    ids.add(check.id);
    if (check.critical && check.state !== "passed") return false;
  }
  return criticalChecks.every(([id]) => {
    const check = report.checks.find((item) => item.id === id);
    return !!check && check.critical && check.state === "passed" && check.evidence.length > 0;
  });
}

export function failures(report: Report): string[] {
  return report.checks
    .filter((item) => item.critical && item.state !== "passed")
    .map((item) => `${item.title}：${item.evidence}（${item.remedy}）`);
}
