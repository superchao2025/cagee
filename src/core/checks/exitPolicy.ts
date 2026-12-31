// 出口规则语义移植自 Claude Cage（MIT）internal/exitpolicy。
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { ExitRule } from "../config";
import { resourceDir } from "../paths";
import type { Location } from "./geo";

export type State = "passed" | "failed" | "unknown";

export interface HostVerdict {
  host: string;
  state: State;
  detail: string;
}

export interface Verdict {
  state: State;
  detail: string;
  /** 目标域名检查按主机拆开的结果；整网检查项不带这项。 */
  hosts?: HostVerdict[];
  /** 该工具还没有账号，本次没有检查目标域名。 */
  skipped?: boolean;
}

let mainland: net.BlockList | undefined;

function mainlandList(): net.BlockList {
  if (mainland) return mainland;
  const list = new net.BlockList();
  const text = fs.readFileSync(path.join(resourceDir("assets"), "mainland-ipv4.txt"), "utf8");
  let count = 0;
  for (const line of text.split("\n")) {
    const [address, prefix] = line.trim().split("/");
    if (!address) continue;
    list.addSubnet(address, Number(prefix), "ipv4");
    count += 1;
  }
  if (count === 0) throw new Error("大陆网段表为空");
  mainland = list;
  return list;
}

export function isMainland(ip: string): boolean {
  return mainlandList().check(ip, "ipv4");
}

/** 中国大陆出口一律禁止，任何规则都不能豁免。 */
export function checkCountry(ip: string, location?: Location): Verdict {
  if (!net.isIPv4(ip)) return { state: "unknown", detail: "出口 IP 无效" };
  if (isMainland(ip)) return { state: "failed", detail: `出口 ${ip} 位于中国大陆网段` };
  if (!location || location.ip !== ip) return { state: "unknown", detail: `无法确认出口 ${ip} 的国家` };
  if (["ZZ", "XX"].includes(location.countryCode)) return { state: "unknown", detail: "定位结果没有国家" };
  if (location.countryCode === "CN") return { state: "failed", detail: `出口 ${ip} 定位为中国大陆` };
  return { state: "passed", detail: `${ip}（${location.countryCode}）` };
}

const same = (a?: string, b?: string) => (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();

export function needsBinding(rule: ExitRule): boolean {
  if (rule.mode === "static") return !rule.ip;
  if (rule.scope === "any") return false;
  if (!rule.countryCode) return true;
  if (rule.scope === "region") return !rule.region;
  if (rule.scope === "city") return !rule.region || !rule.city;
  return false;
}

/** 首次通过时记录基准出口；只填空字段，不覆盖已有值。 */
export function bindMissing(rule: ExitRule, location: Location): ExitRule {
  if (checkCountry(location.ip, location).state !== "passed") return rule;
  const next = { ...rule };
  if (next.mode === "static") {
    next.ip ||= location.ip;
    return next;
  }
  if (next.scope === "any") return next;
  next.countryCode ||= location.countryCode;
  if (next.scope === "region" || next.scope === "city") next.region ||= location.region;
  if (next.scope === "city") next.city ||= location.city;
  return next;
}

export function evaluate(rule: ExitRule, ip: string, location?: Location): Verdict {
  const country = checkCountry(ip, location);
  if (country.state === "failed") return country;
  if (rule.mode === "static" && rule.ip && rule.ip !== ip) {
    return { state: "failed", detail: `静态出口应为 ${rule.ip}，实际为 ${ip}` };
  }
  if (country.state !== "passed") return country;
  if (needsBinding(rule)) return { state: "unknown", detail: "出口规则尚未绑定基准" };
  const pass: Verdict = { state: "passed", detail: `${ip}（${[location!.countryCode, location!.region, location!.city].filter(Boolean).join(" / ")}）` };
  if (rule.mode === "static" || rule.scope === "any") return pass;
  if (!same(rule.countryCode, location!.countryCode)) {
    return { state: "failed", detail: `出口国家应为 ${rule.countryCode}，实际为 ${location!.countryCode}` };
  }
  if (rule.scope === "country") return pass;
  if (!location!.region) return { state: "unknown", detail: "定位缺少州省" };
  if (!same(rule.region, location!.region)) return { state: "failed", detail: `出口州省应为 ${rule.region}，实际为 ${location!.region}` };
  if (rule.scope === "region") return pass;
  if (!location!.city) return { state: "unknown", detail: "定位缺少城市" };
  if (!same(rule.city, location!.city)) return { state: "failed", detail: `出口城市应为 ${rule.city}，实际为 ${location!.city}` };
  return pass;
}

/** 目标域名看到的出口：禁止大陆，且国家须与规则一致（分流时 IP 可以不同）。 */
export function evaluateTarget(rule: ExitRule, ip: string, country: string | undefined, baseline?: Location): Verdict {
  if (isMainland(ip) || country === "CN") return { state: "failed", detail: `${ip} 是中国大陆出口，存在分流直连` };
  if (!country) return { state: "unknown", detail: `${ip} 无法确认国家` };
  const expected = rule.scope === "any" && rule.mode === "dynamic" ? undefined : (rule.countryCode ?? baseline?.countryCode);
  if (expected && !same(expected, country)) return { state: "failed", detail: `${ip} 位于 ${country}，与基准 ${expected} 不一致` };
  return { state: "passed", detail: `${ip}（${country}）` };
}
