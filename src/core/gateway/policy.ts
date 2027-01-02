import net from "node:net";
import { AGENTS, type Agent } from "./agents";

export { AGENTS, agentCheckHosts, agentSlug, isAgent, parseAgent, type Agent } from "./agents";

/** 不允许作为出站目标的地址段（回环、私网、链路本地、组播、保留段）。 */
const blocked4 = new net.BlockList();
for (const [addr, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked4.addSubnet(addr, prefix, "ipv4");
}

const fakeIp = new net.BlockList();
fakeIp.addSubnet("198.18.0.0", 15, "ipv4");

export function isPublicIPv4(ip: string): boolean {
  return net.isIPv4(ip) && !blocked4.check(ip, "ipv4");
}

/** 本机代理软件 fake-ip 模式返回的地址段，仅对“域名解析结果”放行。 */
export function isFakeIp(ip: string): boolean {
  return net.isIPv4(ip) && fakeIp.check(ip, "ipv4");
}

const localSuffixes = [".localhost", ".local", ".internal", ".lan", ".home", ".home.arpa", ".localdomain"];

/** 只接受形似公网域名的目标。 */
export function isPublicName(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name.length === 0 || name.length > 253 || !name.includes(".")) return false;
  if (!/^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(name)) return false;
  // 纯数字与点组成的“域名”会被部分解析器当作 IP。
  if (/^[0-9.]+$/.test(name) || /(^|\.)0x[0-9a-f]+$/.test(name)) return false;
  return !localSuffixes.some((suffix) => name.endsWith(suffix));
}

export function matchesDomain(host: string, patterns: readonly string[]): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return patterns.some((pattern) =>
    pattern.startsWith("*.") ? name.endsWith(pattern.slice(1)) : name === pattern,
  );
}

export const agentDomains = {
  claude: ["claude.ai", "*.claude.ai", "claude.com", "*.claude.com", "anthropic.com", "*.anthropic.com"],
  cursor: [
    "cursor.com",
    "*.cursor.com",
    "cursor.sh",
    "*.cursor.sh",
    "*.cursorapi.com",
    "*.cursor-cdn.com",
    "x.ai",
    "*.x.ai",
    "grok.com",
    "*.grok.com",
  ],
  // 登录走 auth.openai.com，接口走 chatgpt.com；openai.com 一并纳入，限制时不会漏掉同属 OpenAI 的入口。
  codex: [
    "chatgpt.com",
    "*.chatgpt.com",
    "openai.com",
    "*.openai.com",
    "oaistatic.com",
    "*.oaistatic.com",
    "oaiusercontent.com",
    "*.oaiusercontent.com",
  ],
} as const;

/** 这个域名属于哪个工具；多个工具不会共用同一域名。 */
export function agentForHost(host: string): Agent | undefined {
  return AGENTS.find((agent) => matchesDomain(host, agentDomains[agent]));
}

/** 安装和更新虚拟机软件时唯一允许访问的域名。 */
export const installDomains = [
  "deb.debian.org",
  "security.debian.org",
  "*.debian.org",
  "claude.ai",
  "downloads.claude.ai",
  "storage.googleapis.com",
  "cursor.com",
  "downloads.cursor.com",
  "x.ai",
  "*.x.ai",
  "grok.com",
  "*.grok.com",
  "chatgpt.com",
  "releases.openai.com",
  // 官方安装脚本在 releases.openai.com 不可用时回退到 GitHub Releases。
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "dl.k8s.io",
  "cdn.dl.k8s.io",
  // 对话页的 ACP 适配器。
  "registry.npmjs.org",
] as const;
