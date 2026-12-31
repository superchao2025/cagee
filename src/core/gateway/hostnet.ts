import { execFile } from "node:child_process";
import os from "node:os";
import { isFakeIp } from "./policy";

/**
 * 供虚拟机尝试访问的宿主地址（隔离检查用）。
 * 回环和 198.18/15 在虚拟机里指向它自己（tun0、探测服务），不能拿来判断能否访问宿主。
 */
export function probeableHostAddresses(interfaces = os.networkInterfaces()): string[] {
  return Object.values(interfaces)
    .flatMap((list) => list ?? [])
    .filter((item) => !item.internal && item.family === "IPv4" && !isFakeIp(item.address))
    .map((item) => item.address);
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 3_000 }, (err, stdout) => resolve(err ? "" : stdout));
  });
}

/** 默认路由、网卡地址和系统代理的指纹；任一变化都要求重新检查。 */
export async function hostNetworkFingerprint(): Promise<string> {
  const interfaces = Object.entries(os.networkInterfaces())
    .flatMap(([name, list]) =>
      (list ?? []).filter((item) => !item.internal && item.family === "IPv4").map((item) => `${name}=${item.address}`),
    )
    .sort();
  const [route, proxy] = await Promise.all([
    run("/sbin/route", ["-n", "get", "default"]),
    run("/usr/sbin/scutil", ["--proxy"]),
  ]);
  const defaultRoute = [/gateway:\s*(\S+)/.exec(route)?.[1], /interface:\s*(\S+)/.exec(route)?.[1]].join("@");
  return JSON.stringify([interfaces, defaultRoute, proxy.replace(/\s+/g, " ")]);
}

export function watchHostNetwork(onChange: () => void, intervalMs = 2_000): () => void {
  let previous: string | undefined;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const current = await hostNetworkFingerprint();
      if (previous !== undefined && current !== previous) onChange();
      previous = current;
    } finally {
      busy = false;
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
