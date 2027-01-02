// 虚拟机里的浏览器守护脚本原本只在开机时安装。这里在打开浏览器页时补装新版，不必重启虚拟机。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resourceDir } from "../core/paths";
import { sshExec } from "../core/vm/ssh";

const TARGET = "/usr/local/bin/cage-keep-tab";

/** 内容一致时什么都不做；否则换掉脚本并结束旧进程，随后由 ensureCommand 重新拉起。 */
export function keeperSyncCommand(script: Buffer): string {
  const sum = createHash("sha256").update(script).digest("hex");
  return [
    `if [ "$(sha256sum ${TARGET} 2>/dev/null | cut -d' ' -f1)" != "${sum}" ]; then`,
    `tmp=$(mktemp) && cat >"$tmp" && sudo install -m 755 "$tmp" ${TARGET}.new && sudo mv -f ${TARGET}.new ${TARGET};`,
    `status=$?; rm -f "$tmp"; [ "$status" = 0 ] || exit "$status";`,
    // 方括号写法避免匹配到执行它的 shell。
    `pkill -f '^[^ ]*python3 /usr/local/bin/[c]age-keep-tab' && sleep 0.2;`,
    `fi; true`,
  ].join(" ");
}

export async function syncBrowserKeeper(): Promise<void> {
  const script = fs.readFileSync(path.join(resourceDir("guest"), "cage-keep-tab"));
  await sshExec(keeperSyncCommand(script), { input: script, timeoutMs: 10_000 });
}
