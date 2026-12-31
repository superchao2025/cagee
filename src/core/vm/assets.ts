import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseProxyUrl, type UpstreamConfig } from "../config";
import { paths } from "../paths";
import { readSystemProxy } from "../gateway/upstream";

export const vfkitAsset = {
  url: "https://github.com/crc-org/vfkit/releases/download/v0.6.4/vfkit",
  sha256: "0ed83fc8ca7aa708598835480dba1362406aa7cd1dab3b27464eb76327d9652d",
};

export const hevAsset = {
  url: "https://github.com/heiher/hev-socks5-tunnel/releases/download/2.21.0/hev-socks5-tunnel-linux-arm64",
  sha256: "06d08f6f9f14a7531b929a80db46e7157c7fbf71ea633bee7c6e2592b0af69ca",
};

/** 虚拟机内运行监督脚本和探测脚本用的 Node。 */
export const nodeAsset = {
  version: "v24.24.0",
  name: "node-v24.24.0-linux-arm64",
  url: "https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-arm64.tar.gz",
  sha256: "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
};

/** 虚拟机内跨工具接力时读取会话记录（https://github.com/wilbeibi/catchup）。 */
export const catchupAsset = {
  version: "1.7.0",
  url: "https://github.com/wilbeibi/catchup/releases/download/v1.7.0/catchup_linux_arm64.tar.gz",
  sha256: "822769f6d0539badb083a5cf6877270438ea90308dd82d6471baf1ec7e55b540",
};

const debianBase = "https://cloud.debian.org/images/cloud/trixie/latest/";
export const debianImage = "debian-13-genericcloud-arm64.tar.xz";

export type Progress = (message: string) => void;

export function run(file: string, args: string[], options: { timeoutMs?: number; cwd?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: options.timeoutMs, cwd: options.cwd, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${path.basename(file)} 失败：${(stderr || err.message).trim().slice(-500)}`));
      else resolve(stdout);
    });
  });
}

/** 宿主侧下载沿用同一上游配置：proxy 模式下不会直连。 */
export async function curlArgs(upstream: UpstreamConfig): Promise<string[]> {
  if (upstream.mode === "system") {
    return ["--noproxy", "*", ...(upstream.bindAddress ? ["--interface", upstream.bindAddress] : [])];
  }
  const url = upstream.mode === "proxy" ? upstream.url : await readSystemProxy();
  const proxy = parseProxyUrl(url);
  const auth = proxy.username ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password ?? "")}@` : "";
  const scheme = proxy.protocol === "socks5" ? "socks5h" : "http";
  return ["--noproxy", "", "--proxy", `${scheme}://${auth}${proxy.host}:${proxy.port}`];
}

async function digest(file: string, algorithm: "sha256" | "sha512"): Promise<string> {
  const hash = createHash(algorithm);
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function download(url: string, dest: string, upstream: UpstreamConfig): Promise<void> {
  const part = `${dest}.part`;
  await run("/usr/bin/curl", ["-fsSL", "--retry", "3", "-C", "-", "--proto", "=https", ...(await curlArgs(upstream)), "-o", part, url], {
    timeoutMs: 30 * 60_000,
  });
  fs.renameSync(part, dest);
}

async function fetchVerified(
  asset: { url: string; sha256: string },
  dest: string,
  upstream: UpstreamConfig,
  progress: Progress,
): Promise<string> {
  if (fs.existsSync(dest) && (await digest(dest, "sha256")) === asset.sha256) return dest;
  progress(`下载 ${path.basename(dest)}`);
  fs.rmSync(dest, { force: true });
  await download(asset.url, dest, upstream);
  if ((await digest(dest, "sha256")) !== asset.sha256) {
    fs.rmSync(dest, { force: true });
    throw new Error(`${path.basename(dest)} 校验和不匹配`);
  }
  fs.chmodSync(dest, 0o700);
  return dest;
}

/**
 * 修补版 vfkit：修复 vz 重复关闭 vsock 描述符、以及接收出错后不再接受新连接的问题。
 * 由 scripts/build-vfkit.sh 生成；校验文件记录构建时的 sha256。
 */
export async function patchedVfkit(): Promise<string | undefined> {
  const binary = path.join(paths.bin, "vfkit-patched");
  try {
    const expected = fs.readFileSync(`${binary}.sha256`, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(expected) && (await digest(binary, "sha256")) === expected) return binary;
  } catch {
    // 没有修补版或校验文件损坏时退回官方版本。
  }
  return undefined;
}

export async function ensureVfkit(upstream: UpstreamConfig, progress: Progress): Promise<string> {
  const patched = await patchedVfkit();
  if (patched) return patched;
  if (fs.existsSync(path.join(paths.bin, "vfkit-patched"))) progress("修补版 vfkit 校验失败，改用官方版本");
  return fetchVerified(vfkitAsset, path.join(paths.bin, "vfkit"), upstream, progress);
}

export function ensureHev(upstream: UpstreamConfig, progress: Progress): Promise<string> {
  return fetchVerified(hevAsset, path.join(paths.bin, "hev-socks5-tunnel-linux-arm64"), upstream, progress);
}

export function ensureNode(upstream: UpstreamConfig, progress: Progress): Promise<string> {
  return fetchVerified(nodeAsset, path.join(paths.bin, `${nodeAsset.name}.tar.gz`), upstream, progress);
}

export function ensureCatchup(upstream: UpstreamConfig, progress: Progress): Promise<string> {
  return fetchVerified(catchupAsset, path.join(paths.bin, `catchup-${catchupAsset.version}-linux-arm64.tar.gz`), upstream, progress);
}

/** 返回解压后的 Debian 原始磁盘镜像（只读基础盘）。 */
export async function ensureBaseImage(upstream: UpstreamConfig, progress: Progress): Promise<string> {
  const raw = path.join(paths.images, "debian-13-arm64.raw");
  if (fs.existsSync(raw)) return raw;
  const archive = path.join(paths.images, debianImage);
  progress("下载 Debian 13 镜像校验清单");
  const sumsFile = path.join(paths.images, "SHA512SUMS");
  fs.rmSync(sumsFile, { force: true });
  await download(`${debianBase}SHA512SUMS`, sumsFile, upstream);
  const line = fs.readFileSync(sumsFile, "utf8").split("\n").find((item) => item.trim().endsWith(`  ${debianImage}`));
  if (!line) throw new Error("校验清单中没有目标镜像");
  const expected = line.trim().split(/\s+/)[0];
  if (!fs.existsSync(archive) || (await digest(archive, "sha512")) !== expected) {
    progress("下载 Debian 13 镜像");
    fs.rmSync(archive, { force: true });
    await download(`${debianBase}${debianImage}`, archive, upstream);
    if ((await digest(archive, "sha512")) !== expected) {
      fs.rmSync(archive, { force: true });
      throw new Error("Debian 镜像校验和不匹配");
    }
  }
  progress("解压镜像");
  const work = fs.mkdtempSync(path.join(paths.images, "extract-"));
  try {
    await run("/usr/bin/tar", ["-xJf", archive, "-C", work], { timeoutMs: 15 * 60_000 });
    fs.renameSync(path.join(work, "disk.raw"), raw);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return raw;
}
