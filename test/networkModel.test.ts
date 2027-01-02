import { describe, expect, it } from "vitest";
import { criticalChecks, emptyReport, failures, setCheck, type Check } from "../src/core/checks/report";
import type { Status } from "../src/core/daemon";
import { agoText, checkGroups, checkInfo, evidenceOf, filterLogs, groupChecks, hostExit, nextText, overview, parseLog, ruleText, splitMatch, toolView, upstreamText } from "../src/renderer/networkModel";

const check = (id: string, state: Check["state"], evidence = "证据"): Check => ({ id, title: id, state, critical: true, evidence, remedy: "处理" });

function status(patch: Record<string, unknown> = {}): Status {
  return {
    phase: "ready",
    message: "网络已放行",
    gate: { mode: "open", reason: "", suspended: {} },
    channel: { state: "ok", action: "manual" },
    report: null,
    targets: null,
    blocked: {},
    vm: { running: true, install: { claude: { state: "installed", message: "已安装", progress: 100 } } },
    accounts: [{ agent: "claude", loggedIn: true }],
    ...patch,
  } as unknown as Status;
}

describe("网络检查页", () => {
  it("每项关键检查都有说明和分组", () => {
    const ids = criticalChecks.map(([id]) => id).sort();
    expect(checkGroups.flatMap((group) => group.ids).sort()).toEqual(ids);
    expect(Object.keys(checkInfo).sort()).toEqual(ids);
  });

  it("有问题的检查排在最前，未通过先于无法验证", () => {
    const checks = [check("dns_transport", "passed"), check("udp_policy", "unknown"), check("ipv6_policy", "failed"), check("new_one", "passed")];
    const groups = groupChecks(checks);
    expect(groups.map((group) => group.title)).toEqual(["需要处理", "出口与通道", "其他"]);
    expect(groups[0]!.checks.map((item) => item.id)).toEqual(["ipv6_policy", "udp_policy"]);
    expect(groupChecks(checks, true)).toHaveLength(1);
  });

  it("把长证据整理成摘要和明细", () => {
    const files = evidenceOf(check("filesystem_boundary", "passed", "挂载 cageprobe,cagetmp,dep0,ws0,ws1；宿主私有文件 unreachable；共享读写 ok"));
    expect(files.summary).toBe("5 个共享目录（2 个项目目录、1 个依赖缓存），宿主私有文件不可访问，共享目录读写正常");
    expect(files.shares).toHaveLength(5);
    const exit = evidenceOf(check("exit_consistency", "passed", "宿主 1.2.3.4（JP）；终端 1.2.3.4（JP）；浏览器 1.2.3.4（JP）"));
    expect(exit.summary).toBe("宿主、终端、浏览器一致：1.2.3.4（JP）");
    expect(exit.rows[1]).toEqual({ label: "终端", text: "1.2.3.4（JP）" });
    expect(evidenceOf(check("exit_consistency", "unknown", "出口采样不完整：终端")).rows).toEqual([{ text: "出口采样不完整：终端" }]);
  });

  it("概览区分放行、波动和阻断", () => {
    expect(overview(status()).tone).toBe("ok");
    expect(overview(status({ gate: { mode: "open", suspended: { all: "超时" } } })).tone).toBe("warn");
    const report = emptyReport("r");
    for (const [id] of criticalChecks) setCheck(report, id, "passed", "ok");
    setCheck(report, "udp_policy", "unknown", "无回复");
    const blocked = overview(status({ phase: "blocked", report, message: failures(report).join("\n") }));
    expect(blocked).toMatchObject({ tone: "bad", fromChecks: true });
    expect(overview(status({ phase: "blocked", report, message: "检查出错：x" })).desc).toBe("检查出错：x");
  });

  it("工具状态", () => {
    const passed = { claude: { state: "passed", detail: "", hosts: [{ host: "claude.ai", state: "passed", detail: "1.2.3.4（JP）" }] } };
    expect(toolView(status({ targets: passed }), "claude")).toMatchObject({ tone: "ok", label: "可用" });
    expect(toolView(status({ targets: passed }), "codex").noAccount).toBe(true);
    expect(hostExit(toolView(status({ targets: passed }), "claude").hosts[0]!)).toEqual({ ip: "1.2.3.4", country: "JP" });
    const detail = "claude.ai：1.2.3.4 是中国大陆出口，存在分流直连";
    const leaked = toolView(
      status({
        targets: { claude: { state: "failed", detail } },
        blocked: { claude: detail },
        vm: { install: { claude: { state: "skipped", message: "暂不安装", progress: null } } },
      }),
      "claude",
    );
    expect(leaked).toMatchObject({ tone: "bad", label: "当前受限", fix: "check", install: undefined });
    const broken = toolView(status({ targets: passed, vm: { install: { claude: { state: "failed", message: "x", progress: null } } } }), "claude");
    expect(broken.fix).toBe("install");
  });

  it("规则、上游和时间", () => {
    expect(ruleText({ mode: "dynamic", scope: "city", countryCode: "JP", region: "Tokyo", city: "Tokyo" })).toBe("限 日本 · Tokyo");
    expect(ruleText({ mode: "static", scope: "any" })).toBe("固定 IP · 待绑定");
    expect(upstreamText({ mode: "proxy", url: "socks5://u:p@127.0.0.1:7890" })).toBe("经代理 127.0.0.1:7890");
    expect(agoText(95_000, 100_000)).toBe("刚刚");
    expect(agoText(10_000, 100_000)).toBe("1 分 30 秒前");
    expect(nextText({ phase: "ready", nextCheckAt: 104_000 }, 100_000)).toBe("持续自动复核");
    expect(nextText({ phase: "blocked", nextCheckAt: 115_000 }, 100_000)).toBe("15 秒后自动重试");
  });

  it("日志解析、筛选和高亮", () => {
    const lines = ["2027-01-02 13:00:00.000 [ready] 网络已放行", "2027-01-02 13:00:01.000 [blocked] 出口不符", "2027-01-02 13:00:02.000 安装 codex 失败"].map(parseLog);
    expect(lines[0]).toMatchObject({ time: "13:00:00", text: "网络已放行", tone: "ok", issue: false });
    expect(filterLogs(lines, "", true)).toHaveLength(2);
    expect(filterLogs(lines, "codex", false)).toHaveLength(1);
    expect(splitMatch("Codex 和 codex", "codex")).toEqual(["", "Codex", " 和 ", "codex", ""]);
  });
});
