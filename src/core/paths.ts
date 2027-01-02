import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Cagemate 的宿主数据目录。与原版 Cage 的 ~/.claude-cage 分开。 */
export function homeDir(): string {
  return process.env.CAGEMATE_HOME || path.join(os.homedir(), ".cagemate");
}

export const paths = {
  get home() {
    return homeDir();
  },
  get database() {
    return path.join(homeDir(), "cagemate.db");
  },
  // 下面几个 JSON 文件是旧版本的数据，只在首次启动时导入数据库。
  get config() {
    return path.join(homeDir(), "config.json");
  },
  get accounts() {
    return path.join(homeDir(), "accounts.json");
  },
  get sessions() {
    return path.join(homeDir(), "sessions.json");
  },
  get intent() {
    return path.join(homeDir(), "network-intent.json");
  },
  get bin() {
    return path.join(homeDir(), "bin");
  },
  get images() {
    return path.join(homeDir(), "images");
  },
  get vm() {
    return path.join(homeDir(), "vm");
  },
  get run() {
    return path.join(homeDir(), "run");
  },
  get logs() {
    return path.join(homeDir(), "logs");
  },
  get private() {
    return path.join(homeDir(), "private");
  },
  get probe() {
    return path.join(homeDir(), "probe");
  },
  /** 按原路径挂进虚拟机的临时目录，两端用同一路径交换文件。 */
  get tmp() {
    return path.join(homeDir(), "tmp");
  },
  get toolchains() {
    return path.join(homeDir(), "toolchains.json");
  },
  get controlSocket() {
    return path.join(homeDir(), "run", "control.sock");
  },
  get gateSocket() {
    return path.join(homeDir(), "run", "gate.sock");
  },
  get sshSocket() {
    return path.join(homeDir(), "run", "ssh.sock");
  },
  get adbSocket() {
    return path.join(homeDir(), "run", "adb.sock");
  },
  get iosSocket() {
    return path.join(homeDir(), "run", "ios.sock");
  },
  get dockerSocket() {
    return path.join(homeDir(), "run", "docker.sock");
  },
  get buildSocket() {
    return path.join(homeDir(), "run", "build.sock");
  },
  /** 修补版 vfkit 增减共享目录的控制口，只在本机。 */
  get shareSocket() {
    return path.join(homeDir(), "run", "share.sock");
  },
  get mcpSocket() {
    return path.join(homeDir(), "run", "mcp.sock");
  },
  /** 待安装的 iOS 应用副本；虚拟机看不到这个目录。 */
  get iosApps() {
    return path.join(homeDir(), "private", "ios-apps");
  },
  get iosApproved() {
    return path.join(homeDir(), "ios-approved.json");
  },
  get sshMux() {
    return path.join(homeDir(), "run", "ssh-fwd.sock");
  },
  /** 控制命令共用的 SSH 主连接。 */
  get sshControl() {
    return path.join(homeDir(), "run", "ssh-ctl.sock");
  },
  get sshKey() {
    return path.join(homeDir(), "vm", "id_ed25519");
  },
  get sshConfig() {
    return path.join(homeDir(), "vm", "ssh_config");
  },
};

export function ensureDirs(): void {
  for (const dir of [paths.home, paths.bin, paths.images, paths.vm, paths.run, paths.logs, paths.private, paths.probe, paths.tmp]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.chmodSync(paths.home, 0o700);
}

const TMP_KEEP_MS = 7 * 24 * 60 * 60_000;

/** 清掉临时目录里超过 7 天的内容。虚拟机能在里面建软链，只删链接本身，不跟随。 */
export function cleanTmp(dir = paths.tmp, now = Date.now()): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (now - fs.lstatSync(file).mtimeMs > TMP_KEEP_MS) fs.rmSync(file, { recursive: true, force: true });
    } catch {
      // 正被占用或已经删除。
    }
  }
}

/** 随程序分发的 guest/ 与 assets/ 目录；打包后位于 resources。 */
export function resourceDir(name: "guest" | "assets"): string {
  const source = path.resolve(__dirname, "..", "..", name);
  // 打包后本文件在 Resources/app.asar/dist/core，资源目录与 app.asar 同级。
  // 按相对位置查找，命令行以 ELECTRON_RUN_AS_NODE 运行时也成立。
  return fs.existsSync(source) ? source : path.resolve(__dirname, "..", "..", "..", name);
}

export function writeFileAtomic(file: string, data: string | Buffer, mode = 0o600): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw err;
  }
  return JSON.parse(text) as T;
}
