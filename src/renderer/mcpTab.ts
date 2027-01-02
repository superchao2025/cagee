// 设置页：统一管理的 MCP 服务。
import type { Status } from "../core/daemon";
import type { McpAuth, McpTarget, McpTool, McpTransport, McpView } from "../core/mcp";
import { askConfirm, dialog, dropdown, h, heading, iconButton, toast } from "./dom";
import { act, agentName, post, refresh, startMcpInstall } from "./store";

const targetName: Record<McpTarget, string> = { ...agentName, grok: "Grok" };
const targets: McpTarget[] = ["claude", "codex", "cursor", "grok"];

const transportName: Record<McpTransport, string> = { stdio: "本地命令（stdio）", http: "远程 HTTP", sse: "远程 SSE" };
const authName: Record<McpAuth, string> = {
  none: "无需认证",
  bearer: "Bearer 令牌",
  apikey: "API Key",
  basic: "Basic 账号密码",
  oauth: "OAuth 2.0",
};

const options = <T extends string>(names: Record<T, string>): [string, string][] => Object.entries(names) as [string, string][];

const needsLogin = (server: McpView): boolean => server.auth === "oauth" && server.state === "enabled" && !server.authorized;

/** 需要用户处理的条目数，显示在标签上。 */
export const mcpAttention = (status?: Status): number =>
  status?.mcp?.filter((server) => server.state === "pending" || needsLogin(server)).length ?? 0;

const commandLine = (server: McpView): string =>
  server.transport === "stdio"
    ? [server.command, ...server.args].map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" ")
    : server.url;

function needsSecrets(server: McpView): boolean {
  if (server.env.some((item) => !item.set)) return true;
  if (server.auth === "bearer" || server.auth === "apikey") return !server.hasToken;
  return server.auth === "basic" && (!server.username || !server.hasPassword);
}

const change = (route: string, body: unknown) => act(() => post(route, body));

async function enable(server: McpView): Promise<void> {
  if (needsSecrets(server)) {
    toast("先填写密钥和环境变量，保存后再启用");
    openMcpForm(server);
    return;
  }
  if (server.state === "pending") {
    const ok = await askConfirm(
      "启用 MCP 服务",
      [
        `名称：${server.name}`,
        server.transport === "stdio" ? `会在虚拟机里运行：${commandLine(server)}` : `会连接：${server.url}`,
        ...(server.env.length ? [`环境变量：${server.env.map((item) => item.name).join("、")}`] : []),
        ...(server.auth === "none" ? [] : [`认证方式：${authName[server.auth]}`]),
        `适用工具：${server.targets.map((item) => targetName[item]).join("、")}`,
        ...(server.source === "agent" ? [`由会话里的 agent 添加${server.project ? `（${server.project}）` : ""}，请确认来源可信。`] : []),
      ],
      "启用",
    );
    if (!ok) return;
  }
  await change("/mcp/toggle", { name: server.name, enabled: true });
}

async function remove(server: McpView): Promise<void> {
  const ok = await askConfirm("删除 MCP 服务", [`从所有工具的配置里删除“${server.name}”？`, "保存的密钥会一起删除。"], "删除");
  if (ok) await change("/mcp/remove", { name: server.name });
}

const textButton = (textContent: string, onclick: () => void, className = "") =>
  h("button", { type: "button", class: className, textContent, onclick });

/** 授权页在本机浏览器里打开，回调由 cagee 接收。 */
const login = (server: McpView) =>
  act(async () => {
    const { url } = await post<{ url: string }>("/mcp/authorize", { name: server.name });
    await window.cage.openHostLink(url);
    toast("请在打开的浏览器页面里完成授权");
  });

function loginButtons(server: McpView): HTMLElement | false {
  if (server.auth !== "oauth" || server.state !== "enabled") return false;
  return h(
    "div",
    { class: "mcp-actions" },
    textButton(server.authorized ? "重新登录" : "登录", () => void login(server), server.authorized ? "" : "primary"),
    server.authorized && textButton("退出登录", () => void change("/mcp/logout", { name: server.name })),
  );
}

function toolList(tools: McpTool[]): HTMLElement {
  if (!tools.length) return h("p", { class: "muted", textContent: "这个服务没有提供工具" });
  return h(
    "div",
    { class: "mcp-tools" },
    ...tools.map((tool) =>
      h(
        "div",
        { class: "mcp-tool" },
        h("strong", { textContent: tool.name }),
        h("div", { class: "muted", textContent: tool.description || "无说明" }),
      ),
    ),
  );
}

async function showTools(server: McpView): Promise<void> {
  const body = h("div", { class: "mcp-tools" }, h("p", { class: "muted", textContent: "正在读取服务列表…" }));
  const close = dialog(`${server.name} 的服务`, body, [
    h("button", { type: "button", class: "primary", textContent: "关闭", onclick: () => close() }),
  ]);
  document.querySelector(".dialog")?.classList.add("mcp-dialog");
  try {
    const tools = await post<McpTool[]>("/mcp/tools", { name: server.name });
    body.replaceChildren(toolList(tools));
  } catch (err) {
    const message = (err as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, "");
    body.replaceChildren(h("p", { class: "error", textContent: message }));
  }
}

function serverRow(server: McpView): HTMLElement {
  const pending = server.state === "pending";
  const stateChip =
    server.state === "enabled"
      ? h("span", { class: "chip on", textContent: "已启用" })
      : h("span", { class: pending ? "chip warn" : "chip", textContent: pending ? "待启用" : "已停用" });
  return h(
    "div",
    { class: "mcp-row" },
    h(
      "div",
      { class: "mcp-head" },
      h("strong", { textContent: server.name }),
      stateChip,
      server.auth === "oauth" &&
        server.state === "enabled" &&
        h("span", { class: server.authorized ? "chip on" : "chip warn", textContent: server.authorized ? "已登录" : "待登录" }),
      h("span", { class: "spacer" }),
      server.state === "enabled"
        ? textButton("停用", () => void change("/mcp/toggle", { name: server.name, enabled: false }))
        : textButton("启用", () => void enable(server), pending ? "primary" : ""),
      // 代理的服务启用后才能经代理读取工具列表。
      (!server.proxied || server.state === "enabled") && textButton("服务", () => void showTools(server)),
      textButton("编辑", () => openMcpForm(server)),
      iconButton("trash", "删除", () => void remove(server)),
    ),
    h("div", { class: "mcp-target", textContent: commandLine(server) }),
    loginButtons(server),
  );
}

const lines = (value: string) => value.split("\n").map((line) => line.trim()).filter(Boolean);

function row(label: string, control: HTMLElement): HTMLElement {
  return h("div", { class: "field" }, h("span", { textContent: label }), control);
}

/** 新增或编辑。密钥框留空表示保持原值。 */
export function openMcpForm(server?: McpView): void {
  const kept = (set?: boolean) => (set ? "已设置，留空不变" : "");
  const name = h("input", { value: server?.name ?? "", placeholder: "字母开头，如 github", maxLength: 40 });
  const transport = dropdown(server?.transport ?? "http", options(transportName), () => sync());
  const url = h("input", { value: server?.url ?? "", placeholder: "https://example.com/mcp" });
  const auth = dropdown(server?.auth ?? "none", options(authName), () => sync());
  const token = h("input", { type: "password", placeholder: kept(server?.hasToken) });
  const header = h("input", { value: server?.header || "X-API-Key" });
  const username = h("input", { value: server?.username ?? "" });
  const password = h("input", { type: "password", placeholder: kept(server?.hasPassword) });
  const command = h("input", { value: server?.command ?? "", placeholder: "npx" });
  const args = h("textarea", {
    class: "context-input",
    rows: 3,
    value: server?.args.join("\n") ?? "",
    placeholder: "每行一个参数，例如：\n-y\n@modelcontextprotocol/server-everything",
  });
  const env = h("textarea", {
    class: "context-input",
    rows: 3,
    value: server?.env.map((item) => `${item.name}=`).join("\n") ?? "",
    placeholder: "每行一个，格式 名称=值",
  });
  const boxes = targets.map((target) => ({
    target,
    box: h("input", { type: "checkbox", checked: server ? server.targets.includes(target) : true }),
  }));

  const tokenRow = row("密钥", token);
  const headerRow = row("请求头名称", header);
  const userRow = row("用户名", username);
  const passwordRow = row("密码", password);
  const oauthHint = h("p", {
    class: "muted",
    textContent: "保存后在列表里点“登录”，在本机浏览器里完成授权。只需登录一次，所有工具和账号共用。",
  });
  const authRow = row("认证方式", auth);
  const remote = h("div", { class: "settings-form" }, row("地址", url), authRow, headerRow, tokenRow, userRow, passwordRow, oauthHint);
  const local = h(
    "div",
    { class: "settings-form" },
    row("命令", command),
    h("span", { textContent: "参数" }),
    args,
    h("span", { textContent: server?.env.some((item) => item.set) ? "环境变量（已设置的值留空不变）" : "环境变量" }),
    env,
  );
  function sync(): void {
    const stdio = transport.value === "stdio";
    remote.hidden = stdio;
    local.hidden = !stdio;
    headerRow.hidden = auth.value !== "apikey";
    tokenRow.hidden = auth.value !== "bearer" && auth.value !== "apikey";
    userRow.hidden = passwordRow.hidden = auth.value !== "basic";
    oauthHint.hidden = auth.value !== "oauth";
  }
  sync();

  const error = h("div", { class: "error" });
  const save = h("button", { type: "button", class: "primary", textContent: "保存", onclick: () => void submit() });
  const submit = async () => {
    const stdio = transport.value === "stdio";
    const variables = Object.fromEntries(
      lines(env.value).map((line) => {
        const at = line.indexOf("=");
        return at < 0 ? [line, ""] : [line.slice(0, at).trim(), line.slice(at + 1)];
      }),
    );
    const body = {
      name: name.value,
      transport: transport.value,
      url: stdio ? "" : url.value,
      command: stdio ? command.value : "",
      args: stdio ? lines(args.value) : [],
      env: stdio ? variables : {},
      auth: stdio ? "none" : auth.value,
      token: token.value,
      header: header.value,
      username: username.value,
      password: password.value,
      targets: boxes.filter((item) => item.box.checked).map((item) => item.target),
    };
    save.disabled = true;
    error.textContent = "";
    try {
      await post("/mcp/save", { server: body, original: server?.name ?? "" });
      close();
    } catch (err) {
      const message = (err as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, "");
      // 配置已经存下、只是没写进虚拟机时关掉表单，免得再次保存撞上同名。
      if (message.startsWith("已保存")) {
        close();
        toast(message);
      } else {
        error.textContent = message;
        save.disabled = false;
      }
    }
    await refresh();
  };

  const structured = h(
    "div",
    { class: "settings-form" },
    row("名称", name),
    row("传输方式", transport),
    remote,
    local,
    h("span", { textContent: "适用工具" }),
    h("div", { class: "mcp-targets" }, ...boxes.map((item) => h("label", {}, item.box, targetName[item.target]))),
  );
  const instructions = h("textarea", {
    class: "context-input mcp-agent-input",
    rows: 10,
    placeholder: "粘贴安装说明、配置或命令，例如：\ncage-mcp add github -- npx -y @modelcontextprotocol/server-github\n或 README 里的 mcpServers JSON",
  });
  const agentPane = h(
    "div",
    { class: "settings-form", hidden: true },
    h("p", {
      class: "muted",
      textContent: "由快捷任务里配置的工具按说明安装，过程在左侧“通用 Agent”里查看。添加后是待启用，需要在列表里确认。",
    }),
    instructions,
  );
  const method = server
    ? undefined
    : dropdown("structured", [
        ["structured", "结构化"],
        ["agent", "Agent"],
      ], () => syncMethod());
  const start = h("button", { type: "button", class: "primary", textContent: "开始添加", hidden: true, onclick: () => submitAgent() });
  function syncMethod(): void {
    const agent = method?.value === "agent";
    structured.hidden = agent;
    agentPane.hidden = !agent;
    save.hidden = agent;
    start.hidden = !agent;
    error.textContent = "";
    if (agent) instructions.focus();
    else name.focus();
  }
  const submitAgent = () => {
    if (!instructions.value.trim()) {
      error.textContent = "请填写安装说明";
      return;
    }
    close();
    startMcpInstall(instructions.value);
  };
  const form = h(
    "form",
    {
      class: "settings-form mcp-form",
      onsubmit: (event: Event) => {
        event.preventDefault();
        if (method?.value === "agent") submitAgent();
        else void submit();
      },
    },
    method && row("添加方式", method),
    structured,
    !server && agentPane,
    error,
  );
  const close = dialog(server ? "编辑 MCP 服务" : "添加 MCP 服务", form, [
    h("button", { type: "button", textContent: "取消", onclick: () => close() }),
    save,
    ...(server ? [] : [start]),
  ]);
  document.querySelector(".dialog")?.classList.add("mcp-dialog");
  if (!server) name.focus();
}

export function mcpTab(status: Status): HTMLElement {
  const servers = status.mcp ?? [];
  return h(
    "div",
    { class: "settings-form settings-section" },
    heading(
      "MCP 服务",
      "cagee 把这里启用的服务写进虚拟机里 Claude Code、Codex、Cursor 和 Grok 的配置，新开的会话生效；你在虚拟机里自己添加的服务保持原样。流量经过检查网关，只能连公网地址或虚拟机内的 127.0.0.1。公网远程服务由 cagee 代理，密钥和登录令牌只保存在本机，虚拟机里读不到；本地命令的环境变量和虚拟机内服务的密钥仍写在虚拟机配置里。添加时可以填表，也可以选 Agent 方式并粘贴安装说明。会话里的 agent 可以用 cage-mcp add 安装服务，需要在这里启用后才生效；也可以用 cage-mcp update 修改、用 cage-mcp remove 直接删除。Codex 不支持 SSE。",
    ),
    ...servers.map(serverRow),
    !servers.length && h("p", { class: "muted", textContent: "还没有 MCP 服务" }),
  );
}
