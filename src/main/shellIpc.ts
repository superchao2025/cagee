// 底部命令行的 IPC：主进程只需调用一次 registerShellIpc。
import { ipcMain, type BrowserWindow } from "electron";
import { request } from "../core/api";
import type { Status } from "../core/daemon";
import { Shells, type ShellRequest } from "./shells";

export function registerShellIpc(window: () => BrowserWindow | undefined): Shells {
  const shells = new Shells(
    (event) => window()?.webContents.send("shell", event),
    async () => {
      const status = await request<Status>("GET", "/status");
      return { workspaces: status.config.workspaces, mounted: status.vm.workspaces, vmRunning: status.vm.running };
    },
  );
  ipcMain.handle("shell-list", () => shells.list());
  ipcMain.handle("shell-output", (_event, id: string) => shells.output(String(id ?? "")));
  ipcMain.handle("shell-open", (_event, options: ShellRequest) =>
    shells.open({
      where: options?.where,
      cwd: String(options?.cwd ?? ""),
      cols: Number(options?.cols) || 80,
      rows: Number(options?.rows) || 24,
    }),
  );
  ipcMain.on("shell-input", (_event, id: string, data: string) => shells.input(id, data));
  ipcMain.on("shell-resize", (_event, id: string, cols: number, rows: number) => shells.resize(id, cols, rows));
  ipcMain.on("shell-close", (_event, id: string) => shells.close(id));
  return shells;
}
