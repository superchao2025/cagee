// 底部状态栏：网络状态、出口、时区、延迟与网速，右侧是环境启停。
import { $, h, icon, keyed, menu, toast, type IconName } from "./dom";
import { act, phaseName, post, show, start, state } from "./store";

const regions = new Intl.DisplayNames(["en"], { type: "region" });

export function speed(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB/s`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB/s`;
  return `${Math.round(bytes)} B/s`;
}

const item = (name: IconName, text: string, tone = "") =>
  h("div", { class: `status-item ${tone}` }, icon(name), h("span", { textContent: text }));

function clock(timeZone: string): string {
  try {
    const day = new Intl.DateTimeFormat("zh-CN", { timeZone, weekday: "short" }).format();
    const time = new Intl.DateTimeFormat("zh-CN", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false }).format();
    return `${day} ${time}`;
  } catch {
    return "";
  }
}

export function renderStatusBar(): void {
  const { status, rate } = state;
  const phase = status?.phase;
  const open = status?.gate.mode === "open";
  const exit = status?.exit;
  const place = exit
    ? [exit.ip, exit.location.countryCode && regions.of(exit.location.countryCode), exit.location.city].filter(Boolean).join(" · ")
    : "";
  const zone = status ? `${status.config.timezone} · ${status.config.autoTimezone ? "自动" : "手动"}` : "";

  const ports = status?.ports ?? [];
  const mapped = ports.filter((entry) => entry.state === "mapped").length;
  const suspended = !!status?.gate.suspended.all;
  keyed($("status-items"), [phase, open, suspended, status?.message, place, zone], () => {
    const tone = suspended ? "warn" : open ? "ok" : phase === "blocked" ? "err" : "warn";
    const label = suspended ? "网络波动，已暂停" : open ? "外网已放行" : phase ? phaseName[phase] : "守护进程未连接";
    return [
      h(
        "button",
        { type: "button", class: `status-item ${tone}`, title: status?.message ?? "", onclick: () => show("network") },
        icon("shield"),
        h("span", { textContent: label }),
      ),
      place && item("pin", place),
      zone && item("clock", zone),
    ];
  });

  keyed($("status-ports"), [mapped, ports, status?.config.forwardPorts, status?.vm.running], () => [
    !!status?.vm.running &&
      status.config.forwardPorts &&
      h(
        "button",
        {
          type: "button",
          class: "status-item",
          title: "虚拟机服务映射到本机的端口，点击复制地址",
          onclick: (event) => {
            const anchor = event.currentTarget as HTMLElement;
            menu(
              anchor,
              ports.length
                ? ports.map((entry) => ({
                    label:
                      entry.state === "mapped" && entry.host != null ? `${entry.guest} → ${entry.host}` : `${entry.guest} → 冲突`,
                    action: () => {
                      if (entry.state !== "mapped" || entry.host == null) {
                        toast(`虚拟机端口 ${entry.guest} 未能映射到本机`);
                        return;
                      }
                      const url = `http://127.0.0.1:${entry.host}`;
                      void window.cage.files.copyText(url).then(
                        () => toast(`已复制 ${url}`),
                        (err: Error) => toast(err.message),
                      );
                    },
                  }))
                : [{ label: "当前没有映射", action: () => undefined }],
            );
          },
        },
        icon("ports"),
        h("span", { textContent: `端口 ${mapped}` }),
      ),
  ]);

  const latency = status?.latency;
  keyed($("status-traffic"), [latency, speed(rate.up), speed(rate.down)], () => [
    icon("pulse"),
    h("span", { textContent: latency == null ? "— ms" : `${latency} ms` }),
    h("span", { class: "rate", textContent: `↑ ${speed(rate.up)}` }),
    h("span", { class: "rate", textContent: `↓ ${speed(rate.down)}` }),
  ]);

  $("status-clock").textContent = status ? clock(status.config.timezone) : "";

  const running = !!phase && phase !== "stopped";
  keyed($("status-power"), [!!phase, running], () => [
    !!phase &&
      h(
        "button",
        {
          type: "button",
          class: "status-item",
          onclick: () => {
            if (!running) start("/up");
            else if (confirm("停止环境会关闭虚拟机并结束所有会话，确定？")) void act(() => post("/down"));
          },
        },
        icon("power"),
        h("span", { textContent: running ? "停止环境" : "启动环境" }),
      ),
  ]);
}
