import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluate, evaluateTarget, isMainland } from "../src/core/checks/exitPolicy";
import { exitServices } from "../src/core/checks/exitProbe";
import { followExit } from "../src/core/checks/region";
import { authorizes, failures } from "../src/core/checks/report";
import { judgeBrowser, runFullCheck, runRecheck, type CheckContext } from "../src/core/checks/runner";
import { BROWSER_LANGUAGE, clampVmMemoryMiB, CONFIG_DOCUMENT, defaultConfig, loadConfig, validateConfig, vmLimits, type Config } from "../src/core/config";
import { writeDocument } from "../src/core/db";
import { parseCountry } from "../src/renderer/countries";
import { Gate, LEASE_MS, SUSPEND_MS } from "../src/core/gateway/gate";
import { ensureDirs, paths } from "../src/core/paths";
import { EXIT_IP, FakeGuest, location, tempDir } from "./helpers";

beforeEach(() => {
  process.env.CAGEMATE_HOME = tempDir();
  ensureDirs();
});

const gates: Gate[] = [];
afterEach(() => gates.splice(0).forEach((gate) => gate.close("测试结束")));

function fakeClock() {
  let now = 1_000_000;
  return { clock: { mono: () => now, wall: () => now }, advance: (ms: number) => (now += ms) };
}

function setup(overrides: Partial<CheckContext> = {}, gate = new Gate()) {
  gates.push(gate);
  const guest = new FakeGuest(gate);
  let config: Config = defaultConfig();
  const context: CheckContext = {
    gate,
    config: () => config,
    saveConfig: (next) => (config = next),
    guest,
    layout: async () => ({ nics: 0, shares: [{ tag: "cageprobe", path: paths.probe }] }),
    hostAddresses: () => ["192.168.1.2"],
    privateFile: path.join(paths.private, "probe.txt"),
    sharedFile: { host: path.join(paths.probe, "shared.txt"), guest: "/mnt/cage-probe/shared.txt" },
    sampleExit: async () => EXIT_IP,
    locate: async (ip) => location(ip),
    sampleTarget: async (host) => ({ url: `https://${host}/cdn-cgi/trace`, ip: EXIT_IP, country: "US" }),
    ...overrides,
  };
  return { gate, guest, context };
}

const failedIds = (report: { checks: { id: string; state: string }[] }) =>
  report.checks.filter((check) => check.state !== "passed").map((check) => check.id);

describe("出口规则", () => {
  it("出口采样使用 AWS 的公网探测地址", () => {
    expect(exitServices.map((item) => item.url)).toEqual(["https://checkip.amazonaws.com"]);
  });

  it("大陆出口任何规则都不放行", () => {
    expect(isMainland("114.114.114.114")).toBe(true);
    const verdict = evaluate({ mode: "dynamic", scope: "any" }, "114.114.114.114", location("114.114.114.114"));
    expect(verdict.state).toBe("failed");
  });

  it("目标域名的国家必须与基准一致", () => {
    const rule = { mode: "dynamic", scope: "country", countryCode: "US" } as const;
    expect(evaluateTarget(rule, "8.8.4.4", "US").state).toBe("passed");
    expect(evaluateTarget(rule, "8.8.4.4", "JP").state).toBe("failed");
    expect(evaluateTarget(rule, "8.8.4.4", undefined).state).toBe("unknown");
  });

  it("可以按代码或名称指定国家，但不能锁定中国大陆", () => {
    expect(parseCountry("jp")).toBe("JP");
    expect(parseCountry("日本")).toBe("JP");
    expect(parseCountry("Japan")).toBe("JP");
    expect(() => parseCountry("中国")).toThrow(/中国大陆/);
    const config = defaultConfig();
    config.exitRule.countryCode = "jp";
    validateConfig(config);
    expect(config.exitRule.countryCode).toBe("JP");
    config.exitRule.countryCode = "CN";
    expect(() => validateConfig(config)).toThrow(/中国大陆/);
  });

  it("虚拟机 CPU 和内存必须落在本机允许范围内", () => {
    const limits = vmLimits();
    const config = defaultConfig();
    validateConfig(config);
    config.vm.cpus = 0;
    expect(() => validateConfig(config)).toThrow(/CPU/);
    config.vm.cpus = limits.maxCpus + 1;
    expect(() => validateConfig(config)).toThrow(/CPU/);
    config.vm.cpus = defaultConfig().vm.cpus;
    config.vm.memoryMiB = limits.minMemoryMiB - 1;
    expect(() => validateConfig(config)).toThrow(/内存/);
    config.vm.memoryMiB = limits.maxMemoryMiB + 1024;
    expect(() => validateConfig(config)).toThrow(/内存/);
    config.vm.memoryMiB = limits.minMemoryMiB + 1;
    expect(() => validateConfig(config)).toThrow(/内存/);
  });

  it("虚拟机内存上限为本机内存的一半，并按整数 G 收紧旧值", () => {
    expect(vmLimits(8, 16384)).toMatchObject({ minMemoryMiB: 2048, maxMemoryMiB: 8192 });
    expect(vmLimits(8, 49152)).toMatchObject({ minMemoryMiB: 2048, maxMemoryMiB: 24576 });
    expect(clampVmMemoryMiB(5000, vmLimits(8, 16384))).toBe(5120);
    expect(clampVmMemoryMiB(12288, vmLimits(8, 16384))).toBe(8192);
  });

  it("旧配置里的 40G 磁盘会提升到 50G，缺省交换区为 16G", () => {
    const saved = defaultConfig();
    writeDocument(CONFIG_DOCUMENT, { ...saved, vm: { cpus: saved.vm.cpus, memoryMiB: saved.vm.memoryMiB, diskGiB: 40 } });
    const loaded = loadConfig();
    expect(loaded.vm.diskGiB).toBe(50);
    expect(loaded.vm.swapGiB).toBe(16);
  });

  it("虚拟机硬盘只能扩大，交换区不能超过硬盘预留后的容量", () => {
    const limits = vmLimits();
    const config = defaultConfig();
    config.vm.diskGiB = limits.minDiskGiB - 1;
    expect(() => validateConfig(config)).toThrow(/硬盘/);
    config.vm.diskGiB = limits.minDiskGiB;
    config.vm.swapGiB = limits.maxSwapGiB + 1;
    expect(() => validateConfig(config)).toThrow(/交换区/);
    config.vm.swapGiB = 0;
    validateConfig(config);
  });

  it("浏览器语言固定为英文，旧配置里的其他语言会被改回", () => {
    const config = defaultConfig();
    config.language = "ja-JP";
    expect(() => validateConfig(config)).toThrow(/en-US/);
    writeDocument(CONFIG_DOCUMENT, { ...defaultConfig(), language: "ja-JP" });
    expect(loadConfig().language).toBe(BROWSER_LANGUAGE);
  });
});

describe("关键检查", () => {
  it("出口在日本时系统语言跟随出口，浏览器语言仍为英文", () => {
    const next = followExit(defaultConfig(), { ...location(EXIT_IP, "JP"), timezone: "Asia/Tokyo" });
    expect(next.timezone).toBe("Asia/Tokyo");
    expect(next.locale).toBe("ja_JP.UTF-8");
    expect(next.language).toBe(BROWSER_LANGUAGE);
    expect(judgeBrowser({ timezone: "Asia/Tokyo", offset: -540, language: "en-US", platform: "Linux aarch64" }, next).state).toBe("passed");
    expect(judgeBrowser({ timezone: "Asia/Tokyo", offset: -540, language: "ja-JP", platform: "Linux aarch64" }, next).state).toBe("passed");
  });

  it("全部通过才放行，并绑定规则、跟随出口时区", async () => {
    const { gate, context } = setup();
    const result = await runFullCheck(context);
    expect(failures(result.report)).toEqual([]);
    expect(result.opened).toBe(true);
    expect(gate.mode).toBe("open");
    expect(context.config().exitRule.countryCode).toBe("US");
    expect(context.config().timezone).toBe("America/Los_Angeles");
    expect(context.config().language).toBe(BROWSER_LANGUAGE);
    expect(result.targets.claude.state).toBe("passed");
    expect(result.targets.cursor.state).toBe("passed");
    expect(result.targets.codex.state).toBe("passed");
    expect(result.targets.claude.hosts?.map((item) => item.host)).toEqual(["claude.ai", "api.anthropic.com"]);
    expect(result.targets.cursor.hosts?.map((item) => item.host)).toEqual(["authenticator.cursor.sh", "api3.cursor.sh"]);
    expect(result.targets.codex.hosts?.every((item) => item.state === "passed")).toBe(true);
    expect(gate.blockedAgents()).toEqual({});
    expect(gate.fault).toBe(false);
  });

  it("虚拟机能直连公网时不放行", async () => {
    const { gate, guest, context } = setup();
    guest.boundaryOverride = { public_connected: true, interfaces: ["lo", "tun0", "eth0"] };
    const result = await runFullCheck(context);
    expect(failedIds(result.report)).toContain("egress_policy");
    expect(authorizes(result.report)).toBe(false);
    expect(gate.mode).toBe("closed");
  });

  it("能读到宿主私有文件或访问到宿主时不放行", async () => {
    const { guest, context } = setup();
    guest.boundaryOverride = { private_file: "readable", host_reached: ["192.168.1.2"] };
    const result = await runFullCheck(context);
    expect(failedIds(result.report)).toEqual(expect.arrayContaining(["filesystem_boundary", "management_boundary"]));
  });

  it("终端出口与规则不符时不放行", async () => {
    const { guest, context } = setup();
    guest.exitIp = "114.114.114.114";
    const result = await runFullCheck(context);
    expect(failedIds(result.report)).toEqual(["exit_consistency"]);
  });

  it("未列入检查的工具不采样目标域名", async () => {
    const sampled: string[] = [];
    const { gate, context } = setup({
      agentsToCheck: () => ["claude"],
      sampleTarget: async (host) => {
        sampled.push(host);
        return { url: `https://${host}/cdn-cgi/trace`, ip: EXIT_IP, country: "US" };
      },
    });
    const result = await runFullCheck(context);
    expect(sampled.sort()).toEqual(["api.anthropic.com", "claude.ai"]);
    expect(result.targets.claude.state).toBe("passed");
    expect(result.targets.cursor).toMatchObject({ skipped: true, detail: "没有账号，跳过检查" });
    expect(result.targets.codex.skipped).toBe(true);
    expect(gate.blockedAgents()).toEqual({});
  });

  it("某个工具的目标域名走大陆出口时只限制该工具，整网仍放行", async () => {
    const { gate, context } = setup({
      sampleTarget: async (host) =>
        host.includes("cursor")
          ? { url: `https://${host}/`, ip: "114.114.114.114", country: "CN" }
          : { url: `https://${host}/`, ip: EXIT_IP, country: "US" },
    });
    const result = await runFullCheck(context);
    expect(result.opened).toBe(true);
    expect(gate.mode).toBe("open");
    expect(result.targets.cursor.state).toBe("failed");
    expect(result.targets.claude.state).toBe("passed");
    expect(gate.authorize({ host: "authenticator.cursor.sh", port: 443 }).allow).toBe(false);
    expect(gate.authorize({ host: "cursor.com", port: 443 }).allow).toBe(false);
    expect(gate.authorize({ host: "claude.ai", port: 443 }).allow).toBe(true);
    expect(gate.authorize({ host: "chatgpt.com", port: 443 }).allow).toBe(true);
  });

  it("检查被取消后不改动门禁", async () => {
    const { gate, context } = setup({ cancelled: () => true });
    gate.close("用户已暂停网络");
    const result = await runFullCheck(context);
    expect(result.opened).toBe(false);
    expect(gate.mode).toBe("closed");
  });

  it("复核发现出口变化立即关闭", async () => {
    let ip = EXIT_IP;
    const { gate, context } = setup({ sampleExit: async () => ip, locate: async (value) => location(value, value === EXIT_IP ? "US" : "JP") });
    const { report } = await runFullCheck(context);
    const options = { browser: true };
    expect(await runRecheck(context, report, options)).toMatchObject({ renewed: true });
    ip = "9.9.9.9";
    expect(await runRecheck(context, report, options)).toMatchObject({ renewed: false });
    expect(gate.mode).toBe("closed");
  });

  it("复核发现某个工具的目标域名违规时只限制该工具，整网继续放行", async () => {
    let violate = false;
    const { gate, context } = setup({
      sampleTarget: async (host) =>
        violate && host.includes("cursor")
          ? { url: `https://${host}/cdn-cgi/trace`, ip: "114.114.114.114", country: "CN" }
          : { url: `https://${host}/cdn-cgi/trace`, ip: EXIT_IP, country: "US" },
    });
    const { report } = await runFullCheck(context);
    expect(gate.mode).toBe("open");
    violate = true;
    expect(await runRecheck(context, report, { browser: false })).toMatchObject({ renewed: true });
    expect(gate.mode).toBe("open");
    expect(gate.authorize({ host: "api2.cursor.sh", port: 443 }).allow).toBe(false);
    expect(gate.authorize({ host: "claude.ai", port: 443 }).allow).toBe(true);
    violate = false;
    expect(await runRecheck(context, report, { browser: false })).toMatchObject({ renewed: true });
    expect(gate.authorize({ host: "api2.cursor.sh", port: 443 }).allow).toBe(true);
  });

  it("出口采样超时只暂停转发，恢复后继续放行", async () => {
    let fail = false;
    const { gate, context } = setup({
      sampleExit: async () => {
        if (fail) throw new Error("请求超时");
        return EXIT_IP;
      },
    });
    const { report } = await runFullCheck(context);
    fail = true;
    expect(await runRecheck(context, report, { browser: false })).toMatchObject({ renewed: false, suspended: true });
    expect(gate.mode).toBe("open");
    expect(gate.held("example.com")).toBe(true);
    fail = false;
    expect(await runRecheck(context, report, { browser: false })).toMatchObject({ renewed: true, ip: EXIT_IP });
    expect(gate.held("example.com")).toBe(false);
  });

  it("定位失败按无法验证处理", async () => {
    let fail = false;
    const { gate, context } = setup({
      locate: async (ip) => {
        if (fail) throw new Error("定位超时");
        return location(ip);
      },
    });
    const { report } = await runFullCheck(context);
    fail = true;
    expect(await runRecheck(context, report, { browser: false })).toMatchObject({ suspended: true });
    expect(gate.mode).toBe("open");
  });

  it("超过暂停上限仍无法验证时断开", async () => {
    const { clock, advance } = fakeClock();
    const gate = new Gate(clock);
    let fail = false;
    const { context } = setup(
      {
        sampleExit: async () => {
          if (fail) throw new Error("请求超时");
          return EXIT_IP;
        },
      },
      gate,
    );
    const { report } = await runFullCheck(context);
    fail = true;
    await runRecheck(context, report, { browser: false });
    advance(SUSPEND_MS - 1);
    // 重复暂停不重新计时。
    await runRecheck(context, report, { browser: false });
    expect(gate.mode).toBe("open");
    let expired = false;
    gate.once("expired", () => (expired = true));
    advance(1);
    gate.expireIfNeeded();
    expect(gate.mode).toBe("closed");
    expect(gate.reason).toContain("无法验证");
    expect(expired).toBe(true);
  });

  it("网络变化后出口 IP 不同则断开", async () => {
    const { gate, context } = setup();
    const { report } = await runFullCheck(context);
    gate.suspend("宿主网络发生变化");
    expect(await runRecheck(context, report, { browser: false, expectIp: "9.9.9.9" })).toMatchObject({ renewed: false });
    expect(gate.mode).toBe("closed");
  });

  it("作废的复核不能恢复转发", async () => {
    let cancelled = false;
    const { gate, context } = setup({ cancelled: () => cancelled });
    const { report } = await runFullCheck(context);
    gate.suspend("宿主网络发生变化");
    cancelled = true;
    expect(await runRecheck(context, report, { browser: false })).toMatchObject({ renewed: false });
    expect(gate.held("example.com")).toBe(true);
  });

  it("某个工具的目标域名无法验证时只暂停该工具", async () => {
    const { clock, advance } = fakeClock();
    const gate = new Gate(clock);
    let fail = false;
    const { context } = setup(
      {
        sampleTarget: async (host) =>
          fail && host.includes("cursor")
            ? { url: `https://${host}/cdn-cgi/trace`, error: "请求超时" }
            : { url: `https://${host}/cdn-cgi/trace`, ip: EXIT_IP, country: "US" },
      },
      gate,
    );
    const { report } = await runFullCheck(context);
    fail = true;
    expect(await runRecheck(context, report, { browser: false })).toMatchObject({ renewed: true });
    expect(gate.held("api2.cursor.sh")).toBe(true);
    expect(gate.held("claude.ai")).toBe(false);
    expect(gate.blockedAgents()).toEqual({});
    advance(SUSPEND_MS);
    gate.expireIfNeeded();
    expect(gate.mode).toBe("open");
    expect(gate.authorize({ host: "api2.cursor.sh", port: 443 }).allow).toBe(false);
    // 已经受限后继续无法验证，不再转回暂停。
    await runRecheck(context, report, { browser: false });
    expect(gate.held("api2.cursor.sh")).toBe(false);
    fail = false;
    await runRecheck(context, report, { browser: false });
    expect(gate.authorize({ host: "api2.cursor.sh", port: 443 }).allow).toBe(true);
  });

  it("慢检查项不会拖延断网", async () => {
    const { gate, guest, context } = setup();
    const { report } = await runFullCheck(context);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const dump = guest.browserDump.bind(guest);
    guest.browserDump = async () => {
      await blocked;
      return dump(false);
    };
    context.sampleExit = async () => "114.114.114.114";
    const pending = runRecheck(context, report, { browser: true });
    await vi.waitFor(() => expect(gate.mode).toBe("closed"));
    release();
    expect(await pending).toMatchObject({ renewed: false });
  });

  it("慢复核在租约将尽时仍保持放行，通过后继续", async () => {
    const { clock, advance } = fakeClock();
    const gate = new Gate(clock);
    const { guest, context } = setup({}, gate);
    const { report } = await runFullCheck(context);
    expect(gate.mode).toBe("open");
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const dump = guest.browserDump.bind(guest);
    guest.browserDump = async () => {
      await blocked;
      return dump(false);
    };
    advance(LEASE_MS.open - 5_000);
    const pending = runRecheck(context, report, { browser: true });
    advance(30_000);
    gate.expireIfNeeded();
    expect(gate.mode).toBe("open");
    release();
    expect(await pending).toMatchObject({ renewed: true });
    expect(gate.mode).toBe("open");
  });
});
