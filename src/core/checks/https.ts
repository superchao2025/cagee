import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import type { Dialer } from "../gateway/upstream";

export interface FetchResult {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

export interface FetchOptions {
  dialer: Dialer;
  timeoutMs: number;
  maxBytes?: number;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** 只要状态和响应头，用于可能一直不结束的流式响应。 */
  headersOnly?: boolean;
}

/** 经指定上游拨号器发起请求；不读取环境代理，不跟随重定向，没有直连回退。 */
export async function fetchViaDialer(rawUrl: string, options: FetchOptions): Promise<FetchResult> {
  const url = new URL(rawUrl);
  const secure = url.protocol === "https:";
  const port = Number(url.port || (secure ? 443 : 80));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("请求超时")), options.timeoutMs);
  const onAbort = () => controller.abort(new Error("已取消"));
  options.signal?.addEventListener("abort", onAbort);
  if (options.signal?.aborted) onAbort();
  let socket: net.Socket | undefined;
  try {
    socket = await options.dialer({ host: url.hostname, port }, controller.signal);
    const raw = socket;
    const stream = secure ? tls.connect({ socket: raw, servername: url.hostname }) : raw;
    socket = stream;
    return await new Promise<FetchResult>((resolve, reject) => {
      const fail = (err: Error) => reject(err);
      controller.signal.addEventListener("abort", () => {
        stream.destroy();
        reject(controller.signal.reason as Error);
      });
      stream.on("error", fail);
      const request = http.request(
        {
          createConnection: () => stream,
          method: options.method ?? "GET",
          path: `${url.pathname}${url.search}`,
          headers: {
            Host: url.host,
            "User-Agent": "cagemate/0.1",
            Connection: "close",
            ...(options.body ? { "Content-Length": String(Buffer.byteLength(options.body)) } : {}),
            ...options.headers,
          },
        },
        (response) => {
          const { statusCode: status = 0, headers } = response;
          if (options.headersOnly) {
            resolve({ status, headers, body: "" });
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          const max = options.maxBytes ?? 128 * 1024;
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > max) {
              reject(new Error("响应过大"));
              stream.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => resolve({ status, headers, body: Buffer.concat(chunks).toString("utf8") }));
          response.on("error", fail);
        },
      );
      request.on("error", fail);
      request.end(options.body);
    });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    socket?.destroy();
  }
}
