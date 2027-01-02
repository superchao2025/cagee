// 外观主题：交给 Electron 的 nativeTheme，界面的 prefers-color-scheme、原生菜单和对话框随之一致。
import { app, BrowserWindow, ipcMain, nativeTheme } from "electron";
import fs from "node:fs";
import path from "node:path";

export type ThemeSource = "system" | "light" | "dark";

const settingsFile = (): string => path.join(app.getPath("userData"), "appearance.json");

const parseTheme = (value: unknown): ThemeSource => (value === "light" || value === "dark" ? value : "system");

/** 窗口底色与界面一致，启动和缩放时不闪白。 */
export const windowBackground = (): string => (nativeTheme.shouldUseDarkColors ? "#1c1c1e" : "#ffffff");

/** 在创建窗口之前调用。 */
export function initTheme(): void {
  try {
    nativeTheme.themeSource = parseTheme((JSON.parse(fs.readFileSync(settingsFile(), "utf8")) as { theme?: unknown }).theme);
  } catch {
    // 还没保存过时跟随系统。
  }
  nativeTheme.on("updated", () => {
    for (const window of BrowserWindow.getAllWindows()) window.setBackgroundColor(windowBackground());
  });
  ipcMain.handle("theme-get", () => nativeTheme.themeSource);
  ipcMain.handle("theme-set", (_event, value: unknown) => {
    const theme = parseTheme(value);
    nativeTheme.themeSource = theme;
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify({ theme }));
  });
}
