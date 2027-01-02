// 设置页“网络”：上游网络和出口规则改完一起保存，端口映射立即生效。
import { ArrowRight, Building, Cable, Crosshair, Flag, Globe, Laptop, Lock, Map as MapIcon, MapPin, Network, Route, ShieldCheck, Waypoints } from "lucide";
import type { Config, ExitRule, UpstreamConfig } from "../core/config";
import type { Status } from "../core/daemon";
import { countries } from "./countries";
import { dropdown, h, keyed, toast } from "./dom";
import { lucide } from "./lucideIcon";
import { anchor, apply, button, card, chip, choiceCards, emptyLine, fold, frame, glyph, openFold, page, row, saveBar, section, segmented, slot, toggle } from "./settingsUi";
import { phaseName, putConfig, show, start, state } from "./store";

interface Draft {
  upstream: UpstreamConfig["mode"];
  url: string;
  bind: string;
  mode: ExitRule["mode"];
  scope: ExitRule["scope"];
  country: string;
  region: string;
  city: string;
}

/** 切到别的页再回来，没保存的修改还在。 */
let kept: { base: string; draft: Draft } | undefined;

const countryName = (code?: string): string => countries.find((item) => item.code === code)?.name ?? code ?? "";

const baseOf = (config: Config) => JSON.stringify([config.upstream, config.exitRule]);

function draftOf({ upstream, exitRule }: Config): Draft {
  return {
    upstream: upstream.mode,
    url: upstream.mode === "proxy" ? upstream.url : "",
    bind: upstream.mode === "system" ? (upstream.bindAddress ?? "") : "",
    mode: exitRule.mode,
    scope: exitRule.scope,
    country: exitRule.countryCode ?? "",
    region: exitRule.region ?? "",
    city: exitRule.city ?? "",
  };
}

/** 只比较当前选项下用得到的字段。 */
function effective(draft: Draft): unknown[] {
  const scoped = draft.scope !== "any";
  return [
    draft.upstream,
    draft.upstream === "proxy" ? draft.url.trim() : draft.upstream === "system" ? draft.bind.trim() : "",
    draft.mode,
    draft.scope,
    scoped ? draft.country : "",
    draft.scope === "region" || draft.scope === "city" ? draft.region.trim() : "",
    draft.scope === "city" ? draft.city.trim() : "",
  ];
}

function proxyError(raw: string): string {
  if (!raw) return "请填写代理地址";
  try {
    const url = new URL(raw);
    if (!["socks5:", "socks5h:", "http:"].includes(url.protocol)) return "只支持 socks5 和 http 代理";
    return url.hostname ? "" : "代理地址缺少主机";
  } catch {
    return "代理地址应形如 socks5://127.0.0.1:7890";
  }
}

const isIPv4 = (value: string) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(value) && value.split(".").every((part) => Number(part) <= 255);

function statusCard(status: Status): HTMLElement {
  const { exit, phase } = status;
  const open = status.gate.mode === "open";
  const place = exit ? [...new Set([countryName(exit.location.countryCode), exit.location.region, exit.location.city].filter(Boolean))].join(" · ") : "";
  const tone = open ? "ok" : phase === "blocked" ? "bad" : "";
  return card(
    row({
      icon: glyph(open ? ShieldCheck : Globe, tone),
      title: exit ? exit.ip : phaseName[phase],
      badges: [exit && h("span", { class: "set-state" }, h("span", { class: `dot ${open ? "on" : phase === "blocked" ? "err" : "warn"}` }), phaseName[phase])],
      desc: exit ? `当前出口${place ? ` · ${place}` : ""}` : status.message || "启动环境后显示当前出口",
      controls: [
        (phase === "stopped" || phase === "paused") && button(phase === "paused" ? "恢复网络" : "启动环境", () => start("/up"), { small: true, primary: true }),
        button("网络检查", () => show("network"), { small: true, icon: ArrowRight }),
      ],
    }),
  );
}

function form(config: Config): HTMLElement[] {
  const base = baseOf(config);
  const saved = draftOf(config);
  const rule = config.exitRule;
  let draft: Draft = kept?.base === base ? { ...kept.draft } : { ...saved };

  const input = (key: "url" | "bind" | "region" | "city", placeholder: string, maxLength = 200) => {
    const node = h("input", { class: "set-input", placeholder, value: draft[key], maxLength, spellcheck: false });
    node.addEventListener("input", () => {
      draft[key] = node.value;
      sync();
    });
    node.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) bar.submit();
    });
    return node;
  };
  const url = input("url", "socks5://127.0.0.1:7890");
  const bind = input("bind", "可选，例如 192.168.1.10");
  const region = input("region", "留空则自动绑定", 80);
  const city = input("city", "留空则自动绑定", 80);

  const upstream = choiceCards<Draft["upstream"]>(
    draft.upstream,
    [
      { value: "system", label: "本机网络", glyph: Laptop, desc: "直接使用这台 Mac 的网络" },
      { value: "proxy", label: "本机代理", glyph: Route, desc: "经指定的代理端口出网" },
      { value: "system-proxy", label: "系统代理", glyph: Waypoints, desc: "跟随 macOS 的代理设置" },
    ],
    (value) => {
      draft.upstream = value;
      sync();
      if (value === "proxy" && !url.value) url.focus();
    },
  );
  const urlRow = row({ icon: glyph(Network), title: "代理地址", desc: "支持 socks5 和 http", controls: [url], wide: true });
  const bindRow = row({ icon: glyph(Network), title: "绑定网卡 IP", desc: "指定从哪块网卡出网，一般留空", controls: [bind], wide: true });

  const mode = segmented<Draft["mode"]>(
    draft.mode,
    [
      { value: "dynamic", label: "动态 IP" },
      { value: "static", label: "固定 IP" },
    ],
    (value) => {
      draft.mode = value;
      sync();
    },
  );
  const modeDesc = h("div", { class: "set-desc" });
  const ipText = h("span", { class: "set-value", textContent: rule.ip || "下次检查通过时自动绑定" });
  const ipRow = row({ icon: glyph(Lock), title: "绑定的 IP", controls: [ipText] });

  const scope = segmented<Draft["scope"]>(
    draft.scope,
    [
      { value: "any", label: "不限" },
      { value: "country", label: "国家" },
      { value: "region", label: "州省" },
      { value: "city", label: "城市" },
    ],
    (value) => {
      draft.scope = value;
      // 刚开始限定范围时，先填上当前出口。
      const exit = state.status?.exit;
      if (value !== "any" && !draft.country && exit && countries.some((item) => item.code === exit.location.countryCode)) fill(exit.location);
      sync();
    },
  );
  // 固定 IP 时只有国家有用。原来存的州省或城市范围在用户改动前保留。
  const countryOnly = segmented<"any" | "country">(
    draft.scope === "any" ? "any" : "country",
    [
      { value: "any", label: "自动" },
      { value: "country", label: "指定国家" },
    ],
    (value) => {
      draft.scope = value;
      const exit = state.status?.exit;
      if (value !== "any" && !draft.country && exit && countries.some((item) => item.code === exit.location.countryCode)) fill(exit.location);
      sync();
    },
  );
  const scopeDesc = h("div", { class: "set-desc" });
  const scopeRow = row({ icon: h("span", { class: "set-glyph" }, lucide(MapPin)), title: "限定地区", desc: scopeDesc, controls: [scope.node, countryOnly.node], wide: true });
  const scopeTitle = scopeRow.querySelector(".set-title-text")!;

  const countryBox = h("div", { class: "set-select" });
  const paintCountry = () => {
    const select = dropdown(
      draft.country,
      [["", "请选择国家"], ...countries.map((item) => [item.code, item.name] as [string, string])],
      () => {
        draft.country = select.value;
        draft.region = region.value = "";
        draft.city = city.value = "";
        sync();
      },
      true,
    );
    countryBox.replaceChildren(select);
  };
  const fill = (location: { countryCode: string; region?: string; city?: string }) => {
    draft.country = location.countryCode;
    draft.region = region.value = location.region ?? "";
    draft.city = city.value = location.city ?? "";
    paintCountry();
  };
  paintCountry();
  const countryRow = row({ icon: glyph(Flag), title: "国家", controls: [countryBox], class: "set-place" });
  const regionRow = row({ icon: glyph(MapIcon), title: "州省", controls: [region], class: "set-place" });
  const cityRow = row({ icon: glyph(Building), title: "城市", controls: [city], class: "set-place" });

  const rebind = button(
    "按当前出口重新绑定",
    () => {
      const exit = state.status?.exit;
      if (bar.node.hidden) {
        rebind.disabled = true;
        const next = exit
          ? { ip: rule.mode === "static" ? exit.ip : "", countryCode: exit.location.countryCode, region: exit.location.region ?? "", city: exit.location.city ?? "" }
          : { ip: "", countryCode: "", region: "", city: "" };
        void putConfig({ exitRule: next })
          .then(() => toast(exit ? "已绑定当前出口，网络将重新检查" : "已清除绑定，下次检查通过时重新绑定"))
          .catch((err: Error) => toast(err.message))
          .finally(() => (rebind.disabled = false));
        return;
      }
      if (!exit) {
        toast("还没有检测到出口");
        return;
      }
      fill(exit.location);
      sync();
    },
    { small: true, icon: Crosshair },
  );
  rebind.title = "把已绑定的 IP 和地区换成当前出口";

  const bar = saveBar({
    hint: "保存后网络会重新检查",
    dirty: () => JSON.stringify(effective(draft)) !== JSON.stringify(effective(saved)),
    reset: () => {
      draft = { ...saved };
      url.value = draft.url;
      bind.value = draft.bind;
      region.value = draft.region;
      city.value = draft.city;
      upstream.set(draft.upstream);
      mode.set(draft.mode);
      paintCountry();
      sync();
    },
    save: async () => {
      const address = draft.url.trim();
      const bindAddress = draft.bind.trim();
      if (draft.upstream === "proxy" && proxyError(address)) {
        url.focus();
        throw new Error(proxyError(address));
      }
      if (draft.upstream === "system" && bindAddress && !isIPv4(bindAddress)) {
        openFold(upstreamCard, "bind");
        bind.focus();
        throw new Error("绑定网卡 IP 必须是 IPv4 地址");
      }
      const countryCode = draft.scope === "any" ? "" : draft.country;
      if (draft.scope !== "any" && !countryCode) throw new Error("请选择国家");
      const next: UpstreamConfig =
        draft.upstream === "proxy" ? { mode: "proxy", url: address } : draft.upstream === "system" ? { mode: "system", bindAddress: bindAddress || undefined } : { mode: "system-proxy" };
      await putConfig({
        upstream: next,
        exitRule: {
          mode: draft.mode,
          scope: draft.scope,
          ip: draft.mode === "static" ? (rule.ip ?? "") : "",
          countryCode,
          region: draft.scope === "region" || draft.scope === "city" ? draft.region.trim() : "",
          city: draft.scope === "city" ? draft.city.trim() : "",
        },
      });
      kept = undefined;
      toast("已保存，网络将重新检查");
    },
  });

  function sync(): void {
    upstreamCard.hidden = draft.upstream === "system-proxy";
    const only = draft.upstream === "proxy" ? urlRow : bindFold;
    if (upstreamCard.firstElementChild !== only) upstreamCard.replaceChildren(only);
    const fixed = draft.mode === "static";
    ipRow.hidden = !fixed;
    modeDesc.textContent = fixed ? "出口 IP 一变就阻断网络" : "允许出口 IP 变化";
    scope.set(draft.scope);
    countryOnly.set(draft.scope === "any" ? "any" : "country");
    scope.node.hidden = fixed;
    countryOnly.node.hidden = !fixed;
    scopeTitle.textContent = fixed ? "工具出口所在国家" : "限定地区";
    scopeDesc.textContent = fixed
      ? draft.scope === "any"
        ? rule.scope === "any" && rule.countryCode
          ? `各工具看到的出口要在已绑定的${countryName(rule.countryCode)}`
          : "各工具看到的出口要和当前出口在同一国家"
        : "各工具看到的出口要在指定的国家"
      : draft.scope === "any"
        ? "中国大陆以外的出口都可以"
        : "出口离开这个范围就阻断网络";
    countryRow.hidden = draft.scope === "any";
    regionRow.hidden = fixed || (draft.scope !== "region" && draft.scope !== "city");
    cityRow.hidden = fixed || draft.scope !== "city";
    rebind.hidden = !fixed && draft.scope === "any";
    const dirty = JSON.stringify(effective(draft)) !== JSON.stringify(effective(saved));
    rebind.lastElementChild!.textContent = dirty ? "填入当前出口" : "按当前出口重新绑定";
    kept = dirty ? { base, draft: { ...draft } } : undefined;
    bar.sync();
  }

  const bindFold = fold("bind", "高级选项", () => [bindRow], !!draft.bind);
  const upstreamCard = card();
  sync();
  return [
    anchor("upstream", section("上游网络", { info: "虚拟机的全部流量都先经过检查网关，再从这里选择的网络出去。" }, upstream.node, upstreamCard)),
    anchor(
      "rule",
      section(
        "出口规则",
        { info: "出口不符合规则时网络会被阻断。中国大陆出口始终禁止。州省和城市留空时，下次检查通过会自动绑定当时的出口。", actions: [rebind] },
        card(
          row({ icon: glyph(Globe), title: "出口 IP", desc: modeDesc, controls: [mode.node], wide: true }),
          ipRow,
          scopeRow,
          countryRow,
          regionRow,
          cityRow,
        ),
      ),
    ),
    bar.node,
  ];
}

function ports(status: Status): HTMLElement {
  const on = status.config.forwardPorts;
  const mapped = status.ports ?? [];
  return section(
    "端口映射",
    {},
    card(
      row({
        icon: glyph(Cable, on ? "on" : ""),
        title: "端口映射到本机",
        info: "虚拟机端口固定偏移 10000 后映射到本机回环地址；冲突则继续偏移。用本机浏览器打开这些地址时，页面引用的外部资源走本机网络，不经过检查网关。",
        desc: "在 Mac 上访问虚拟机里的服务，端口号加 10000",
        controls: [toggle("端口映射到本机", on, (next) => apply(() => putConfig({ forwardPorts: next })))],
      }),
      on &&
        status.vm.running &&
        (mapped.length
          ? h(
              "div",
              { class: "set-row sub set-ports" },
              ...mapped.map((item) => (item.state === "mapped" && item.host ? chip(`${item.guest} → ${item.host}`, "on") : chip(`${item.guest} 冲突`, "warn"))),
            )
          : emptyLine("虚拟机里暂时没有可映射的端口")),
    ),
  );
}

export function renderNetworkTab(body: HTMLElement, status: Status): void {
  const at = frame(body, "network", () =>
    page("网络", "虚拟机从哪里出网、允许什么样的出口，以及本机如何访问里面的服务", [], slot("status"), slot("form"), slot("ports"), slot("save")),
  );
  keyed(at("status"), [status.exit, status.phase, status.gate.mode, status.exit ? "" : status.message], () => [statusCard(status)]);
  keyed(at("form"), baseOf(status.config), () => {
    const parts = form(status.config);
    at("save").replaceChildren(parts.pop()!);
    return parts;
  });
  keyed(at("ports"), [status.config.forwardPorts, status.ports, status.vm.running], () => [ports(status)]);
}
