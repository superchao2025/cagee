import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Share, VmLayout } from "../checks/runner";
import { checkDependency, checkWorkspace, mountDependencies, outermostDirs, type Config } from "../config";
import { paths, resourceDir } from "../paths";
import { sessionContext } from "../sessionContext";
import {
  bridgeScript,
  MARKERS_COMMAND,
  missingExtras,
  requiredExtras,
  type Extra,
} from "./bridgeGuest";
import { catchupAsset, ensureBaseImage, ensureCatchup, ensureHev, ensureNode, ensureVfkit, nodeAsset, run, type Progress } from "./assets";
import { writeCloudInit } from "./cloudInit";
import { SshGuest } from "./guest";
import { LIVE_SHARE_ROOT, LIVE_SHARE_TAG, LiveShares, liveRootScript, planShares, shareRequest, supportsLiveShares } from "./liveShares";
import { ensureKey, pushFiles, quote, sshExec, waitForSsh, writeSshConfig } from "./ssh";
import { killOrphanProxies } from "./sshGroup";
import { controlMaster } from "./sshMaster";
import { countNics, killStale, VfkitProcess } from "./vfkit";

export const PROBE_SHARE = { tag: "cageprobe", guest: "/mnt/cage-probe" };
export const TMP_SHARE_TAG = "cagetmp";
export const components = ["base", "claude", "cursor", "codex"] as const;
export type Component = (typeof components)[number];

export interface InstallUpdate {
  message: string;
  progress: number | null;
}

/** 从安装脚本输出里抽出百分比和最后一行说明，供界面显示进度。 */
export function parseInstallOutput(text: string): InstallUpdate {
  const lines = text
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  let progress: number | null = null;
  for (const line of lines) {
    const curl = /^(\d{1,3})\s+\S+\s+(\d{1,3})\s+/.exec(line);
    if (curl) progress = Math.min(100, Number(curl[2]));
    const percents = [...line.matchAll(/(\d{1,3}(?:\.\d+)?)%/g)];
    if (percents.length) progress = Math.min(100, Number(percents[percents.length - 1]![1]));
  }
  const message = (lines.at(-1) ?? "").slice(0, 120);
  return { message, progress };
}

function existingShares(dirs: string[], prefix: string, check: (dir: string) => string): Share[] {
  const shares: Share[] = [];
  for (const dir of dirs) {
    // 缓存或项目目录被清理后跳过，避免启动时 lstat 失败。
    if (!fs.existsSync(dir)) continue;
    shares.push({ tag: `${prefix}${shares.length}`, path: check(dir) });
  }
  return shares;
}

export function workspaceShares(workspaces: string[]): Share[] {
  return existingShares(workspaces, "ws", checkWorkspace);
}

export function dependencyShares(dependencies: string[]): Share[] {
  return existingShares(dependencies, "dep", checkDependency);
}

/** 把宿主家目录下的缓存链到虚拟机用户家目录，并记下依赖路径供会话读取。 */
export function dependencyLinkScript(dependencies: string[], hostHome: string, guestHome = "/home/cage"): string {
  const lines = ["set -e", `mkdir -p ${quote(`${guestHome}/.cage`)}`];
  for (const dep of dependencies) {
    const rel = path.relative(hostHome, dep);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    const guestPath = path.posix.join(guestHome, rel.split(path.sep).join("/"));
    lines.push(`mkdir -p ${quote(path.posix.dirname(guestPath))}`);
    lines.push(
      `if [ ! -e ${quote(guestPath)} ] || [ -L ${quote(guestPath)} ]; then ln -sfn ${quote(dep)} ${quote(guestPath)}; fi`,
    );
  }
  const sdk = dependencies.find((dir) => dir.endsWith(`${path.sep}Library${path.sep}Android${path.sep}sdk`) || dir.endsWith("/Library/Android/sdk"));
  const env = [
    sdk ? `export ANDROID_HOME=${quote(sdk)}` : "",
    sdk ? `export ANDROID_SDK_ROOT=${quote(sdk)}` : "",
  ].filter(Boolean);
  lines.push(`printf '%s\\n' ${quote(JSON.stringify(dependencies))} > ${quote(`${guestHome}/.cage/dependencies.json`)}`);
  lines.push(`printf '%s\\n' ${quote(env.join("\n"))} > ${quote(`${guestHome}/.cage/deps.env`)}`);
  return lines.join("\n");
}

export class VmManager {
  readonly guest = new SshGuest();
  private process: VfkitProcess | undefined;
  private readonly stopRequested = new WeakSet<VfkitProcess>();
  private shares: Share[] = [];
  /** 有它时项目目录可以在运行中增减。 */
  private live: LiveShares | undefined;
  /** 当前虚拟机实际挂载的工作区。 */
  mountedWorkspaces: string[] = [];
  /** 当前虚拟机实际挂载的依赖目录。 */
  mountedDependencies: string[] = [];
  /** 当前虚拟机启动时是否开启了本机编译，决定缓存目录是否自动挂载。 */
  appliedHostBuild = false;
  /** 当前虚拟机启动时使用的 CPU 数。 */
  appliedCpus = 0;
  /** 当前虚拟机启动时使用的内存上限，单位 MiB。 */
  appliedMemoryMiB = 0;
  /** 当前虚拟机启动时使用的磁盘大小，单位 G。 */
  appliedDiskGiB = 0;
  /** 当前虚拟机启动时使用的交换区大小，单位 G。 */
  appliedSwapGiB = 0;

  get running(): boolean {
    return !!this.process?.running;
  }

  /** 只在虚拟机意外退出时回调；主动 stop() 不算。 */
  onExit(listener: () => void): void {
    const current = this.process;
    void current?.exited.then(() => {
      if (!this.stopRequested.has(current)) listener();
    });
  }

  async layout(): Promise<VmLayout> {
    if (!this.process?.running) throw new Error("虚拟机未运行");
    const live = this.live ? [{ tag: LIVE_SHARE_TAG, path: LIVE_SHARE_ROOT }, ...this.live.shares] : [];
    return { nics: countNics(this.process.args), shares: [...live, ...this.shares] };
  }

  get liveShares(): boolean {
    return this.running && !!this.live;
  }

  /** 不重启，把项目目录调整成现在的列表。 */
  async syncWorkspaces(workspaces: string[]): Promise<void> {
    const live = this.live;
    if (!live || !this.running) throw new Error("当前虚拟机不支持运行中增减目录");
    const listed = workspaces.map((dir) => (fs.existsSync(dir) ? fs.realpathSync(dir) : dir));
    const { add, remove } = planShares(this.mountedWorkspaces, listed, outermostDirs(workspaces));
    await live.apply(add.map((dir) => checkWorkspace(dir)), remove);
    if (this.live === live) this.mountedWorkspaces = live.shares.map((share) => share.path);
  }

  private async prepareDisk(config: Config, progress: Progress): Promise<string> {
    const disk = path.join(paths.vm, "disk.raw");
    const bytes = config.vm.diskGiB * 1024 ** 3;
    if (fs.existsSync(disk)) {
      // 只扩大、不缩小，避免已有虚拟机磁盘被截断。
      if (fs.statSync(disk).size < bytes) {
        progress("扩大虚拟机磁盘");
        fs.truncateSync(disk, bytes);
      }
      return disk;
    }
    const base = await ensureBaseImage(config.upstream, progress);
    progress("创建虚拟机磁盘");
    const tmp = `${disk}.tmp`;
    fs.rmSync(tmp, { force: true });
    // APFS clonefile：瞬时完成且不额外占空间。
    await run("/bin/cp", ["-c", base, tmp]);
    fs.truncateSync(tmp, bytes);
    fs.renameSync(tmp, disk);
    return disk;
  }

  async start(config: Config, progress: Progress): Promise<void> {
    if (this.running) return;
    await killStale();
    const orphans = await killOrphanProxies(paths.sshSocket);
    if (orphans) progress(`清理了 ${orphans} 个遗留的连接进程`);
    const vfkit = await ensureVfkit(config.upstream, progress);
    const hev = await ensureHev(config.upstream, progress);
    const node = await ensureNode(config.upstream, progress);
    const catchup = await ensureCatchup(config.upstream, progress);
    const disk = await this.prepareDisk(config, progress);
    const workspaces = workspaceShares(outermostDirs(config.workspaces));
    const dependencies = dependencyShares(mountDependencies(config));
    fs.mkdirSync(paths.tmp, { recursive: true, mode: 0o700 });
    const dynamic = await supportsLiveShares(vfkit);
    this.live = undefined;
    this.shares = [
      ...(dynamic ? [] : workspaces),
      ...dependencies,
      // ~/.cagemate 里只有这个子目录可见，按原路径挂载，两端用同一路径交换文件。
      { tag: TMP_SHARE_TAG, path: fs.realpathSync(paths.tmp) },
      { tag: PROBE_SHARE.tag, path: fs.realpathSync(paths.probe) },
    ];
    const publicKey = await ensureKey();
    writeSshConfig();

    progress("启动虚拟机");
    this.guest.reset();
    this.process = new VfkitProcess(vfkit, {
      cpus: config.vm.cpus,
      memoryMiB: config.vm.memoryMiB,
      disk,
      cloudInit: writeCloudInit(publicKey),
      shares: this.shares,
    });
    this.appliedCpus = config.vm.cpus;
    this.appliedMemoryMiB = config.vm.memoryMiB;
    this.appliedDiskGiB = config.vm.diskGiB;
    this.appliedSwapGiB = config.vm.swapGiB;
    this.appliedHostBuild = config.hostBridge.hostBuild;
    try {
      await waitForSsh(() => this.running);
      // 控制命令共用一条连接，多个会话并行；默认上限 10 不够。sshd -i 每次登录都重新读取配置。
      await sshExec(
        "sudo mkdir -p /etc/ssh/sshd_config.d && printf 'MaxSessions 100\\nMaxStartups 64:30:128\\n' | sudo tee /etc/ssh/sshd_config.d/cagee.conf >/dev/null",
        { timeoutMs: 20_000, fresh: true },
      );
      progress("安装隧道服务");
      await this.installTunnel(hev, config.vm.swapGiB);
      await this.installNode(node);
      await this.installCatchup(catchup);
      if (dynamic) {
        await shareRequest(paths.shareSocket);
        await sshExec(liveRootScript(), { timeoutMs: 30_000 });
        const live = new LiveShares({
          replace: (table) => shareRequest(paths.shareSocket, table),
          exec: (script) => sshExec(`bash -c ${quote(script)}`, { timeoutMs: 60_000 }),
        });
        await live.apply(workspaces.map((share) => share.path), []);
        this.live = live;
      }
      for (const share of this.shares) {
        const target = share.tag === PROBE_SHARE.tag ? PROBE_SHARE.guest : share.path;
        await sshExec(
          `sudo mkdir -p ${quote(target)} && (mountpoint -q ${quote(target)} || sudo mount -t virtiofs ${share.tag} ${quote(target)})`,
          { timeoutMs: 30_000 },
        );
      }
      this.mountedWorkspaces = workspaces.map((share) => share.path);
      this.mountedDependencies = dependencies.map((share) => share.path);
      await sshExec(`sudo -u cage bash -lc ${quote(dependencyLinkScript(this.mountedDependencies, os.homedir()))}`, {
        timeoutMs: 30_000,
      });
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  private async installTunnel(hev: string, swapGiB: number): Promise<void> {
    // guest/ 是 shell 与配置文件，dist/guest/ 是编译出的监督脚本。
    const files = [resourceDir("guest"), path.resolve(__dirname, "..", "..", "guest")].flatMap((dir) =>
      fs
        .readdirSync(dir)
        .filter((name) => !name.endsWith(".map") && fs.statSync(path.join(dir, name)).isFile())
        .map((name) => ({ source: path.join(dir, name), name })),
    );
    files.push({ source: hev, name: "hev-socks5-tunnel" });
    await pushFiles(files, "/tmp/cage-guest");
    await sshExec(`sudo bash /tmp/cage-guest/setup-tunnel.sh /tmp/cage-guest ${swapGiB}`, { timeoutMs: 180_000 });
  }

  private async installNode(archive: string): Promise<void> {
    const current = await sshExec(
      "/usr/local/lib/cage/node --version 2>/dev/null || true; test -f /usr/local/lib/cage/lib/node_modules/npm/bin/npm-cli.js && echo npm || true",
      { timeoutMs: 20_000 },
    );
    const [version, npm] = current.trim().split("\n");
    if (version === nodeAsset.version && npm === "npm") return;
    const input = fs.readFileSync(archive);
    await sshExec(
      `sudo install -d -m 755 /usr/local/lib/cage && sudo tar -xzf - -C /usr/local/lib/cage --no-same-owner --strip-components=2 ${nodeAsset.name}/bin/node`,
      { input, timeoutMs: 180_000 },
    );
    // npm 只用来按锁文件安装对话页的适配器，取自同一个校验过的安装包。
    await sshExec(
      `sudo rm -rf /usr/local/lib/cage/lib/node_modules/npm && sudo tar -xzf - -C /usr/local/lib/cage --no-same-owner --strip-components=1 ${nodeAsset.name}/lib/node_modules/npm`,
      { input, timeoutMs: 180_000 },
    );
  }

  /** 锁文件与已安装的一致时不用重装。 */
  async adaptersReady(): Promise<boolean> {
    const out = await sshExec(
      "cmp -s /usr/local/lib/cage/acp-package-lock.json /usr/local/lib/cage/acp/installed.lock && echo ok || true",
      { timeoutMs: 20_000 },
    );
    return out.trim() === "ok";
  }

  installAdapters(progress: (update: InstallUpdate) => void): Promise<void> {
    return this.runSetup("acp", progress);
  }

  private async installCatchup(archive: string): Promise<void> {
    const current = await sshExec("/usr/local/lib/cage/catchup --version 2>/dev/null || true", { timeoutMs: 20_000 });
    if (current.trim() === `catchup ${catchupAsset.version}`) return;
    await sshExec("sudo tar -xzf - -C /usr/local/lib/cage --no-same-owner catchup", {
      input: fs.readFileSync(archive),
      timeoutMs: 180_000,
    });
  }

  async missingComponents(): Promise<Component[]> {
    const out = await sshExec("ls /var/lib/cage/ 2>/dev/null || true", { timeoutMs: 20_000 });
    const present = new Set(out.split("\n"));
    return components.filter((name) => !present.has(`installed-${name}`));
  }

  installComponent(component: Component, progress: (update: InstallUpdate) => void): Promise<void> {
    return this.runSetup(component, progress);
  }

  private async runSetup(component: string, progress: (update: InstallUpdate) => void): Promise<void> {
    const log = fs.createWriteStream(path.join(paths.logs, "install.log"), { flags: "a", mode: 0o600 });
    let buffer = "";
    const label = component === "cursor" ? "grok" : component;
    try {
      progress({ message: `正在安装 ${label}`, progress: 0 });
      await sshExec(`sudo /usr/local/lib/cage/setup-software.sh ${component}`, {
        timeoutMs: 25 * 60_000,
        onOutput: (chunk) => {
          log.write(chunk);
          buffer = (buffer + chunk).slice(-4000);
          const parsed = parseInstallOutput(buffer);
          progress({
            message: parsed.message || `正在安装 ${label}`,
            progress: parsed.progress,
          });
        },
      });
      progress({ message: `${label} 安装完成`, progress: 100 });
    } finally {
      log.end();
    }
  }

  /** 按当前开关应用虚拟机内的设置，返回还需要安装的附加组件。 */
  async applyBridge(config: Config, stdioMcp = false): Promise<Extra[]> {
    const required = requiredExtras(config.hostBridge, stdioMcp);
    const markers = await sshExec(MARKERS_COMMAND, { timeoutMs: 20_000 });
    const missing = missingExtras(required, markers);
    const script = bridgeScript({ bridge: config.hostBridge, hostHome: os.homedir(), context: sessionContext(config) });
    await sshExec(`sudo bash -c ${quote(script)}`, { timeoutMs: 60_000 });
    return missing;
  }

  installExtra(name: Extra, progress: (update: InstallUpdate) => void): Promise<void> {
    return this.runSetup(name, progress);
  }

  async stop(): Promise<void> {
    const current = this.process;
    this.live = undefined;
    this.mountedWorkspaces = [];
    this.mountedDependencies = [];
    this.appliedCpus = 0;
    this.appliedMemoryMiB = 0;
    this.appliedDiskGiB = 0;
    this.appliedSwapGiB = 0;
    await controlMaster.close();
    if (!current) return;
    this.stopRequested.add(current);
    await current.stop(async () => {
      await sshExec("sudo sync && sudo systemctl poweroff", { timeoutMs: 10_000 });
    });
    this.process = undefined;
    await controlMaster.close();
  }
}
