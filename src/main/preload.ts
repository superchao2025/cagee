import { contextBridge, ipcRenderer, webUtils } from "electron";

contextBridge.exposeInMainWorld("cagemate", {
  api: (method: string, route: string, body?: unknown) => ipcRenderer.invoke("api", method, route, body),
  vncUrl: () => ipcRenderer.invoke("vnc-url"),
  pickDirectory: (start?: string, message?: string) => ipcRenderer.invoke("pick-directory", start, message),
  projects: {
    parent: (groupId?: string, recent?: string) => ipcRenderer.invoke("project-parent", groupId, recent),
    plan: (input: unknown) => ipcRenderer.invoke("project-plan", input),
    create: (input: unknown) => ipcRenderer.invoke("project-create", input),
  },
  showLogs: () => ipcRenderer.invoke("show-logs"),
  files: {
    list: (dir?: string) => ipcRenderer.invoke("files-list", dir),
    read: (file: string) => ipcRenderer.invoke("files-read", file),
    write: (file: string, text: string) => ipcRenderer.invoke("files-write", file, text),
    copyText: (text: string) => ipcRenderer.invoke("files-copy-text", text),
    relative: (file: string) => ipcRenderer.invoke("files-relative", file),
    duplicate: (file: string) => ipcRenderer.invoke("files-duplicate", file),
    rename: (file: string, name: string) => ipcRenderer.invoke("files-rename", file, name),
    remove: (file: string) => ipcRenderer.invoke("files-remove", file),
    reveal: (file: string) => ipcRenderer.invoke("files-reveal", file),
  },
  git: {
    repos: (dir: string) => ipcRenderer.invoke("git-repos", dir),
    branches: (repo: string) => ipcRenderer.invoke("git-branches", repo),
    switch: (repo: string, branch: string) => ipcRenderer.invoke("git-switch", repo, branch),
    pull: (repo: string) => ipcRenderer.invoke("git-pull", repo),
    initDefaults: () => ipcRenderer.invoke("git-init-defaults"),
    init: (dir: string, options: unknown) => ipcRenderer.invoke("git-init", dir, options),
  },
  deployApps: (dir: string) => ipcRenderer.invoke("deploy-apps", dir),
  realDevices: (platform: string) => ipcRenderer.invoke("real-devices", platform),
  pickKubeconfig: () => ipcRenderer.invoke("pick-kubeconfig"),
  pasteImage: () => ipcRenderer.invoke("clipboard-paste-image"),
  clipboardText: () => ipcRenderer.invoke("clipboard-text"),
  uploadImage: (data: ArrayBuffer, ext?: string) => ipcRenderer.invoke("clipboard-upload-image", data, ext),
  // 路径在这里从 File 对象取得，界面脚本无法指定任意的本机路径。
  dropFile: async (file: File) => {
    const hostPath = webUtils.getPathForFile(file);
    if (!hostPath) throw new Error("无法读取这个文件");
    return ipcRenderer.invoke("drop-file", hostPath);
  },
  ensureBrowser: (accountId: string) => ipcRenderer.invoke("ensure-browser", accountId),
  openLink: (url: string, accountId: string) => ipcRenderer.invoke("open-link", url, accountId),
  openHostLink: (url: string) => ipcRenderer.invoke("open-host-link", url),
  onNavigate: (listener: (view: string) => void) => ipcRenderer.on("navigate", (_event, view: string) => listener(view)),
  onCloseTab: (listener: () => void) => ipcRenderer.on("close-tab", () => listener()),
  theme: {
    get: () => ipcRenderer.invoke("theme-get"),
    set: (value: string) => ipcRenderer.invoke("theme-set", value),
  },
  shells: {
    list: () => ipcRenderer.invoke("shell-list"),
    output: (id: string) => ipcRenderer.invoke("shell-output", id),
    open: (options: unknown) => ipcRenderer.invoke("shell-open", options),
    input: (id: string, data: string) => ipcRenderer.send("shell-input", id, data),
    resize: (id: string, cols: number, rows: number) => ipcRenderer.send("shell-resize", id, cols, rows),
    close: (id: string) => ipcRenderer.send("shell-close", id),
    subscribe: (listener: (event: unknown) => void) => ipcRenderer.on("shell", (_event, payload) => listener(payload)),
  },
  chats: {
    open: (chainId: string) => ipcRenderer.invoke("chat-open", chainId),
    activity: () => ipcRenderer.invoke("chat-activity"),
    send: (message: unknown) => ipcRenderer.invoke("chat-send", message),
    cancel: (chainId: string) => ipcRenderer.invoke("chat-cancel", chainId),
    permission: (chainId: string, requestId: string, optionId: string) => ipcRenderer.invoke("chat-permission", chainId, requestId, optionId),
    setMode: (chainId: string, modeId: string) => ipcRenderer.invoke("chat-set-mode", chainId, modeId),
    setOption: (chainId: string, optionId: string, value: string) => ipcRenderer.invoke("chat-set-option", chainId, optionId, value),
    setup: (target: unknown) => ipcRenderer.invoke("chat-setup", target),
    preset: (target: unknown, id: string, value: string) => ipcRenderer.invoke("chat-preset", target, id, value),
    unqueue: (chainId: string, id: string) => ipcRenderer.invoke("chat-unqueue", chainId, id),
    resumeQueue: (chainId: string, id: string, target: unknown) => ipcRenderer.invoke("chat-resume-queue", chainId, id, target),
    release: (chainId: string) => ipcRenderer.invoke("chat-release", chainId),
    convert: (sessionId?: string) => ipcRenderer.invoke("sessions-to-chat", sessionId),
    // 和 dropFile 一样，路径只从 File 对象取得；剪贴板内容没有路径时返回 null。
    attach: async (file: File) => {
      const hostPath = webUtils.getPathForFile(file);
      return hostPath ? ipcRenderer.invoke("chat-attach", hostPath) : null;
    },
    attachData: (name: string, data: ArrayBuffer) => ipcRenderer.invoke("chat-attach-data", name, data),
    attachClipboard: () => ipcRenderer.invoke("chat-attach-clipboard"),
    filePreview: (chainId: string, fileId: string) => ipcRenderer.invoke("chat-file-preview", chainId, fileId),
    revealFile: (chainId: string, fileId: string) => ipcRenderer.invoke("chat-reveal-file", chainId, fileId),
    subscribe: (listener: (event: unknown) => void) => ipcRenderer.on("chat", (_event, payload) => listener(payload)),
  },
  terminals: {
    list: () => ipcRenderer.invoke("terminal-list"),
    output: (id: string) => ipcRenderer.invoke("terminal-output", id),
    open: (request: unknown) => ipcRenderer.invoke("terminal-open", request),
    reconnect: (id: string) => ipcRenderer.invoke("terminal-reconnect", id),
    rebindAgent: (agent: string, accountId: string) => ipcRenderer.invoke("terminal-rebind-agent", agent, accountId),
    input: (id: string, data: string) => ipcRenderer.send("terminal-input", id, data),
    resize: (id: string, cols: number, rows: number) => ipcRenderer.send("terminal-resize", id, cols, rows),
    decide: (id: string, decision: unknown) => ipcRenderer.send("terminal-decide", id, decision),
    reopenLimit: (id: string) => ipcRenderer.send("terminal-reopen-limit", id),
    release: (id: string) => ipcRenderer.send("terminal-release", id),
    stop: (id: string) => ipcRenderer.send("terminal-stop", id),
    close: (id: string) => ipcRenderer.send("terminal-close", id),
    closeSession: (id: string) => ipcRenderer.send("session-close", id),
    subscribe: (listener: (event: unknown) => void) => ipcRenderer.on("terminal", (_event, payload) => listener(payload)),
  },
});
