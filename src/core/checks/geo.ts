import net from "node:net";
import type { Dialer } from "../gateway/upstream";
import { fetchViaDialer } from "./https";

export interface Location {
  ip: string;
  countryCode: string;
  region?: string;
  city?: string;
  timezone?: string;
  source: string;
}

type Raw = Record<string, unknown>;

const providers: { name: string; url: (ip: string) => string; requireSuccess?: boolean }[] = [
  { name: "ipwho.is", url: (ip) => `https://ipwho.is/${ip}`, requireSuccess: true },
  { name: "ip.sb", url: (ip) => `https://api.ip.sb/geoip/${ip}` },
  { name: "ipwhois.app", url: (ip) => `https://ipwhois.app/json/${ip}`, requireSuccess: true },
  { name: "geojs", url: (ip) => `https://get.geojs.io/v1/ip/geo/${ip}.json` },
  { name: "ipapi.co", url: (ip) => `https://ipapi.co/${ip}/json/` },
];

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function parseLocation(raw: Raw, ip: string, source: string, requireSuccess = false): Location {
  if (raw.error === true || raw.bogon === true || (requireSuccess && raw.success !== true)) throw new Error("定位服务返回失败");
  if (raw.ip !== ip) throw new Error("定位结果的 IP 不匹配");
  const countryCode = text(raw.country_code);
  if (!countryCode || !/^[A-Z]{2}$/.test(countryCode)) throw new Error("缺少国家代码");
  const rawZone = raw.timezone;
  let timezone = typeof rawZone === "string" ? rawZone : text((rawZone as Raw | undefined)?.id);
  if (timezone) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    } catch {
      timezone = undefined;
    }
  }
  return { ip, countryCode, region: text(raw.region), city: text(raw.city), timezone, source };
}

const cache = new Map<string, { at: number; value: Location }>();

export async function lookupLocation(dialer: Dialer, ip: string): Promise<Location> {
  if (!net.isIPv4(ip)) throw new Error("IP 无效");
  const hit = cache.get(ip);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.value;
  const errors: string[] = [];
  for (const provider of providers) {
    try {
      const result = await fetchViaDialer(provider.url(ip), { dialer, timeoutMs: 8_000 });
      if (result.status !== 200) throw new Error(`HTTP ${result.status}`);
      const value = parseLocation(JSON.parse(result.body) as Raw, ip, provider.name, provider.requireSuccess);
      cache.set(ip, { at: Date.now(), value });
      if (cache.size > 64) cache.delete(cache.keys().next().value!);
      return value;
    } catch (err) {
      errors.push(`${provider.name}: ${(err as Error).message}`);
    }
  }
  throw new Error(`无法定位出口 ${ip}（${errors.join("；")}）`);
}
