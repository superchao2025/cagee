// 设置里的账号页：Claude Code、Cursor、Codex 的账号按工具分组放在同一页。
import { CodeXml, Ellipsis, Gift, MousePointer2, Plus, RotateCw, Sparkles, TriangleAlert, type IconNode } from "lucide";
import type { ResetCredit, UsageWindow } from "../core/accounts";
import type { Status } from "../core/daemon";
import { AGENTS, type Agent } from "../core/gateway/agents";
import { liveResets, quotaLeft, windowLeft } from "../core/quota";
import { refreshAccountUsage, resetLabel, usageAgo, usageRefreshing } from "./accountUsage";
import { askConfirm, dialog, h, heading, keyed, menu, toast, type MenuItem } from "./dom";
import { lucide, lucideButton } from "./lucideIcon";
import { renderQuotaCard } from "./quotaCard";
import { slot } from "./settingsUi";
import { act, agentHasAccount, agentInstalled, agentInstallLabel, agentName, isOpen, openLogin, post, refresh, start, state } from "./store";

type Account = Status["accounts"][number];

const toolIcon: Record<Agent, IconNode> = { claude: Sparkles, cursor: MousePointer2, codex: CodeXml };

const toolNote: Record<Agent, string> = {
  claude: "Anthropic 账号",
  cursor: "Cursor 与 Grok 共用",
  codex: "仅支持 ChatGPT 订阅账号",
};

const proxyHosts: Record<Agent, string> = {
  claude: "claude.ai 和 anthropic.com",
  cursor: "cursor.sh",
  codex: "chatgpt.com 和 openai.com",
};

const quotaName: Record<string, string> = { "5h": "5 小时", "7d": "7 天", cycle: "本周期", auto: "自有模型", api: "其他模型" };

const creditKind: Record<string, { name: string; note: string }> = {
  full: { name: "全部重置", note: "同时重置 5 小时和每周额度" },
  session: { name: "5 小时重置", note: "只重置 5 小时额度" },
  weekly: { name: "每周重置", note: "只重置每周额度" },
  fable: { name: "Fable 重置", note: "重置 Fable 额度，每周额度只退还 Fable 用掉的部分" },
};

const creditUse: Partial<Record<Agent, string>> = {
  claude: "在 Claude Code 终端里输入 /limit-reset 使用",
  codex: "在 Codex 终端里输入 /usage 使用",
};

/** 三天内到期的重置次数标黄提醒。 */
const CREDIT_SOON_MS = 3 * 24 * 60 * 60_000;

const INTRO =
  "每个工具可以添加多个账号，终端会话里当前账号的额度用完后，按页面底部“额度耗尽”的设置切换。额度显示剩余比例，每 30 分钟自动更新。登录页在虚拟机浏览器中打开。";

/** 自动补查额度的时间，查询失败时不会跟着轮询反复请求。 */
const asked = new Map<string, number>();
const RETRY_MS = 60_000;

const button = (textContent: string, onclick: () => void, options: { class?: string; disabled?: boolean; title?: string } = {}) =>
  h("button", { type: "button", textContent, onclick, ...options });

const accountsOf = (status: Status, agent: Agent): Account[] => status.accounts.filter((account) => account.agent === agent);

const usable = (agent: Agent): boolean => isOpen() && !state.status?.blocked?.[agent] && agentInstalled(agent);

const busyCount = (id: string): number =>
  state.terminals.filter((item) => item.running && item.busy && item.kind === "session" && item.accountId === id).length;

const tone = (left: number): string => (left <= 5 ? "danger" : left <= 20 ? "warn" : "");

function toolGlyph(agent: Agent): HTMLElement {
  return h("span", { class: `acct-glyph ${agent}` }, lucide(toolIcon[agent]));
}

function iconText(glyph: IconNode, text: string, onclick: () => void, className = ""): HTMLButtonElement {
  return h("button", { type: "button", class: `acct-button ${className}`, onclick }, lucide(glyph), h("span", { textContent: text }));
}

function checkButton(status: Status): HTMLButtonElement {
  const { phase } = status;
  if (phase === "stopped" || phase === "paused") return button(phase === "paused" ? "恢复网络" : "启动环境", () => start("/up"));
  return button(phase === "checking" ? "检查中…" : "重新检查", () => start("/check"), {
    disabled: !status.vm.running || (phase !== "ready" && phase !== "blocked"),
  });
}

function notice(title: string, lines: string[], extra?: HTMLElement): HTMLElement {
  return h(
    "div",
    { class: "acct-notice" },
    lucide(TriangleAlert),
    h(
      "div",
      { class: "acct-notice-text" },
      h("strong", { textContent: title }),
      ...lines.filter(Boolean).map((textContent) => h("div", { textContent })),
    ),
    extra,
  );
}

/** 整网没放行时三个工具的原因相同，只在顶部说一次。 */
function networkNotice(status: Status): HTMLElement {
  return notice(
    "现在不能登录，添加的账号要等网络放行后再登录",
    [status.message, "网络检查通过后即可登录。"],
    checkButton(status),
  );
}

/** 工具自己的状态：[文字, 圆点样式]。 */
function toolState(status: Status, agent: Agent): [string, string] {
  if (!agentHasAccount(agent)) return ["未添加", "off"];
  if (!isOpen()) return ["等待网络", "off"];
  if (status.blocked?.[agent]) return ["当前受限", "err"];
  if (!agentInstalled(agent)) {
    const failed = status.vm.install?.[agent]?.state === "failed";
    return [agentInstallLabel(agent) || "未安装", failed ? "err" : "warn"];
  }
  return ["可用", "on"];
}

/** 网络已放行但这个工具不能登录时，说清原因和处理办法。 */
function toolNotice(status: Status, agent: Agent): HTMLElement | undefined {
  if (!isOpen() || !agentHasAccount(agent) || usable(agent)) return undefined;
  const install = status.vm.install?.[agent];
  if (install?.state === "installing" && !status.blocked?.[agent]) {
    const percent = install.progress;
    return h(
      "div",
      { class: "acct-install" },
      h(
        "div",
        {},
        h("span", { class: "spinner" }),
        h("span", { textContent: install.message || `正在安装 ${agentName[agent]}` }),
        h("span", { class: "spacer" }),
        percent != null && h("span", { textContent: `${Math.round(percent)}%` }),
      ),
      h("progress", percent == null ? { max: 100 } : { max: 100, value: Math.max(0, Math.min(100, percent)) }),
    );
  }
  const blocked = status.blocked?.[agent];
  const detail = blocked
    ? status.targets?.[agent]?.detail || blocked
    : install?.message || `${agentName[agent]} 尚未安装完成`;
  const hint = detail.includes("中国大陆")
    ? `你的代理/VPN 软件让部分域名直连了。请让 ${proxyHosts[agent]} 走代理（或切到全局模式），再点“重新检查”。`
    : blocked
      ? "该工具的目标域名检查通过后即可登录，其他工具不受影响。"
      : "该工具安装完成后即可登录，网络检查不受安装影响。";
  return notice(`现在不能登录 ${agentName[agent]}`, [detail, hint], checkButton(status));
}

function useAccount(account: Account): void {
  void act(async () => {
    await post("/accounts/use", { id: account.id });
    if (account.loggedIn) await window.cagemate.terminals.rebindAgent(account.agent, account.id);
  });
}

async function removeAccount(account: Account): Promise<void> {
  if (await askConfirm("删除账号", [`删除 ${agentName[account.agent]} 账号 ${account.name}？`], "删除")) {
    await act(() => post("/accounts/remove", { id: account.id }));
  }
}

function quotaCell(window: UsageWindow, now: number): HTMLElement {
  const left = windowLeft(window, now);
  const reset = resetLabel(window.resetsAt);
  const fill = h("i");
  fill.style.width = `${left}%`;
  return h(
    "div",
    { class: `acct-quota ${tone(left)}` },
    h(
      "div",
      { class: "acct-quota-head" },
      h("span", { textContent: quotaName[window.name] ?? window.name }),
      h("strong", { textContent: `剩 ${Math.round(left)}%` }),
    ),
    h("div", { class: "acct-bar" }, fill),
    reset && h("span", { class: "acct-meta", textContent: reset === "即将重置" ? reset : `${reset}重置` }),
  );
}

function expiryLabel(expiresAt: number, now: number): string {
  const date = new Date(expiresAt);
  const year = date.getFullYear() === new Date(now).getFullYear() ? "" : `${date.getFullYear()}年`;
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const left = resetLabel(expiresAt);
  return `${year}${date.getMonth() + 1}月${date.getDate()}日 ${time} 到期（${left === "即将重置" ? "即将到期" : left}）`;
}

function creditRow(item: ResetCredit, now: number): HTMLElement {
  const kind = creditKind[item.kind];
  const name = kind?.name ?? item.title ?? "额度重置";
  const soon = item.expiresAt != null && item.expiresAt - now <= CREDIT_SOON_MS;
  return h(
    "div",
    { class: "acct-credit", title: [kind?.note, item.description].filter(Boolean).join("\n") },
    h("span", { class: "acct-credit-name", textContent: item.count > 1 ? `${name} × ${item.count}` : name }),
    item.requiresLimit && h("span", { class: "acct-meta", textContent: "额度用完后可用" }),
    h("span", { class: "spacer" }),
    h("span", {
      class: soon ? "acct-meta soon" : "acct-meta",
      textContent: item.expiresAt == null ? "长期有效" : expiryLabel(item.expiresAt, now),
    }),
  );
}

/** 服务商赠送的重置次数。没查到过就不显示，免得误以为没有。 */
function creditBlock(account: Account, now: number): HTMLElement | undefined {
  if (!account.loggedIn || !account.resets) return undefined;
  const { available, items } = liveResets(account.resets, now);
  if (!available) return h("div", { class: "acct-note acct-meta", textContent: "暂无赠送的重置次数" });
  const unlisted = available - items.reduce((sum, item) => sum + item.count, 0);
  return h(
    "div",
    { class: "acct-credits" },
    h(
      "div",
      { class: "acct-credits-head" },
      lucide(Gift),
      h("strong", { textContent: `赠送重置 ${available} 次` }),
      h("span", { class: "spacer" }),
      h("span", { class: "acct-meta", textContent: creditUse[account.agent] ?? "" }),
    ),
    ...items.map((item) => creditRow(item, now)),
    unlisted > 0 &&
      h("div", { class: "acct-meta", textContent: `${items.length ? "另有" : "共"} ${unlisted} 次，暂未获取到到期时间` }),
  );
}

function accountMenu(anchor: HTMLElement, account: Account, ready: boolean): void {
  const blockedTitle = ready ? "" : "现在不能登录，原因见上方提示";
  const items: MenuItem[] = [];
  if (account.loggedIn) {
    items.push({ label: "重新登录", disabled: !ready, title: blockedTitle, action: () => openLogin(account.agent, account.name) });
  }
  items.push({ label: "删除账号", className: "acct-danger", action: () => void removeAccount(account) });
  menu(anchor, items);
}

function accountRow(account: Account): HTMLElement {
  const now = Date.now();
  const ready = usable(account.agent);
  const refreshing = usageRefreshing.has(account.id);
  const running = busyCount(account.id);
  const email = account.email && account.email.toLowerCase() !== account.name.toLowerCase() ? account.email : "";
  const windows = account.windows ?? [];
  const updated = refreshing ? "正在刷新额度…" : account.usageAt != null ? usageAgo(account.usageAt) : "";
  const meta = [email, updated].filter(Boolean).join(" · ");

  const reload = lucideButton(RotateCw, refreshing ? "正在刷新额度" : "刷新额度", () => refreshAccountUsage(account.id, true));
  reload.disabled = !ready || refreshing;
  reload.classList.toggle("spinning", refreshing);
  const more = lucideButton(Ellipsis, "更多操作", () => accountMenu(more, account, ready));

  return h(
    "div",
    { class: account.current ? "acct-row current" : "acct-row" },
    h(
      "div",
      { class: "acct-row-head" },
      h("span", { class: "acct-avatar", textContent: [...account.name][0]?.toUpperCase() ?? "" }),
      h(
        "div",
        { class: "acct-id" },
        h(
          "div",
          { class: "acct-title" },
          h("strong", { textContent: account.name, title: account.name }),
          account.current && h("span", { class: "chip current", textContent: "当前" }),
          !account.loggedIn && h("span", { class: "chip", textContent: "未登录" }),
          account.loggedIn &&
            account.cooling &&
            h("span", { class: "chip warn", textContent: `冷却至 ${new Date(account.cooldownUntil!).toLocaleTimeString()}` }),
          running > 0 && h("span", { class: "chip on", textContent: `${running} 运行中` }),
        ),
        meta && h("div", { class: "acct-meta", textContent: meta, title: meta }),
      ),
      h(
        "div",
        { class: "acct-actions" },
        account.agent === "cursor" &&
          button("登录 Grok", () => openLogin("cursor", account.name, "grok"), {
            class: "acct-small ghost",
            disabled: !ready,
            title: ready ? "为这个账号登录 Grok" : "现在不能登录，原因见上方提示",
          }),
        !account.current &&
          button("切换", () => useAccount(account), { class: "acct-small", title: `把 ${agentName[account.agent]} 的当前账号换成 ${account.name}` }),
        !account.loggedIn &&
          button("登录", () => openLogin(account.agent, account.name), {
            class: "acct-small primary",
            disabled: !ready,
            title: ready ? "" : "现在不能登录，原因见上方提示",
          }),
        account.loggedIn && reload,
        more,
      ),
    ),
    windows.length > 0 && h("div", { class: "acct-quotas" }, ...windows.map((window) => quotaCell(window, now))),
    creditBlock(account, now),
    account.loggedIn && !windows.length && !account.usageError && h("div", { class: "acct-note acct-meta", textContent: "正在获取额度…" }),
    account.usageError && h("div", { class: "acct-note error", textContent: `额度查询失败：${account.usageError}` }),
  );
}

function toolGroup(status: Status, agent: Agent): HTMLElement[] {
  const accounts = accountsOf(status, agent);
  const [label, dot] = toolState(status, agent);
  const current = accounts.find((account) => account.current);
  const left = current?.loggedIn ? quotaLeft(current.windows ?? [], Date.now()) : undefined;
  const ring = left === undefined ? undefined : h("span", { class: `chat-ring ${tone(left)}` });
  ring?.style.setProperty("--percent", String(left));
  const summary = accounts.length ? `${accounts.length} 个账号` : toolNote[agent];
  return [
    h(
      "div",
      { class: "acct-group-head" },
      toolGlyph(agent),
      h(
        "div",
        { class: "acct-id" },
        h(
          "div",
          { class: "acct-title" },
          h("strong", { textContent: agentName[agent] }),
          accounts.length > 0 && h("span", { class: "acct-state" }, h("span", { class: `dot ${dot}` }), label),
        ),
        h("div", { class: "acct-meta", textContent: agent === "cursor" && accounts.length ? `${summary} · ${toolNote.cursor}` : summary }),
      ),
      ring && h("span", { class: "acct-left", title: `当前账号 ${current!.name} 的余额` }, ring, `${Math.round(left!)}%`),
      accounts.length
        ? lucideButton(Plus, `添加 ${agentName[agent]} 账号`, () => openAddAccount(agent))
        : iconText(Plus, "添加账号", () => openAddAccount(agent)),
    ),
    ...[toolNotice(status, agent), ...accounts.map(accountRow)].filter((node): node is HTMLElement => !!node),
  ];
}

/** 添加账号：在同一个对话框里选工具，默认选中发起处的工具。 */
export function openAddAccount(initial?: Agent): void {
  let agent = initial ?? AGENTS.find((item) => !agentHasAccount(item)) ?? AGENTS[0]!;
  const name = h("input", { name: "name", placeholder: "账号名称，例如 work", required: true, maxLength: 40 });
  const note = h("p", { class: "acct-meta" });
  let sending = false;
  const submit = async () => {
    const value = name.value.trim();
    if (!value) {
      name.focus();
      return;
    }
    if (sending) return;
    sending = true;
    const chosen = agent;
    try {
      await post("/accounts", { agent: chosen, name: value });
    } catch (err) {
      toast((err as Error).message);
      return;
    } finally {
      sending = false;
    }
    close();
    state.accountsFocus = chosen;
    await refresh();
    if (usable(chosen)) openLogin(chosen, value);
    else toast(state.status?.targets?.[chosen]?.detail || "账号已添加；网络放行后再登录");
  };
  const choices = AGENTS.map((item) =>
    h(
      "button",
      {
        type: "button",
        class: "acct-choice",
        onclick: () => {
          agent = item;
          paint();
          name.focus();
        },
      },
      toolGlyph(item),
      h("span", { textContent: agentName[item] }),
    ),
  );
  const paint = () => {
    choices.forEach((choice, index) => {
      choice.classList.toggle("active", AGENTS[index] === agent);
      choice.setAttribute("aria-pressed", String(AGENTS[index] === agent));
    });
    note.textContent = `${toolNote[agent]}。添加后会检查该工具的目标域名，通过后再安装并登录。`;
  };
  paint();
  const form = h(
    "form",
    {
      class: "acct-form",
      onsubmit: (event: Event) => {
        event.preventDefault();
        void submit();
      },
    },
    h("div", { class: "acct-choices" }, ...choices),
    name,
    note,
  );
  const close = dialog("添加账号", form, [
    button("取消", () => close()),
    button(isOpen() ? "添加并登录" : "仅添加账号", () => void submit(), { class: "primary" }),
  ]);
  name.focus();
}

function skeleton(): HTMLElement {
  return h(
    "div",
    { class: "acct-page" },
    h(
      "div",
      { class: "acct-page-head" },
      heading("账号", INTRO),
      h("span", { class: "acct-meta acct-count" }),
      h("span", { class: "spacer" }),
      iconText(Plus, "添加账号", () => openAddAccount(), "primary"),
    ),
    h("div", { class: "acct-global" }),
    ...AGENTS.map((agent) => {
      const group = h("section", { class: `acct-group ${agent}` });
      group.dataset.agent = agent;
      return group;
    }),
    slot("limit"),
  );
}

/** 从别处跳过来时滚到对应工具并短暂标出。 */
function reveal(page: HTMLElement, agent: Agent): void {
  const group = page.querySelector<HTMLElement>(`[data-agent="${agent}"]`);
  if (!group) return;
  group.scrollIntoView({ block: "nearest", behavior: "smooth" });
  group.classList.remove("flash");
  void group.offsetWidth;
  group.classList.add("flash");
}

export function renderAccounts(body: HTMLElement, status: Status): void {
  // 先补查额度：refreshAccountUsage 会同步触发一次重绘。
  for (const account of status.accounts) {
    if (account.agent === "cursor" || !account.loggedIn || account.windows?.length || account.usageAt || account.usageError) continue;
    if (!isOpen() || status.blocked?.[account.agent] || Date.now() - (asked.get(account.id) ?? 0) < RETRY_MS) continue;
    asked.set(account.id, Date.now());
    refreshAccountUsage(account.id);
  }
  keyed(body, "accounts", () => [skeleton()]);
  const page = body.querySelector<HTMLElement>(".acct-page")!;
  const loggedIn = status.accounts.filter((account) => account.loggedIn).length;
  page.querySelector(".acct-count")!.textContent = status.accounts.length ? `${status.accounts.length} 个账号，${loggedIn} 个已登录` : "";

  const open = isOpen();
  const network = [open, status.phase, status.vm.running];
  keyed(page.querySelector<HTMLElement>(".acct-global")!, [...network, open ? "" : status.message], () => (open ? [] : [networkNotice(status)]));
  // 每个工具单独刷新，轮询不会打断其他分组上的操作。
  for (const agent of AGENTS) {
    const accounts = accountsOf(status, agent);
    const key = [
      accounts,
      accounts.map((account) => [busyCount(account.id), usageRefreshing.has(account.id)]),
      Math.floor(Date.now() / 60_000),
      network,
      usable(agent),
      status.blocked?.[agent],
      status.targets?.[agent]?.detail,
      status.vm.install?.[agent],
    ];
    keyed(page.querySelector<HTMLElement>(`[data-agent="${agent}"]`)!, key, () => toolGroup(status, agent));
  }
  renderQuotaCard(page.querySelector<HTMLElement>('[data-slot="limit"]')!, status);
  if (state.accountsFocus) {
    reveal(page, state.accountsFocus);
    state.accountsFocus = undefined;
  }
}
