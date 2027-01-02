// 设置页：统一管理的 MCP 服务。
import { Bot, ChevronDown, ChevronRight, ChevronUp, Globe, LogIn, LogOut, Pencil, Plug, Plus, Radio, RotateCw, ShieldCheck, SlidersHorizontal, SquareTerminal, Trash2, type IconNode } from "lucide";
import type { Status } from "../core/daemon";
import type { McpAuth, McpTarget, McpTool, McpTransport, McpView } from "../core/mcp";
import { askConfirm, dialog, dropdown, h, keyed, toast } from "./dom";
import { renderPendingExtras } from "./extrasCard";
import { lucide, lucideButton } from "./lucideIcon";
import { apply, button, card, chip, empty, emptyLine, errorText, formField, frame, glyph, page, row, searchBox, section, segmented, shortPath, slot, spinner, toggle } from "./settingsUi";
import { act, agentName, post, refresh, startMcpInstall } from "./store";

const targetName: Record<McpTarget, string> = { ...agentName, grok: "Grok" };
const targets: McpTarget[] = ["claude", "codex", "grok"];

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

const change = (route: string, body: unknown) => apply(() => post(route, body));

async function enable(server: McpView): Promise<boolean> {
  if (needsSecrets(server)) {
    toast("先填写密钥和环境变量，保存后再启用");
    openMcpForm(server);
    return false;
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
    if (!ok) return false;
  }
  return change("/mcp/toggle", { name: server.name, enabled: true });
}

async function remove(server: McpView): Promise<void> {
  const ok = await askConfirm("删除 MCP 服务", [`从所有工具的配置里删除“${server.name}”？`, "保存的密钥会一起删除。"], "删除");
  if (ok) await change("/mcp/remove", { name: server.name });
}

async function logout(server: McpView): Promise<void> {
  const ok = await askConfirm("退出登录", [`退出“${server.name}”的登录？`, "保存的登录令牌会删除，所有工具都要等你重新登录后才能使用它。"], "退出登录");
  if (ok) await change("/mcp/logout", { name: server.name });
}

/** 授权页在本机浏览器里打开，回调由 Cagemate 接收。 */
const login = (server: McpView) =>
  act(async () => {
    const { url } = await post<{ url: string }>("/mcp/authorize", { name: server.name });
    await window.cagemate.openHostLink(url);
    toast("请在打开的浏览器页面里完成授权");
  });

const transportIcon: Record<McpTransport, IconNode> = { stdio: SquareTerminal, http: Globe, sse: Radio };
const transportShort: Record<McpTransport, string> = { stdio: "本地命令", http: "HTTP", sse: "SSE" };

interface Tools {
  loading: boolean;
  list?: McpTool[];
  error?: string;
  query: string;
}

const expanded = new Set<string>();
const tools = new Map<string, Tools>();
let filter = "";
let repaint: () => void = () => undefined;

/** 代理的服务启用后才能经代理读取工具列表。 */
const canList = (server: McpView) => !server.proxied || server.state === "enabled";

async function loadTools(name: string): Promise<void> {
  const entry: Tools = { loading: true, query: tools.get(name)?.query ?? "" };
  tools.set(name, entry);
  repaint();
  try {
    entry.list = await post<McpTool[]>("/mcp/tools", { name });
  } catch (err) {
    entry.error = errorText(err);
  }
  entry.loading = false;
  repaint();
}

function flip(server: McpView): void {
  if (!canList(server)) return;
  if (!expanded.delete(server.name)) {
    expanded.add(server.name);
    const known = tools.get(server.name);
    if (!known || known.error) return void loadTools(server.name);
  }
  repaint();
}

function toolPanel(server: McpView): HTMLElement {
  const entry = tools.get(server.name);
  const panel = h("div", { class: "set-tools" });
  if (!entry || entry.loading) {
    panel.append(h("div", { class: "set-state" }, spinner(), "正在读取工具列表…"));
    return panel;
  }
  if (entry.error) {
    panel.append(h("div", { class: "set-inline" }, h("span", { class: "error set-grow", textContent: entry.error }), button("重试", () => void loadTools(server.name), { small: true })));
    return panel;
  }
  const all = entry.list ?? [];
  if (!all.length) {
    panel.append(h("div", { class: "set-desc", textContent: "这个服务没有提供工具" }));
    return panel;
  }
  const list = h("div", { class: "set-tool-list" });
  const paint = () => {
    const found = all.filter((tool) => `${tool.name} ${tool.description ?? ""}`.toLowerCase().includes(entry.query));
    list.replaceChildren(
      ...(found.length
        ? found.map((tool) =>
            h(
              "div",
              {
                class: "set-tool",
                onclick: (event: MouseEvent) => {
                  if (!getSelection()?.toString()) (event.currentTarget as HTMLElement).classList.toggle("open");
                },
              },
              h("code", { textContent: tool.name }),
              h("div", { class: "set-desc", textContent: tool.description || "无说明" }),
            ),
          )
        : [emptyLine("没有匹配的工具")]),
    );
  };
  paint();
  panel.append(
    h(
      "div",
      { class: "set-inline" },
      h("span", { class: "set-note set-grow", textContent: `${all.length} 个工具` }),
      ...(all.length > 5
        ? [
            searchBox("搜索工具", entry.query, (value) => {
              entry.query = value;
              paint();
            }),
          ]
        : []),
    ),
    list,
  );
  return panel;
}

const targetTags = (server: McpView): HTMLElement =>
  h("span", { class: "set-tags" }, ...server.targets.map((target) => h("span", { class: `set-tag ${target}`, textContent: targetName[target] })));

function serverRow(server: McpView): HTMLElement {
  const enabled = server.state === "enabled";
  const pending = server.state === "pending";
  const open = expanded.has(server.name) && canList(server);
  const target = commandLine(server);
  const signedIn = server.auth === "oauth" && enabled && !!server.authorized;
  const reload = lucideButton(RotateCw, "重新读取工具", () => void loadTools(server.name));
  reload.disabled = !!tools.get(server.name)?.loading;
  const expand = lucideButton(open ? ChevronUp : ChevronDown, open ? "收起工具" : "查看工具", () => flip(server));
  expand.setAttribute("aria-expanded", String(open));
  const drop = lucideButton(Trash2, "删除", () => void remove(server));
  drop.classList.add("danger");
  // 偶尔出现的按钮放在左边，编辑和删除在各行对齐。
  const actions = h(
    "span",
    { class: "set-mcp-actions" },
    open && reload,
    canList(server) && expand,
    signedIn && lucideButton(LogIn, "重新登录", () => void login(server)),
    signedIn && lucideButton(LogOut, "退出登录", () => void logout(server)),
    lucideButton(Pencil, "编辑", () => openMcpForm(server)),
    drop,
  );
  const head = row({
    icon: glyph(transportIcon[server.transport], pending ? "warn" : enabled ? "on" : ""),
    title: server.name,
    badges: [
      chip(transportShort[server.transport]),
      server.proxied && h("span", { class: "set-safe", title: "经 Cagemate 代理，密钥只保存在本机" }, lucide(ShieldCheck)),
      enabled && server.auth === "oauth" && chip(server.authorized ? "已登录" : "待登录", server.authorized ? "on" : "warn"),
      // 其他行的展开按钮在右侧。
      pending && canList(server) && h("span", { class: "set-caret" }, lucide(open ? ChevronDown : ChevronRight)),
    ],
    desc: h(
      "div",
      { class: "set-mcp-meta" },
      // 已确认的服务在编辑里查看地址和命令。
      pending && h("div", { class: "set-desc clip mono", textContent: target, title: target }),
      pending && server.source === "agent" && h("div", { class: "set-desc clip", textContent: `由会话里的 Agent 添加${server.project ? ` · ${shortPath(server.project)}` : ""}` }),
      targetTags(server),
    ),
    controls: pending
      ? [button("删除", () => void remove(server), { small: true }), button("启用", () => void enable(server), { small: true, primary: true })]
      : [
          needsLogin(server) && button("登录", () => void login(server), { small: true, primary: true }),
          actions,
          toggle(`启用 ${server.name}`, enabled, (next) => (next ? enable(server) : change("/mcp/toggle", { name: server.name, enabled: false }))),
        ],
    class: ["set-mcp-row", canList(server) && "clickable", !enabled && !pending && "off"].filter(Boolean).join(" "),
  });
  head.onclick = () => flip(server);
  return h("div", { class: "set-mcp" }, head, open && toolPanel(server));
}

const lines = (value: string) => value.split("\n").map((line) => line.trim()).filter(Boolean);

/** 新增或编辑。密钥框留空表示保持原值。 */
export function openMcpForm(server?: McpView): void {
  const kept = (set?: boolean) => (set ? "已设置，留空不变" : "");
  const name = h("input", { value: server?.name ?? "", placeholder: "字母开头，如 github", maxLength: 40, spellcheck: false });
  const transport = segmented<McpTransport>(
    server?.transport ?? "http",
    (["http", "sse", "stdio"] as McpTransport[]).map((value) => ({ value, label: transportShort[value], icon: lucide(transportIcon[value]), title: transportName[value] })),
    () => sync(),
  );
  const url = h("input", { value: server?.url ?? "", placeholder: "https://example.com/mcp", spellcheck: false });
  const auth = dropdown(server?.auth ?? "none", options(authName), () => sync());
  const token = h("input", { type: "password", placeholder: kept(server?.hasToken) });
  const header = h("input", { value: server?.header || "X-API-Key", spellcheck: false });
  const username = h("input", { value: server?.username ?? "", spellcheck: false });
  const password = h("input", { type: "password", placeholder: kept(server?.hasPassword) });
  const command = h("input", { value: server?.command ?? "", placeholder: "npx", spellcheck: false });
  const args = h("textarea", {
    class: "context-input mono",
    rows: 3,
    spellcheck: false,
    value: server?.args.join("\n") ?? "",
    placeholder: "-y\n@modelcontextprotocol/server-everything",
  });
  const env = h("textarea", {
    class: "context-input mono",
    rows: 3,
    spellcheck: false,
    value: server?.env.map((item) => `${item.name}=`).join("\n") ?? "",
    placeholder: "API_KEY=xxxx",
  });
  const chosen = new Set<McpTarget>(server ? server.targets : targets);
  const picks = targets.map((target) => {
    const pick = h("button", { type: "button", class: `set-pick ${target}`, textContent: targetName[target] });
    const paint = () => {
      pick.classList.toggle("active", chosen.has(target));
      pick.setAttribute("aria-pressed", String(chosen.has(target)));
    };
    pick.onclick = () => {
      if (!chosen.delete(target)) chosen.add(target);
      paint();
    };
    paint();
    return pick;
  });

  const tokenRow = formField("密钥", token);
  const headerRow = formField("请求头名称", header);
  const basicRow = h("div", { class: "set-pair" }, formField("用户名", username), formField("密码", password));
  const oauthHint = h("div", { class: "set-desc", textContent: "保存后在列表里点“登录”，在本机浏览器里完成授权。只需登录一次，所有工具和账号共用。" });
  const sseHint = h("div", { class: "set-desc", textContent: "Codex 不支持 SSE。" });
  const remote = h("div", { class: "set-form" }, formField("地址", url), sseHint, formField("认证方式", auth), headerRow, tokenRow, basicRow, oauthHint);
  const local = h(
    "div",
    { class: "set-form" },
    formField("命令", command),
    formField("参数", args, "每行一个参数"),
    formField("环境变量", env, server?.env.some((item) => item.set) ? "每行一个 名称=值，已设置的值留空不变" : "每行一个 名称=值"),
  );
  function sync(): void {
    const stdio = transport.value === "stdio";
    remote.hidden = stdio;
    local.hidden = !stdio;
    sseHint.hidden = transport.value !== "sse";
    headerRow.hidden = auth.value !== "apikey";
    tokenRow.hidden = auth.value !== "bearer" && auth.value !== "apikey";
    basicRow.hidden = auth.value !== "basic";
    oauthHint.hidden = auth.value !== "oauth";
  }
  sync();

  const error = h("div", { class: "error set-form-error" });
  const save = h("button", { type: "button", class: "primary", textContent: "保存", onclick: () => void submit() });
  const submit = async () => {
    if (save.disabled) return;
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
      targets: targets.filter((target) => chosen.has(target)),
    };
    save.disabled = true;
    error.textContent = "";
    try {
      await post("/mcp/save", { server: body, original: server?.name ?? "" });
      close();
    } catch (err) {
      const message = errorText(err);
      // 配置已经存下、只是没写进虚拟机时关掉表单，免得再次保存撞上同名。
      if (message.startsWith("已保存")) {
        close();
        toast(message);
      } else {
        error.textContent = message;
        save.disabled = false;
      }
    }
    if (server) {
      tools.delete(server.name);
      expanded.delete(server.name);
    }
    await refresh();
    repaint();
  };

  const structured = h(
    "div",
    { class: "set-form" },
    formField("名称", name),
    formField("连接方式", transport.node),
    remote,
    local,
    formField("适用工具", h("div", { class: "set-picks" }, ...picks)),
  );
  const instructions = h("textarea", {
    class: "context-input mono mcp-agent-input",
    rows: 10,
    spellcheck: false,
    placeholder: "粘贴安装说明、配置或命令，例如：\ncagemate-mcp add github -- npx -y @modelcontextprotocol/server-github\n或 README 里的 mcpServers JSON",
  });
  const agentPane = h(
    "div",
    { class: "set-form", hidden: true },
    instructions,
    h("div", { class: "set-desc", textContent: "由快捷任务里配置的工具按说明安装，过程在左侧“通用 Agent”里查看。添加后需要在列表里确认启用。" }),
  );
  const method = server
    ? undefined
    : segmented<"structured" | "agent">(
        "structured",
        [
          { value: "structured", label: "手动填写", icon: lucide(SlidersHorizontal) },
          { value: "agent", label: "让 Agent 安装", icon: lucide(Bot) },
        ],
        () => syncMethod(),
      );
  method?.node.classList.add("fill");
  const start = h("button", { type: "button", class: "primary", textContent: "开始安装", hidden: true, onclick: () => submitAgent() });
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
      class: "set-form",
      onsubmit: (event: Event) => {
        event.preventDefault();
        if (method?.value === "agent") submitAgent();
        else void submit();
      },
      onkeydown: (event: KeyboardEvent) => {
        if (event.key !== "Enter" || event.isComposing || !(event.target instanceof HTMLInputElement)) return;
        event.preventDefault();
        void submit();
      },
    },
    method?.node,
    structured,
    !server && agentPane,
    error,
  );
  const close = dialog(server ? "编辑 MCP 服务" : "添加 MCP 服务", form, [
    h("button", { type: "button", textContent: "取消", onclick: () => close() }),
    save,
    ...(server ? [] : [start]),
  ]);
  if (!server) name.focus();
}

const INTRO =
  "Cagemate 把这里启用的服务写进虚拟机里 Claude Code、Codex 和 Grok 的配置，新开的会话生效；你在虚拟机里自己添加的服务保持原样。流量经过检查网关，只能连公网地址或虚拟机内的 127.0.0.1。公网远程服务由 Cagemate 代理，密钥和登录令牌只保存在本机，虚拟机里读不到；本地命令的环境变量和虚拟机内服务的密钥仍写在虚拟机配置里。添加时可以填表，也可以让 Agent 按安装说明安装。会话里的 agent 可以用 cagemate-mcp add 安装服务，需要在这里启用后才生效；也可以用 cagemate-mcp update 修改、用 cagemate-mcp remove 直接删除。Codex 不支持 SSE。";

function serverList(servers: McpView[]): HTMLElement[] {
  if (!servers.length) {
    repaint = () => undefined;
    return [card(empty(Plug, "还没有 MCP 服务", "接入外部工具和数据，所有 Agent 共用一份配置", button("添加服务", () => openMcpForm(), { icon: Plus, primary: true })))];
  }
  const pending = servers.filter((server) => server.state === "pending");
  const rest = servers.filter((server) => server.state !== "pending");
  if (rest.length <= 5) filter = "";
  const waiting = card();
  const list = card();
  repaint = () => {
    waiting.replaceChildren(...pending.map(serverRow));
    const found = rest.filter((server) => `${server.name} ${commandLine(server)}`.toLowerCase().includes(filter));
    list.replaceChildren(...(found.length ? found.map(serverRow) : [emptyLine("没有匹配的服务")]));
  };
  repaint();
  return [
    ...(pending.length ? [section("待确认", { note: `${pending.length} 个，确认来源可信后再启用` }, waiting)] : []),
    ...(rest.length
      ? [
          section(
            "服务",
            {
              info: INTRO,
              note: `${rest.filter((server) => server.state === "enabled").length} / ${rest.length} 已启用`,
              actions: [
                rest.length > 5 &&
                  searchBox("搜索服务", filter, (value) => {
                    filter = value;
                    repaint();
                  }),
              ],
            },
            list,
          ),
        ]
      : []),
  ];
}

export function renderMcpTab(body: HTMLElement, status: Status): void {
  const at = frame(body, "mcp", () =>
    page("MCP 服务", "统一管理各个 Agent 使用的 MCP 服务，新开的会话生效", [button("添加服务", () => openMcpForm(), { icon: Plus, primary: true })], slot("installs"), slot("list")),
  );
  renderPendingExtras(at("installs"), status, ["mcp"]);
  keyed(at("list"), status.mcp, () => serverList(status.mcp ?? []));
}
