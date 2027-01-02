// 开发时直接跑 Electron.app，Dock 和菜单栏会显示默认名 Electron。
// 把本机这份 Electron 的显示名改成 Cagemate，打包产物不受影响。
const fs = require("node:fs");
const path = require("node:path");

const APP_NAME = "Cagemate";
const plistPath = path.join(__dirname, "..", "node_modules", "electron", "dist", "Electron.app", "Contents", "Info.plist");
const appPath = path.join(__dirname, "..", "node_modules", "electron", "dist", "Electron.app");

function setPlistString(xml, key, value) {
  const pattern = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
  if (!pattern.test(xml)) throw new Error(`Info.plist 缺少 ${key}`);
  return xml.replace(pattern, `$1${value}$2`);
}

if (process.platform === "darwin" && fs.existsSync(plistPath)) {
  let xml = fs.readFileSync(plistPath, "utf8");
  xml = setPlistString(xml, "CFBundleName", APP_NAME);
  xml = setPlistString(xml, "CFBundleDisplayName", APP_NAME);
  fs.writeFileSync(plistPath, xml);
  const now = new Date();
  fs.utimesSync(appPath, now, now);
}
