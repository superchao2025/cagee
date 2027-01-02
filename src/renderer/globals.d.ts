type TerminalInfo = import("../main/terminals").TerminalInfo;
type TerminalEvent = import("../main/terminals").TerminalEvent;
type TerminalRequest = import("../main/terminals").TerminalRequest;

interface CagemateBridge {
  api<T>(method: "GET" | "POST" | "PUT", route: string, body?: unknown): Promise<T>;
  vncUrl(): Promise<string>;
  pickDirectory(start?: string, message?: string): Promise<string | null>;
  projects: {
    parent(groupId?: string, recent?: string): Promise<string>;
    plan(input: import("../core/newProject").NewProjectInput): Promise<import("../core/newProject").NewProjectPlan>;
    /** job 用来跟踪和取消这次克隆。 */
    create(input: import("../core/newProject").NewProjectInput, job?: string): Promise<string>;
    cancel(job: string): Promise<void>;
    onProgress(listener: (job: string, text: string) => void): void;
  };
  showLogs(): Promise<void>;
  files: {
    list(dir?: string): Promise<import("../core/files").FileListing>;
    read(file: string): Promise<import("../core/files").FileContent>;
    write(file: string, text: string): Promise<import("../core/files").FileContent>;
    copyText(text: string): Promise<void>;
    relative(file: string): Promise<string>;
    duplicate(file: string): Promise<string>;
    rename(file: string, name: string): Promise<string>;
    remove(file: string): Promise<void>;
    reveal(file: string): Promise<void>;
  };
  git: {
    repos(dir: string): Promise<import("../core/git").GitRepo[]>;
    branches(repo: string): Promise<import("../core/git").GitBranch[]>;
    switch(repo: string, branch: string): Promise<void>;
    pull(repo: string): Promise<import("../core/git").GitRepo>;
    initDefaults(): Promise<import("../core/git").GitInitOptions>;
    init(dir: string, options: import("../core/git").GitInitOptions): Promise<void>;
  };
  deployApps(dir: string): Promise<import("../core/projectKind").DeployApp[]>;
  realDevices(platform: import("../core/realDevices").DevicePlatform): Promise<import("../core/realDevices").RealDevice[]>;
  pickKubeconfig(): Promise<string | null>;
  pasteImage(): Promise<string | null>;
  clipboardText(): Promise<string>;
  uploadImage(data: ArrayBuffer, ext?: string): Promise<string>;
  dropFile(file: File): Promise<string>;
  ensureBrowser(accountId: string): Promise<void>;
  openLink(url: string, accountId: string): Promise<void>;
  openHostLink(url: string): Promise<void>;
  onNavigate(listener: (view: string) => void): void;
  onCloseTab(listener: () => void): void;
  /** 网页预览里点了链接；host 表示按住了 Ctrl 或 Command。 */
  onPreviewLink(listener: (url: string, host: boolean) => void): void;
  theme: {
    get(): Promise<import("../main/theme").ThemeSource>;
    set(value: import("../main/theme").ThemeSource): Promise<void>;
  };
  chats: {
    open(chainId: string): Promise<import("../main/chats").ChatSnapshot>;
    activity(): Promise<import("../main/chats").ChatActivity[]>;
    send(message: import("../main/chats").ChatSend): Promise<string>;
    cancel(chainId: string): Promise<void>;
    permission(chainId: string, requestId: string, optionId: string): Promise<void>;
    /** answers 为 null 表示跳过。 */
    answer(chainId: string, requestId: string, answers: import("../core/chatPlan").Answers | null): Promise<void>;
    setMode(chainId: string, modeId: string): Promise<void>;
    setOption(chainId: string, optionId: string, value: string): Promise<void>;
    setup(target: import("../main/chats").ChatTarget): Promise<import("../main/chatOptions").ChatSetup>;
    preset(target: import("../main/chats").ChatTarget, id: string, value: string): Promise<import("../main/chatOptions").ChatSetup>;
    unqueue(chainId: string, id: string): Promise<{ text: string; attachments: import("../main/chatFiles").ChatAttachment[] } | null>;
    resumeQueue(chainId: string, id: string, target: Pick<import("../main/chats").ChatSend, "agent" | "cli">): Promise<void>;
    release(chainId: string): Promise<void>;
    /** 把终端会话转成对话；不传时转换全部进行中的会话。 */
    convert(sessionId?: string): Promise<import("../core/chatImport").ConvertResult>;
    attach(file: File): Promise<import("../main/chatFiles").ChatAttachment | null>;
    attachData(name: string, data: ArrayBuffer): Promise<import("../main/chatFiles").ChatAttachment>;
    attachClipboard(): Promise<import("../main/chatFiles").ChatAttachment[]>;
    filePreview(chainId: string, fileId: string): Promise<import("../core/chats").ChatImage | null>;
    locate(cwd: string, files: string[]): Promise<Record<string, import("../core/chatLinks").LocatedFile>>;
    locateOne(cwd: string, file: string): Promise<import("../core/chatLinks").LocatedFile>;
    /** 附件的位置；不在项目里时 path 为空。 */
    attachment(chainId: string, fileId: string): Promise<import("../core/chatLinks").LocatedFile>;
    preview(target: { path?: string; chainId?: string; fileId?: string }): Promise<import("../main/chatPreview").ChatPreview>;
    revealFile(chainId: string, fileId: string): Promise<void>;
    subscribe(listener: (event: import("../main/chats").ChatEvent) => void): void;
  };
  terminals: {
    list(): Promise<TerminalInfo[]>;
    output(id: string): Promise<string>;
    open(request: TerminalRequest): Promise<string>;
    reconnect(id: string): Promise<boolean>;
    rebindAgent(agent: TerminalRequest["agent"], accountId: string): Promise<void>;
    input(id: string, data: string): void;
    resize(id: string, cols: number, rows: number): void;
    decide(id: string, decision: import("../core/sessionLoop").LimitDecision): void;
    reopenLimit(id: string): void;
    release(id: string): void;
    stop(id: string): void;
    close(id: string): void;
    closeSession(id: string): void;
    subscribe(listener: (event: TerminalEvent) => void): void;
  };
}

interface Window {
  cagemate: CagemateBridge;
}

declare module "@novnc/novnc" {
  export default class RFB extends EventTarget {
    constructor(target: Element, url: string);
    scaleViewport: boolean;
    resizeSession: boolean;
    background: string;
    clipboardPasteFrom(text: string): void;
    focus(): void;
    disconnect(): void;
  }
}
