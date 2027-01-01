import { contextBridge, ipcRenderer, webUtils } from "electron";

contextBridge.exposeInMainWorld("cage", {
  api: (method: string, route: string, body?: unknown) => ipcRenderer.invoke("api", method, route, body),
  vncUrl: () => ipcRenderer.invoke("vnc-url"),
  pickDirectory: () => ipcRenderer.invoke("pick-directory"),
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
  projectKind: (dir: string) => ipcRenderer.invoke("project-kind", dir),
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
