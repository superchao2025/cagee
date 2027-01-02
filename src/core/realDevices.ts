// 读取连接在本机的真机，供部署对话框选择。只列设备，不运行项目里的任何东西。
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ensureAdbServer, listDevices, type AdbDevice } from "./hostBridge/adb";
import { completeBuildEnv } from "./hostBridge/build";
import { DEVICE_ID } from "./quickActions";

const run = promisify(execFile);

export type DevicePlatform = "android" | "ios";

export interface RealDevice {
  /** adb 序列号或 iOS 的 UDID。 */
  id: string;
  name: string;
  /** 连着但还不能安装时的原因。 */
  problem?: string;
}

export function androidDevices(list: AdbDevice[]): RealDevice[] {
  return list
    .filter((item) => !item.emulator && DEVICE_ID.test(item.serial))
    .map((item) => ({
      id: item.serial,
      name: item.model.replace(/_/g, " ") || "Android 设备",
      ...(item.state === "device" ? {} : { problem: item.state === "unauthorized" ? "请在手机上允许 USB 调试" : item.state }),
    }));
}

interface DevicectlDevice {
  connectionProperties?: { pairingState?: string; tunnelState?: string };
  deviceProperties?: { name?: string; developerModeStatus?: string };
  hardwareProperties?: { platform?: string; reality?: string; udid?: string; marketingName?: string };
}

/** devicectl 也会列出模拟器（reality 为 simulated）和配对过但现在没连着的设备（tunnelState 为 unavailable），这里去掉。 */
export function parseIosDevices(text: string): RealDevice[] {
  const devices = (JSON.parse(text) as { result?: { devices?: DevicectlDevice[] } }).result?.devices ?? [];
  return devices.flatMap((item) => {
    const hardware = item.hardwareProperties;
    const id = hardware?.udid ?? "";
    if (hardware?.platform !== "iOS" || hardware.reality !== "physical" || !DEVICE_ID.test(id)) return [];
    if (item.connectionProperties?.tunnelState === "unavailable") return [];
    const problem =
      item.connectionProperties?.pairingState === "unpaired"
        ? "请在设备上点“信任”"
        : item.deviceProperties?.developerModeStatus === "disabled"
          ? "未开启开发者模式"
          : "";
    return [{ id, name: item.deviceProperties?.name || hardware.marketingName || "iOS 设备", ...(problem ? { problem } : {}) }];
  });
}

export async function listRealDevices(platform: DevicePlatform): Promise<RealDevice[]> {
  if (platform === "android") {
    await ensureAdbServer();
    return androidDevices(await listDevices());
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cagemate-devices-"));
  const file = path.join(dir, "devices.json");
  try {
    await run("/usr/bin/xcrun", ["devicectl", "list", "devices", "--json-output", file], { env: completeBuildEnv(process.env), timeout: 30_000 });
    return parseIosDevices(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error("读取 iOS 设备失败，请确认已安装 Xcode 15 或更新版本");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
