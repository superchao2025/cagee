import type { Guest } from "../checks/runner";
import { BROWSER_LANGUAGE, type Config } from "../config";
import { quote, sshExec } from "./ssh";
import { controlMaster } from "./sshMaster";

const LIB = "/usr/local/lib/cage";

export function regionScript(config: Config): string {
  const primary = config.locale.split("_")[0];
  const language = `${config.locale.replace(".UTF-8", "")}:${primary}`;
  const env = [
    `TZ=${config.timezone}`,
    `LANG=${config.locale}`,
    `LC_ALL=${config.locale}`,
    `LANGUAGE=${language}`,
    `CAGE_LANGUAGE=${BROWSER_LANGUAGE}`,
    "BROWSER=/usr/local/bin/cage-open",
    "PATH=/home/cage/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  ].join("\n");
  return [
    "set -e",
    `ln -sfn /usr/share/zoneinfo/${config.timezone} /etc/localtime`,
    `echo ${quote(config.timezone)} > /etc/timezone`,
    "if command -v locale-gen >/dev/null 2>&1; then",
    `  grep -qx ${quote(`${config.locale} UTF-8`)} /etc/locale.gen || echo ${quote(`${config.locale} UTF-8`)} >> /etc/locale.gen`,
    "  grep -qx 'en_US.UTF-8 UTF-8' /etc/locale.gen || echo 'en_US.UTF-8 UTF-8' >> /etc/locale.gen",
    "  locale-gen >/dev/null",
    "fi",
    `printf '%s\\n' ${quote(env)} > /etc/environment`,
    "cp /etc/environment /etc/default/locale",
    "systemctl try-restart cage-vnc.service >/dev/null 2>&1 || true",
  ].join("\n");
}

export class SshGuest implements Guest {
  private applied = "";

  async probe(phase: "boundary" | "network" | "environment", params: Record<string, unknown>): Promise<Record<string, any>> {
    const payload = Buffer.from(JSON.stringify(params)).toString("base64");
    const out = await sshExec(`${LIB}/node ${LIB}/probe.js ${phase} ${quote(payload)}`, { timeoutMs: 60_000 });
    return JSON.parse(out.trim().split("\n").pop() ?? "") as Record<string, any>;
  }

  async browserDump(network: boolean): Promise<string> {
    const url = `http://198.18.0.254/${network ? "browser-check" : "browser-settings"}`;
    const script = [
      "profile=$(mktemp -d)",
      `LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 LANGUAGE=en_US:en timeout 45 chromium --headless=new --disable-gpu --no-first-run --password-store=basic --user-data-dir="$profile" --lang=${BROWSER_LANGUAGE} --accept-lang=${BROWSER_LANGUAGE},en --dump-dom ${url} 2>/dev/null`,
      "code=$?",
      'rm -rf "$profile"',
      "exit $code",
    ].join("\n");
    return sshExec(`bash -c ${quote(script)}`, { timeoutMs: 60_000 });
  }

  /** 只在内容变化时应用，避免周期检查时反复重启显示服务。 */
  async applyRegion(config: Config): Promise<void> {
    const script = regionScript(config);
    if (script === this.applied) return;
    await sshExec(`sudo bash -c ${quote(script)}`, { timeoutMs: 180_000 });
    this.applied = script;
    // 共用连接的会话环境在连接建立时确定，地区变化后重建。
    await controlMaster.close();
  }

  reset(): void {
    this.applied = "";
  }
}
