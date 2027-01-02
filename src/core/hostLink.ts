/** 把终端里的回环地址改写成本机端口映射后的地址。 */

export interface PortMappingLike {
  guest: number;
  host: number | null;
  state: "mapped" | "conflict";
}

export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
  } catch {
    return false;
  }
}

/**
 * 优先把链接里的端口当作虚拟机端口；虚拟机里没有这个端口、而它正好是已映射的本机端口时，直接使用。
 * 其他端口一律拒绝，避免打开与虚拟机无关的本机服务。
 */
export function hostUrlForGuestLink(url: string, ports: PortMappingLike[], forwardPorts: boolean): string {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("只能打开 http/https 链接");
  if (!isLoopbackUrl(url)) return parsed.href;
  if (!forwardPorts) throw new Error("端口映射已关闭，无法在本机打开虚拟机地址");
  const guestPort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  const mapping =
    ports.find((item) => item.guest === guestPort) ?? ports.find((item) => item.state === "mapped" && item.host === guestPort);
  if (!mapping || mapping.state !== "mapped" || mapping.host == null) {
    throw new Error(`虚拟机端口 ${guestPort} 尚未映射到本机`);
  }
  parsed.hostname = "127.0.0.1";
  parsed.port = String(mapping.host);
  return parsed.href;
}
