// 出口采样：用 AWS 的公网探测地址判断出口。该地址在境外，能看到日本出口。
import { isPublicIPv4 } from "../gateway/policy";
import type { Dialer } from "../gateway/upstream";
import { fetchViaDialer } from "./https";

export const exitServices = [{ url: "https://checkip.amazonaws.com", format: "plain" }] as const;

const HEDGE_MS = 1_000;
const REQUEST_MS = 7_000;

export class ExitProbeError extends Error {
  constructor(
    message: string,
    /** 纯超时：监测时可在现有租约内重试。 */
    readonly transient: boolean,
  ) {
    super(message);
  }
}

export function parseExitBody(body: string, format: "plain" | "trace"): string {
  let value: string;
  if (format === "trace") {
    const lines = body.split("\n").filter((line) => line.startsWith("ip="));
    if (lines.length !== 1) throw new Error("trace 响应缺少唯一的 ip 行");
    value = lines[0].slice(3).trim();
  } else {
    value = body.trim();
  }
  if (!isPublicIPv4(value)) throw new Error("没有返回公网 IPv4");
  return value;
}

export async function sampleService(dialer: Dialer, url: string, format: "plain" | "trace", signal?: AbortSignal): Promise<string> {
  const result = await fetchViaDialer(url, { dialer, timeoutMs: REQUEST_MS, maxBytes: 4096, signal });
  if (result.status !== 200) throw new Error(`HTTP ${result.status}`);
  return parseExitBody(result.body, format);
}

/** 检查全部出口服务；任一失败或返回的 IP 不一致都不算取得出口。 */
export async function probeExitIp(
  dialer: Dialer,
  services: readonly { url: string; format: "plain" | "trace" }[] = exitServices,
  _hedgeMs = HEDGE_MS,
): Promise<string> {
  const results = await Promise.allSettled(services.map((service) => sampleService(dialer, service.url, service.format)));
  const ips: string[] = [];
  const errors: string[] = [];
  for (const [index, result] of results.entries()) {
    const host = new URL(services[index].url).hostname;
    if (result.status === "fulfilled") ips.push(result.value);
    else errors.push(`${host}：${(result.reason as Error).message}`);
  }
  if (errors.length) {
    const transient = errors.every((message) => message.includes("超时"));
    throw new ExitProbeError(`无法取得出口 IP：${[...new Set(errors)].join("；")}`, transient);
  }
  const unique = [...new Set(ips)];
  if (unique.length !== 1) throw new ExitProbeError(`出口 IP 不一致：${unique.join("、")}`, false);
  return unique[0];
}

export interface TargetSample {
  url: string;
  ip?: string;
  country?: string;
  error?: string;
}

const TARGET_HEDGE_MS = 2_000;

async function sampleTargetOnce(dialer: Dialer, url: string): Promise<TargetSample> {
  try {
    const result = await fetchViaDialer(url, { dialer, timeoutMs: REQUEST_MS, maxBytes: 4096 });
    if (result.status !== 200) return { url, error: `HTTP ${result.status}` };
    const ip = parseExitBody(result.body, "trace");
    const country = /^loc=([A-Z]{2})$/m.exec(result.body)?.[1];
    return { url, ip, country };
  } catch (err) {
    return { url, error: (err as Error).message };
  }
}

/** 目标域名自己看到的出口（Cloudflare trace），用来发现按域名分流。2 秒无响应时补发一次，两次都失败才算无法验证。 */
export function sampleTarget(dialer: Dialer, host: string): Promise<TargetSample> {
  const url = `https://${host}/cdn-cgi/trace`;
  return new Promise((resolve) => {
    let settled = false;
    let launched = 0;
    let finished = 0;
    const errors: string[] = [];
    let timer: NodeJS.Timeout | undefined;

    const finish = (sample: TargetSample) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(sample);
    };

    const launch = () => {
      if (settled || launched >= 2) return;
      launched += 1;
      void sampleTargetOnce(dialer, url).then((sample) => {
        finished += 1;
        if (sample.ip) {
          finish(sample);
          return;
        }
        errors.push(sample.error ?? "失败");
        if (launched < 2) launch();
        else if (finished >= launched) finish({ url, error: [...new Set(errors)].join("；") });
      });
    };

    timer = setTimeout(() => {
      if (!settled && launched < 2) launch();
    }, TARGET_HEDGE_MS);
    launch();
  });
}
