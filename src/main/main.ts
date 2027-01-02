// Electron 主进程：托管守护服务（若尚未运行），界面只通过控制接口访问它。
import { app, BrowserWindow, clipboard, dialog, ipcMain, protocol, shell } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { request, startDaemonServer } from "../core/api";
import { convertible, type ConvertResult } from "../core/chatImport";
import { loadConfig } from "../core/config";
import { migrateLegacyHome, migrateLegacyUserData } from "../core/legacyHome";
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
import { createProject, parseNewProject, planProject, suggestProjectParent } from "../core/newProject";
import { detectApps } from "../core/projectKind";
import { listRealDevices } from "../core/realDevices";
import { paths } from "../core/paths";
import { sshExec } from "../core/vm/ssh";
import { syncBrowserKeeper } from "./browserKeeper";
import { vmFiles } from "../core/vm/files";
import { isVmPath } from "../core/vmPath";
import { locateFile, locateFiles, type LocateEnv } from "../core/chatLocate";
import type { LocatedFile } from "../core/chatLinks";
import { imagePreview } from "./chatFiles";
import { guestSource, hostSource, PreviewStore } from "./chatPreview";
import { ChatOptions } from "./chatOptions";
import { ChatPending } from "./chatPending";
import { Chats, parseChatSend } from "./chats";
import { registerShellIpc } from "./shellIpc";
import { initTheme, windowBackground } from "./theme";
import { clipboardFiles, clipboardText, dropFile, pasteClipboardImage, uploadPasteImage } from "./clipboardPaste";
import { ensureCommand, openCommand, Terminals, type TerminalRequest } from "./terminals";
import { startVncProxy } from "./vnc";

const APP_NAME = "Cagemate";
app.setName(APP_NAME);
// 要赶在界面第一次读 localStorage 之前。
migrateLegacyUserData(app.getPath("userData"));

let mainWindow: BrowserWindow | undefined;
let hosted: Awaited<ReturnType<typeof startDaemonServer>> = null;
let vncUrl: Promise<string> | undefined;
let quitting = false;

function appIconPath(): string {
  return app.isPackaged ? path.join(process.resourcesPath, "assets", "icon.png") : path.join(__dirname, "..", "..", "assets", "icon.png");
}

const terminals = new Terminals(request, (event) => mainWindow?.webContents.send("terminal", event));
const chats = new Chats({
  api: request,
  emit: (event) => mainWindow?.webContents.send("chat", event),
  gitRepos: async (cwd) => gitRepos(cwd, await workspaceRoots()),
  options: new ChatOptions(path.join(paths.home, "chat-options.json")),
  pending: new ChatPending(path.join(paths.home, "chat-pending")),
});
const shells = registerShellIpc(() => mainWindow);
const restoring = new Set<string>();
const clones = new Map<string, AbortController>();
let converting: Promise<ConvertResult> | undefined;

/** 先停掉终端，再把会话转成对话。不传 id 时转换全部进行中的会话。 */
async function convertSessions(id?: string): Promise<ConvertResult> {
  while (converting) await converting.catch(() => undefined);
  converting = (async () => {
    const status = await request<Status>("GET", "/status");
    if (!status.vm.running) throw new Error("虚拟机未运行，无法读取会话记录");
    const ids = id ? [id] : status.sessions.filter((item) => item.open !== false && convertible(item)).map((item) => item.id);
    if (!ids.length) return { converted: [], failed: [] };
    await terminals.halt(ids);
    return request<ConvertResult>("POST", "/sessions/to-chat", id ? { id } : {});
  })();
  try {
    return await converting;
  } finally {
    converting = undefined;
  }
}

/** 重启后把仍标记为进行中的会话重新打开；用户删除过的不会恢复。 */
async function restoreOpenSessions(): Promise<void> {
  let status: Status;
  try {
    status = await request<Status>("GET", "/status");
  } catch {
    return;
  }
  if (converting || status.phase !== "ready" || status.gate.mode !== "open") return;
  if (!quitting && chats.hasInterrupted()) {
    const open = new Set(status.chatSessions.filter((item) => item.open !== false).map((item) => item.chainId || item.id));
    void chats.recover((chainId) => open.has(chainId)).catch(() => undefined);
  }
  for (const item of terminals.list()) {
    if (item.kind !== "session" || !item.running || !item.sessionId || !item.accountId) continue;
    const session = status.sessions.find((entry) => entry.id === item.sessionId);
    if (session && session.accountId !== item.accountId) terminals.rebind(item.id);
  }
  const live = new Set(terminals.list().filter((item) => item.kind === "session" && item.sessionId).map((item) => item.sessionId));
  for (const session of status.sessions) {
    // 对话页的会话只在发消息或继续被中断的回复时启动。
    if (session.ui === "chat") continue;
    if (session.open === false || session.stopped || live.has(session.id) || restoring.has(session.id) || terminals.closed(session.id)) continue;
    if (session.handoffFromId && live.has(session.handoffFromId)) continue;
    if (session.limitWait?.owner === "cli") continue;
    if (!status.accounts.some((account) => account.agent === session.agent && account.loggedIn)) continue;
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
    backgroundColor: windowBackground(),
    icon: appIconPath(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // 让预览脚本在网页预览的隔离环境里接管链接点击；nodeIntegration 仍是关的。
      nodeIntegrationInSubFrames: true,
    },
  });
  // 界面里不允许跳转或弹窗，避免任何页面在宿主网络上打开。
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.ipc.on("preview-link", (event, url: unknown, host: unknown) => {
    if (!event.senderFrame?.url.startsWith("cagemate-preview://") || typeof url !== "string") return;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") window.webContents.send("preview-link", parsed.href, host === true);
    } catch {
      // 不是网址就忽略。
    }
  });
  // Cmd+W 默认会关掉整个窗口，改为交给界面关当前标签。
  window.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || input.code !== "KeyW" || !input.meta || input.shift || input.alt || input.control) return;
    event.preventDefault();
    window.webContents.send("close-tab");
  });
  window.on("closed", () => (mainWindow = undefined));
  mainWindow = window;
  void window.loadFile(path.join(__dirname, "..", "renderer", "index.html"), { query: { view } });
}

const guestFiles = vmFiles(sshExec);
const previews = new PreviewStore();

/** 虚拟机没启动时不发起连接，避免被当成通道故障。 */
async function runningGuest(): Promise<typeof guestFiles> {
  const status = await request<Status>("GET", "/status");
  if (!status.vm.running) throw new Error("虚拟机未启动");
  return guestFiles;
}

function registerIpc(): void {
  ipcMain.handle("api", (_event, method: "GET" | "POST" | "PUT", route: string, body?: unknown) => request<unknown>(method, route, body));
  ipcMain.handle("vnc-url", () => (vncUrl ??= startVncProxy()));
  ipcMain.handle("pick-directory", async (_event, start?: string, message?: string) => {
    const from = String(start ?? "").trim().replace(/^~(?=\/|$)/, os.homedir());
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory", "createDirectory"],
      ...(path.isAbsolute(from) && fs.existsSync(from) ? { defaultPath: from } : {}),
      ...(message ? { message: String(message), buttonLabel: "选择" } : {}),
    });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle("project-parent", async (_event, groupId?: string, recent?: string) =>
    suggestProjectParent((await request<Status>("GET", "/status")).config, String(groupId ?? ""), String(recent ?? "")),
  );
  ipcMain.handle("project-plan", async (_event, input: unknown) => planProject(parseNewProject(input), await request<Status>("GET", "/status")));
  ipcMain.handle("project-create", async (event, input: unknown, job?: string) => {
    const id = String(job ?? "");
    const control = new AbortController();
    if (id) clones.set(id, control);
    let sentAt = 0;
    try {
      return await createProject(parseNewProject(input), { read: () => request<Status>("GET", "/status"), write: (patch) => request("PUT", "/config", patch) }, undefined, {
        signal: control.signal,
        onProgress: (text) => {
          if (!id || Date.now() - sentAt < 150 || event.sender.isDestroyed()) return;
          sentAt = Date.now();
          event.sender.send("project-progress", id, text);
        },
      });
    } finally {
      clones.delete(id);
    }
  });
  ipcMain.handle("project-cancel", (_event, job: string) => clones.get(String(job ?? ""))?.abort());
  ipcMain.handle("show-logs", () => shell.openPath(paths.logs));
  ipcMain.handle("files-list", async (_event, dir?: string) =>
    dir && isVmPath(dir) ? (await runningGuest()).list(dir) : listWorkspace(dir, await workspaceRoots()),
  );
  ipcMain.handle("files-read", async (_event, value: string) => {
    const file = String(value ?? "");
    return isVmPath(file) ? (await runningGuest()).read(file) : readWorkspaceFile(file, await workspaceRoots());
  });
  ipcMain.handle("files-write", async (_event, value: string, text: string) => {
    const file = String(value ?? "");
    const content = String(text ?? "");
    return isVmPath(file) ? (await runningGuest()).write(file, content) : writeWorkspaceFile(file, content, await workspaceRoots());
  });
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
  ipcMain.handle("files-duplicate", async (_event, value: string) => {
    const file = String(value ?? "");
    return isVmPath(file) ? (await runningGuest()).duplicate(file) : duplicateWorkspacePath(file, await workspaceRoots());
  });
  ipcMain.handle("files-rename", async (_event, value: string, name: string) => {
    const file = String(value ?? "");
    const next = String(name ?? "");
    return isVmPath(file) ? (await runningGuest()).rename(file, next) : renameWorkspacePath(file, next, await workspaceRoots());
  });
  ipcMain.handle("files-remove", async (_event, value: string) => {
    const file = String(value ?? "");
    return isVmPath(file) ? (await runningGuest()).remove(file) : removeWorkspacePath(file, await workspaceRoots());
  });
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
  ipcMain.handle("deploy-apps", async (_event, dir: string) =>
    detectApps(resolveWorkspacePath(String(dir ?? ""), await workspaceRoots())),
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
    if (agent !== "claude" && agent !== "cursor" && agent !== "codex") return;
    terminals.rebindAgent(agent, String(accountId ?? ""));
    chats.releaseAgent(agent);
  });
  ipcMain.handle("sessions-to-chat", (_event, id?: string) => convertSessions(id ? String(id) : undefined));
  ipcMain.handle("chat-open", (_event, chainId: string) => chats.open(String(chainId ?? "")));
  ipcMain.handle("chat-activity", () => chats.activity());
  ipcMain.handle("chat-send", (_event, message: unknown) => chats.send(parseChatSend(message)));
  ipcMain.handle("chat-cancel", (_event, chainId: string) => chats.cancel(String(chainId ?? "")));
  ipcMain.handle("chat-permission", (_event, chainId: string, requestId: string, optionId: string) =>
    chats.permission(String(chainId ?? ""), String(requestId ?? ""), String(optionId ?? "")),
  );
  ipcMain.handle("chat-answer", (_event, chainId: string, requestId: string, answers: unknown) =>
    chats.answer(String(chainId ?? ""), String(requestId ?? ""), answers ?? null),
  );
  ipcMain.handle("chat-set-mode", (_event, chainId: string, modeId: string) => chats.setMode(String(chainId ?? ""), String(modeId ?? "")));
  ipcMain.handle("chat-set-option", (_event, chainId: string, optionId: string, value: string) =>
    chats.setOption(String(chainId ?? ""), String(optionId ?? ""), String(value ?? "")),
  );
  ipcMain.handle("chat-setup", (_event, target: unknown) => chats.setup(parseChatSend(target)));
  ipcMain.handle("chat-preset", (_event, target: unknown, id: string, value: string) => chats.preset(parseChatSend(target), String(id ?? ""), String(value ?? "")));
  ipcMain.handle("chat-release", (_event, chainId: string) => {
    chats.dropQueue(String(chainId ?? ""));
    return chats.release(String(chainId ?? ""));
  });
  ipcMain.handle("chat-unqueue", (_event, chainId: string, id: string) => chats.unqueue(String(chainId ?? ""), String(id ?? "")));
  ipcMain.handle("chat-resume-queue", (_event, chainId: string, id: string, target: unknown) =>
    chats.resumeQueue(String(chainId ?? ""), String(id ?? ""), parseChatSend(target)),
  );
  const attachChatFile = async (file: string) => {
    const status = await request<Status>("GET", "/status");
    return chats.attachments.attachPath(file, status.vm.workspaces);
  };
  ipcMain.handle("chat-attach", (_event, file: string) => attachChatFile(String(file ?? "")));
  ipcMain.handle("chat-attach-data", (_event, name: string, data: ArrayBuffer) => chats.attachments.attachData(String(name ?? ""), Buffer.from(data)));
  ipcMain.handle("chat-attach-clipboard", async () => Promise.all((await clipboardFiles()).map(attachChatFile)));
  // 只在访达中定位，不直接打开：虚拟机能改写共享目录里的文件。
  ipcMain.handle("chat-reveal-file", async (_event, chainId: string, fileId: string) =>
    shell.showItemInFolder(await chats.filePath(String(chainId ?? ""), String(fileId ?? ""))),
  );
  const locateEnv = async (): Promise<LocateEnv> => {
    const status = await request<Status>("GET", "/status").catch(() => undefined);
    return {
      workspaces: status?.config.workspaces ?? loadConfig().workspaces,
      guest: status?.vm.running ? (files) => guestFiles.stat(files) : undefined,
      moved: [path.join(os.homedir(), ".cagee"), paths.home],
    };
  };
  ipcMain.handle("chat-locate", async (_event, cwd: string, files: unknown) =>
    locateFiles(String(cwd ?? ""), Array.isArray(files) ? files.slice(0, 500).map(String) : [], await locateEnv(), true),
  );
  ipcMain.handle("chat-locate-one", async (_event, cwd: string, file: string) => locateFile(String(cwd ?? ""), String(file ?? ""), await locateEnv()));
  ipcMain.handle("chat-attachment", async (_event, chainId: string, fileId: string): Promise<LocatedFile> => {
    const file = await chats.chatFile(String(chainId ?? ""), String(fileId ?? ""));
    const inside = (await locateFiles("", [file.path], { workspaces: await workspaceRoots() }))[file.path];
    return inside ?? { path: "", shown: file.path, kind: file.folder ? "dir" : "file" };
  });
  ipcMain.handle("chat-preview", async (_event, target: { path?: string; chainId?: string; fileId?: string }) => {
    if (target?.fileId) {
      const file = await chats.chatFile(String(target.chainId ?? ""), String(target.fileId));
      return previews.build(await hostSource(file.path, file.name));
    }
    const file = String(target?.path ?? "");
    if (isVmPath(file)) {
      const guest = await runningGuest();
      return previews.build(await guestSource(file, path.posix.basename(file), (limit) => guest.bytes(file, limit)));
    }
    return previews.build(await hostSource(resolveWorkspacePath(file, await workspaceRoots())));
  });
  ipcMain.handle("chat-file-preview", async (_event, chainId: string, fileId: string) =>
    (await imagePreview(await chats.filePath(String(chainId ?? ""), String(fileId ?? "")))) ?? null,
  );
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
    await syncBrowserKeeper().catch(() => undefined);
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
  protocol.handle("cagemate-preview", async (request) => {
    try {
      const url = new URL(request.url);
      if (url.host === "chat") {
        const found = await previews.serve(url.pathname);
        if (!found) return new Response("预览已失效", { status: 404 });
        const headers: Record<string, string> = { "content-type": found.mime };
        // 项目外的网页不联网。
        if (found.mime.startsWith("text/html")) headers["content-security-policy"] = "default-src cagemate-preview: data: blob: 'unsafe-inline' 'unsafe-eval'";
        return new Response(new Uint8Array(found.data), { headers });
      }
      const file = decodeURIComponent(url.pathname);
      const real = resolveWorkspacePath(file, await workspaceRoots());
      if (!fs.statSync(real).isFile()) return new Response("不是文件", { status: 404 });
      return new Response(fs.readFileSync(real), { headers: { "content-type": mimeOf(real) } });
    } catch {
      return new Response("无法读取", { status: 404 });
    }
  });
}

protocol.registerSchemesAsPrivileged([
  { scheme: "cagemate-preview", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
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
    for (const control of clones.values()) control.abort();
    shells.closeAll();
    chats.stopProbes();
    if (quitting || (!hosted && !chats.activity().length)) return;
    event.preventDefault();
    quitting = true;
    // 先关掉对话进程并写完历史，再停守护服务。
    void chats.shutdown().finally(() => (hosted ? hosted.shutdown() : app.quit()));
  });

  void app.whenReady().then(async () => {
    initTheme();
    if (process.platform === "darwin") app.dock?.setIcon(appIconPath());
    registerPreviewProtocol();
    registerIpc();
    try {
      await migrateLegacyHome();
      hosted = await startDaemonServer(
        () => new Daemon(),
        () => {
          quitting = true;
          void chats.shutdown();
          app.quit();
        },
      );
    } catch (err) {
      dialog.showErrorBox("Cagemate 启动失败", (err as Error).message);
      app.quit();
      return;
    }
    showWindow(viewFromArgs(process.argv));
    if (hosted) {
      hosted.daemon.setDesktopBusy(
        () => terminals.list().some((item) => item.running && (item.busy || item.kind === "login")) || chats.activity().some((item) => item.busy),
      );
      hosted.daemon.setConfirm(async (title, detail) => {
        showWindow();
        const options = { type: "warning" as const, message: title, detail, buttons: ["拒绝", "允许"], defaultId: 0, cancelId: 0, noLink: true };
        const result = mainWindow ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options);
        return result.response === 1;
      });
      // 守护进程重启虚拟机前放开终端；会话仍标记为进行中，随后由恢复逻辑续接。
      hosted.daemon.on("release-terminals", () => {
        for (const item of terminals.list()) if (item.running && item.kind === "session") terminals.release(item.id);
        void chats.releaseAll();
        shells.closeAll("vm");
      });
    }
    void restoreOpenSessions();
    setInterval(() => void restoreOpenSessions(), 2_000);
  });
}
