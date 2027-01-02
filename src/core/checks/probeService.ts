import http from "node:http";
import type net from "node:net";
import { PROBE_HOST, type Gate } from "../gateway/gate";
import type { Dialer } from "../gateway/upstream";
import { ExitProbeError, probeExitIp } from "./exitProbe";

const MAX_PER_SESSION = 32;

/** 浏览器诊断页：同步请求使结果在页面加载完成前写入 DOM，便于 headless --dump-dom 读取。 */
function page(network: boolean): string {
  return `<!doctype html><meta charset="utf-8"><body><script>
var out = {
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  offset: new Date().getTimezoneOffset(),
  language: navigator.language,
  platform: navigator.platform
};
${network ? "try { var r = new XMLHttpRequest(); r.open('GET', '/egress', false); r.send(); out.status = r.status; out.body = r.responseText; } catch (e) { out.status = 0; }" : ""}
document.body.textContent = 'CAGE:' + btoa(JSON.stringify(out)) + ':EGAC';
</script></body>`;
}

export function parseBrowserDump(dom: string): Record<string, unknown> {
  const match = /CAGE:([A-Za-z0-9+/=]+):EGAC/.exec(dom);
  if (!match) throw new Error("浏览器没有返回诊断结果");
  return JSON.parse(Buffer.from(match[1], "base64").toString("utf8")) as Record<string, unknown>;
}

export interface ProbeOptions {
  gate: Gate;
  dialer: () => Dialer;
  probe?: (dialer: Dialer) => Promise<string>;
}

/** 只能经网关在虚拟机内访问的诊断服务（http://198.18.0.254）。 */
export function createProbeService(options: ProbeOptions): http.Server {
  const { gate } = options;
  const sample = options.probe ?? ((dialer: Dialer) => probeExitIp(dialer));
  let sessionEpoch = -1;
  let used = 0;

  const send = (res: http.ServerResponse, status: number, body: string, type = "application/json") => {
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", Connection: "close" });
    res.end(body);
  };
  const json = (res: http.ServerResponse, status: number, value: unknown) => send(res, status, JSON.stringify(value));

  return http.createServer({ maxHeaderSize: 8192, requestTimeout: 30_000 }, (req, res) => {
    void (async () => {
      if (req.method !== "GET" || req.headers.host !== PROBE_HOST) return json(res, 404, { error: "not_found" });
      const url = req.url ?? "";
      if (url === "/") return send(res, 200, "Cagemate probe\n", "text/plain");
      if (url === "/browser-check") return send(res, 200, page(true), "text/html; charset=utf-8");
      if (url === "/browser-settings") return send(res, 200, page(false), "text/html; charset=utf-8");
      if (url !== "/egress" && url !== "/dns") return json(res, 404, { error: "not_found" });
      if (sessionEpoch !== gate.epoch) {
        sessionEpoch = gate.epoch;
        used = 0;
      }
      if (gate.mode === "checking" && ++used > MAX_PER_SESSION) return json(res, 429, { error: "too_many" });
      // 探测请求本身即“终端/浏览器能经网关取得出口”的证据。
      if (url === "/egress") {
        if (gate.fault) {
          gate.counters.faultTcp += 1;
          return json(res, 503, { error: "proxy_unavailable", reason: "fault", retryable: false });
        }
        gate.counters.probeTcp += 1;
        try {
          return json(res, 200, { ip: await sample(options.dialer()) });
        } catch (err) {
          const retryable = err instanceof ExitProbeError && err.transient;
          return json(res, 503, { error: "proxy_unavailable", reason: (err as Error).message, retryable });
        }
      }
      if (gate.fault) {
        gate.counters.faultDns += 1;
        return json(res, 503, { error: "dns_unavailable" });
      }
      gate.counters.probeDns += 1;
      try {
        // 经同一上游按域名建立连接，证明 DNS 由网关侧解析。
        const socket: net.Socket = await options.dialer()({ host: "example.com", port: 443 });
        socket.destroy();
        return json(res, 200, { ok: true });
      } catch {
        return json(res, 503, { error: "dns_unavailable" });
      }
    })().catch(() => res.destroy());
  });
}
