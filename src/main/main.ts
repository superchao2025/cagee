// Electron 主进程：托管守护服务（若尚未运行），界面只通过控制接口访问它。
import { app, BrowserWindow, clipboard, dialog, ipcMain, protocol, shell } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { request, startDaemonServer } from "../core/api";
import { loadConfig } from "../core/config";
import { Daemon, type Status } from "../core/daemon";
import {
  duplicateWorkspacePath,
  listWorkspace,
  mimeOf,
  readWorkspaceFile,
  writeWorkspaceFile,
  relativeWorkspacePath,
  removeWorkspacePath,
  renameWorkspacePath,
  resolveWorkspacePath,
} from "../core/files";
import { gitBranches, gitInit, gitInitDefaults, gitPull, gitRepos, gitSwitch, type GitInitOptions } from "../core/git";
import { detectProject } from "../core/projectKind";
import { listRealDevices } from "../core/realDevices";
import { paths } from "../core/paths";
import { sshExec } from "../core/vm/ssh";
import { clipboardText, dropFile, pasteClipboardImage, uploadPasteImage } from "./clipboardPaste";
import { ensureCommand, openCommand, Terminals, type TerminalRequest } from "./terminals";
import { startVncProxy } from "./vnc";

const APP_NAME = "cagee";
app.setName(APP_NAME);

let mainWindow: BrowserWindow | undefined;
let hosted: Awaited<ReturnType<typeof startDaemonServer>> = null;
let vncUrl: Promise<string> | undefined;
let quitting = false;

function appIconPath(): string {
  return app.isPackaged ? path.join(process.resourcesPath, "assets", "icon.png") : path.join(__dirname, "..", "..", "assets", "icon.png");
}

const terminals = new Terminals(request, (event) => mainWindow?.webContents.send("terminal", event));
const restoring = new Set<string>();

/** 重启后把仍标记为进行中的会话重新打开；用户删除过的不会恢复。 */
async function restoreOpenSessions(): Promise<void> {
  let status: Status;
  try {
    status = await request<Status>("GET", "/status");
  } catch {
    return;
  }
  if (status.phase !== "ready" || status.gate.mode !== "open") return;
  for (const item of terminals.list()) {
    if (item.kind !== "session" || !item.running || !item.sessionId || !item.accountId) continue;
    const session = status.sessions.find((entry) => entry.id === item.sessionId);
    if (session && session.accountId !== item.accountId) terminals.rebind(item.id);
  }
  const live = new Set(terminals.list().filter((item) => item.kind === "session" && item.sessionId).map((item) => item.sessionId));
  for (const session of status.sessions) {
    if (session.open === false || session.stopped || live.has(session.id) || restoring.has(session.id) || terminals.closed(session.id)) continue;
    if (session.handoffFromId && live.has(session.handoffFromId)) continue;
    if (session.limitWait?.owner === "cli") continue;
    if (session.cli === "grok") {
      if (!status.accounts.some((account) => account.agent === "cursor")) continue;
    } else if (!status.accounts.some((account) => account.agent === session.agent && account.loggedIn)) continue;
    restoring.add(session.id);
    try {
      terminals.open({
        kind: "session",
        agent: session.agent,
        cli: session.cli,
        cwd: session.cwd,
        resume: session.id,
        waitLimit: !!session.limitWait,
        cols: 120,
        rows: 32,
      });
      live.add(session.id);
    } finally {
      restoring.delete(session.id);
    }
  }
}

function showWindow(view = ""): void {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    if (view) mainWindow.webContents.send("navigate", view);
    return;
  }
  const window = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: APP_NAME,
    titleBarStyle: "hiddenInset",
    backgroundColor: "#ffffff",
    icon: appIconPath(),
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // 界面里不允许跳转或弹窗，避免任何页面在宿主网络上打开。
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.on("closed", () => (mainWindow = undefined));
  mainWindow = window;
  void window.loadFile(path.join(__dirname, "..", "renderer", "index.html"), { query: { view } });
}

function registerIpc(): void {
  ipcMain.handle("api", (_event, method: "GET" | "POST" | "PUT", route: string, body?: unknown) => request<unknown>(method, route, body));
  ipcMain.handle("vnc-url", () => (vncUrl ??= startVncProxy()));
  ipcMain.handle("pick-directory", async () => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle("show-logs", () => shell.openPath(paths.logs));
  ipcMain.handle("files-list", async (_event, dir?: string) => listWorkspace(dir, await workspaceRoots()));
  ipcMain.handle("files-read", async (_event, file: string) => readWorkspaceFile(String(file ?? ""), await workspaceRoots()));
  ipcMain.handle("files-write", async (_event, file: string, text: string) =>
    writeWorkspaceFile(String(file ?? ""), String(text ?? ""), await workspaceRoots()),
  );
  ipcMain.handle("files-copy-text", (_event, text: string) => clipboard.writeText(String(text ?? "")));
  ipcMain.handle("clipboard-paste-image", () => pasteClipboardImage());
  ipcMain.handle("clipboard-text", () => clipboardText());
  ipcMain.handle("clipboard-upload-image", (_event, data: ArrayBuffer, ext?: string) =>
    uploadPasteImage(Buffer.from(data), String(ext ?? ".png")),
  );
  // 只认虚拟机实际挂载的目录；刚添加、尚未挂载的项目按目录外处理。
  ipcMain.handle("drop-file", async (_event, file: string) => {
    const status = await request<Status>("GET", "/status");
    return dropFile(String(file ?? ""), status.vm.workspaces);
  });
  ipcMain.handle("files-relative", async (_event, file: string) => relativeWorkspacePath(String(file ?? ""), await workspaceRoots()));
  ipcMain.handle("files-duplicate", async (_event, file: string) => duplicateWorkspacePath(String(file ?? ""), await workspaceRoots()));
  ipcMain.handle("files-rename", async (_event, file: string, name: string) =>
    renameWorkspacePath(String(file ?? ""), String(name ?? ""), await workspaceRoots()),
  );
  ipcMain.handle("files-remove", async (_event, file: string) => removeWorkspacePath(String(file ?? ""), await workspaceRoots()));
  ipcMain.handle("files-reveal", async (_event, file: string) => {
    shell.showItemInFolder(resolveWorkspacePath(String(file ?? ""), await workspaceRoots()));
  });
  ipcMain.handle("git-repos", async (_event, dir: string) => gitRepos(String(dir ?? ""), await workspaceRoots()));
  ipcMain.handle("git-branches", async (_event, repo: string) => gitBranches(String(repo ?? ""), await workspaceRoots()));
  ipcMain.handle("git-switch", async (_event, repo: string, branch: string) => gitSwitch(String(repo ?? ""), String(branch ?? ""), await workspaceRoots()));
  ipcMain.handle("git-init-defaults", () => gitInitDefaults());
  ipcMain.handle("git-init", async (_event, dir: string, options: GitInitOptions) =>
    gitInit(
      String(dir ?? ""),
      {
        branch: String(options?.branch ?? ""),
        remote: String(options?.remote ?? ""),
        userName: String(options?.userName ?? ""),
        userEmail: String(options?.userEmail ?? ""),
      },
      await workspaceRoots(),
    ),
  );
  ipcMain.handle("git-pull", async (_event, repo: string) => gitPull(String(repo ?? ""), await workspaceRoots()));
  ipcMain.handle("project-kind", async (_event, dir: string) =>
    detectProject(resolveWorkspacePath(String(dir ?? ""), await workspaceRoots())),
  );
  ipcMain.handle("real-devices", (_event, platform: string) => listRealDevices(platform === "ios" ? "ios" : "android"));
  ipcMain.handle("pick-kubeconfig", async () => {
    const result = await dialog.showOpenDialog({ defaultPath: path.join(os.homedir(), ".kube"), properties: ["openFile", "showHiddenFiles"] });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle("terminal-list", () => terminals.list());
  ipcMain.handle("terminal-output", (_event, id: string) => terminals.output(id));
  ipcMain.handle("terminal-open", (_event, options: TerminalRequest) => terminals.open(options));
  ipcMain.handle("terminal-reconnect", (_event, id: string) => terminals.reconnect(String(id ?? "")));
  ipcMain.handle("terminal-rebind-agent", (_event, agent: string, accountId: string) => {
    if (agent === "claude" || agent === "cursor" || agent === "codex") terminals.rebindAgent(agent, String(accountId ?? ""));
  });
  ipcMain.on("terminal-input", (_event, id: string, data: string) => terminals.input(id, data));
  ipcMain.on("terminal-resize", (_event, id: string, cols: number, rows: number) => terminals.resize(id, cols, rows));
  ipcMain.on("terminal-decide", (_event, id: string, decision: unknown) => terminals.decide(id, decision as Parameters<Terminals["decide"]>[1]));
  ipcMain.on("terminal-reopen-limit", (_event, id: string) => terminals.reopenLimit(id));
  ipcMain.on("terminal-release", (_event, id: string) => terminals.release(id));
  ipcMain.on("terminal-stop", (_event, id: string) => terminals.stop(id));
  ipcMain.on("terminal-close", (_event, id: string) => terminals.close(id));
  ipcMain.on("session-close", (_event, id: string) => terminals.archive(String(id ?? "")));
  // 浏览器页打开时，虚拟机里还没有浏览器窗口就启动一个。
  ipcMain.handle("ensure-browser", async (_event, accountId: string) => {
    await sshExec(ensureCommand(accountId), { timeoutMs: 20_000 });
  });
  ipcMain.handle("open-link", async (_event, url: string, accountId: string) => {
    await sshExec(openCommand(url, accountId), { timeoutMs: 20_000 });
  });
  ipcMain.handle("open-host-link", async (_event, url: string) => {
    const parsed = new URL(String(url ?? ""));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("只能打开 http/https 链接");
    await shell.openExternal(parsed.href);
  });
}

async function workspaceRoots(): Promise<string[]> {
  try {
    const status = await request<Status>("GET", "/status");
    return status.config.workspaces;
  } catch {
    return loadConfig().workspaces;
  }
}

function registerPreviewProtocol(): void {
  protocol.handle("cage-preview", async (request) => {
    try {
      const file = decodeURIComponent(new URL(request.url).pathname);
      const real = resolveWorkspacePath(file, await workspaceRoots());
      if (!fs.statSync(real).isFile()) return new Response("不是文件", { status: 404 });
      return new Response(fs.readFileSync(real), { headers: { "content-type": mimeOf(real) } });
    } catch {
      return new Response("无法读取", { status: 404 });
    }
  });
}

protocol.registerSchemesAsPrivileged([
  { scheme: "cage-preview", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

const viewFromArgs = (argv: string[]) => (argv.includes("--browser") ? "browser" : "");

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => showWindow(viewFromArgs(argv)));
  app.on("activate", () => showWindow());
  // 关掉窗口后继续运行，虚拟机、网关和会话仍然工作。
  app.on("window-all-closed", () => {
    if (!hosted) app.quit();
  });
  app.on("before-quit", (event) => {
    if (!hosted || quitting) return;
    event.preventDefault();
    quitting = true;
    void hosted.shutdown();
  });

  void app.whenReady().then(async () => {
    if (process.platform === "darwin") app.dock?.setIcon(appIconPath());
    registerPreviewProtocol();
    registerIpc();
    try {
      hosted = await startDaemonServer(
        () => new Daemon(),
        () => {
          quitting = true;
          app.quit();
        },
      );
    } catch (err) {
      dialog.showErrorBox("cagee 启动失败", (err as Error).message);
      app.quit();
      return;
    }
    showWindow(viewFromArgs(process.argv));
    if (hosted) {
      hosted.daemon.setDesktopBusy(() => terminals.list().some((item) => item.running && (item.busy || item.kind === "login")));
      hosted.daemon.setConfirm(async (title, detail) => {
        showWindow();
        const options = { type: "warning" as const, message: title, detail, buttons: ["拒绝", "允许"], defaultId: 0, cancelId: 0, noLink: true };
        const result = mainWindow ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options);
        return result.response === 1;
      });
      // 守护进程重启虚拟机前放开终端；会话仍标记为进行中，随后由恢复逻辑续接。
      hosted.daemon.on("release-terminals", () => {
        for (const item of terminals.list()) if (item.running && item.kind === "session") terminals.release(item.id);
      });
    }
    void restoreOpenSessions();
    setInterval(() => void restoreOpenSessions(), 2_000);
  });
}
