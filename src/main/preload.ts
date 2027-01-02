import { contextBridge, ipcRenderer, webUtils } from "electron";

// 预览脚本也会在每个 iframe 里运行。只有主界面拿得到这些接口，预览网页里只接管链接点击。
if (process.isMainFrame) exposeApp();
else watchPreviewLinks();

function exposeApp(): void {
  contextBridge.exposeInMainWorld("cagemate", {
    api: (method: string, route: string, body?: unknown) => ipcRenderer.invoke("api", method, route, body),
    vncUrl: () => ipcRenderer.invoke("vnc-url"),
    pickDirectory: (start?: string, message?: string) => ipcRenderer.invoke("pick-directory", start, message),
    projects: {
      parent: (groupId?: string, recent?: string) => ipcRenderer.invoke("project-parent", groupId, recent),
      plan: (input: unknown) => ipcRenderer.invoke("project-plan", input),
      create: (input: unknown, job?: string) => ipcRenderer.invoke("project-create", input, job),
      cancel: (job: string) => ipcRenderer.invoke("project-cancel", job),
      onProgress: (listener: (job: string, text: string) => void) => ipcRenderer.on("project-progress", (_event, job, text) => listener(job, text)),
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
    onPreviewLink: (listener: (url: string, host: boolean) => void) =>
      ipcRenderer.on("preview-link", (_event, url: string, host: boolean) => listener(url, host)),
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
      answer: (chainId: string, requestId: string, answers: unknown) => ipcRenderer.invoke("chat-answer", chainId, requestId, answers),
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
      locate: (cwd: string, files: string[]) => ipcRenderer.invoke("chat-locate", cwd, files),
      locateOne: (cwd: string, file: string) => ipcRenderer.invoke("chat-locate-one", cwd, file),
      attachment: (chainId: string, fileId: string) => ipcRenderer.invoke("chat-attachment", chainId, fileId),
      preview: (target: unknown) => ipcRenderer.invoke("chat-preview", target),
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
}

// 预览脚本按 Node 环境编译，这里只声明用到的网页接口。
interface PageEvent {
  isTrusted: boolean;
  defaultPrevented: boolean;
  button: number;
  ctrlKey: boolean;
  metaKey: boolean;
  composedPath(): unknown[];
  preventDefault(): void;
}
interface PageElement {
  localName?: string;
  getAttribute?(name: string): string | null;
}
interface PageWindow {
  location: { protocol: string };
  document: { baseURI: string };
  addEventListener(type: string, listener: (event: PageEvent) => void, capture?: boolean): void;
}

/** 在隔离环境里监听预览网页的链接点击，网页自己的脚本伪造不了。 */
function watchPreviewLinks(): void {
  const page = globalThis as unknown as PageWindow;
  if (page.location.protocol !== "cagemate-preview:") return;

  const linkOf = (event: PageEvent): string | undefined => {
    for (const node of event.composedPath() as PageElement[]) {
      if (!node.getAttribute || !/^(a|area)$/i.test(node.localName ?? "")) continue;
      const raw = (node.getAttribute("href") ?? node.getAttribute("xlink:href"))?.trim();
      if (!raw || raw.startsWith("#")) return undefined;
      try {
        const url = new URL(raw, page.document.baseURI);
        return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
      } catch {
        return undefined;
      }
    }
    return undefined;
  };
  const open = (url: string, event: PageEvent) => ipcRenderer.send("preview-link", url, event.ctrlKey || event.metaKey);

  const pending = new WeakMap<PageEvent, string>();
  const follow = (event: PageEvent) => {
    const url = pending.get(event);
    if (!url) return;
    pending.delete(event);
    // 网页自己接管的点击不插手。
    if (event.defaultPrevented) return;
    event.preventDefault();
    open(url, event);
  };
  for (const [type, button] of [["click", 0], ["auxclick", 1]] as const) {
    page.addEventListener(
      type,
      (event) => {
        if (!event.isTrusted || event.button !== button) return;
        const url = linkOf(event);
        if (!url) return;
        pending.set(event, url);
        // 网页拦住了冒泡时，等这一轮处理完再补上。
        setTimeout(() => follow(event), 0);
      },
      true,
    );
    page.addEventListener(type, follow);
  }
  // Mac 上按住 Ctrl 点击只触发右键菜单事件。
  page.addEventListener(
    "contextmenu",
    (event) => {
      if (!event.isTrusted || !event.ctrlKey) return;
      const url = linkOf(event);
      if (!url) return;
      event.preventDefault();
      open(url, event);
    },
    true,
  );
}
