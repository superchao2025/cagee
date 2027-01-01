import { describe, expect, it } from "vitest";
import { parseDevices } from "../src/core/hostBridge/adb";
import { androidDevices, parseIosDevices } from "../src/core/realDevices";

describe("部署对话框里的真机列表", () => {
  it("Android 去掉模拟器，未授权的给出原因", () => {
    const list = parseDevices("abc123 device model:Pixel_8 transport_id:1\nemulator-5554 device model:sdk transport_id:2\nxyz unauthorized transport_id:3\n");
    expect(androidDevices(list)).toEqual([
      { id: "abc123", name: "Pixel 8" },
      { id: "xyz", name: "Android 设备", problem: "请在手机上允许 USB 调试" },
    ]);
  });

  it("iOS 只列现在连着的实体 iPhone / iPad", () => {
    const device = (udid: string, tunnelState: string, platform = "iOS", developerModeStatus = "enabled", reality = "physical") => ({
      connectionProperties: { pairingState: "paired", tunnelState },
      deviceProperties: { name: udid, developerModeStatus },
      hardwareProperties: { platform, reality, udid },
    });
    const text = JSON.stringify({
      result: { devices: [device("a1", "connected"), device("a2", "unavailable"), device("a3", "disconnected", "watchOS"), device("a4", "disconnected", "iOS", "disabled"), device("a5", "connected", "iOS", "enabled", "simulated")] },
    });
    expect(parseIosDevices(text)).toEqual([
      { id: "a1", name: "a1" },
      { id: "a4", name: "a4", problem: "未开启开发者模式" },
    ]);
  });
});
