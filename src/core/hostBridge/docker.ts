// Docker API 白名单代理：虚拟机能构建、运行和管理自己创建的容器；本机原有容器默认只能看，开启后可以操作。
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { BuildOutput } from "./buildTrace";
import { Connections, Reader } from "./common";
import {
  checkContainerCreate,
  checkExecCreate,
  checkExecStart,
  checkExistingMounts,
  checkMountsStillShared,
  checkNetworkAttach,
  checkNetworkCreate,
  checkVolumeCreate,
  CONTAINER_LABEL,
  Denied,
  elevated,
  IMAGE_LABEL,
  NETWORK_LABEL,
  VOLUME_LABEL,
  type Json,
  type PolicyHost,
} from "./dockerPolicy";

export interface DockerContext {
  /** 通道不可用时返回原因。 */
  blocked(): string | undefined;
  /** 本机 Docker 的 unix socket。 */
  socket(): string | undefined;
  shared(): string[];
  /** 是否允许操作本机原有容器。 */
  manage(): boolean;
}

const MAX_JSON_BYTES = 4 * 1024 * 1024;

export function findDockerSocket(home = os.homedir()): string | undefined {
  return [
    path.join(home, ".docker", "run", "docker.sock"),
    "/var/run/docker.sock",
    path.join(home, ".orbstack", "run", "docker.sock"),
    path.join(home, ".colima", "default", "docker.sock"),
    path.join(home, ".colima", "docker.sock"),
  ].find((file) => fs.existsSync(file));
}

interface Reply {
  status: number;
  data: unknown;
}

/** 代理自己向本机 Docker 发起的查询。 */
export function dockerApi(socketPath: string, method: string, route: string, body?: unknown): Promise<Reply> {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        method,
        path: route,
        headers: { host: "docker", ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}) },
        timeout: 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data: unknown = text;
          try {
            data = JSON.parse(text);
          } catch {
            // 保留原文。
          }
          resolve({ status: res.statusCode ?? 0, data });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("本机 Docker 响应超时")));
    req.on("error", reject);
    req.end(payload);
  });
}

const messageOf = (reply: Reply) => (reply.data as { message?: string } | undefined)?.message ?? `Docker 返回 ${reply.status}`;

const labelsOf = (value: unknown) => ((value ?? {}) as Record<string, string>);

const composeLabels = (value: unknown) =>
  Object.fromEntries(Object.entries(labelsOf(value)).filter(([key]) => key.startsWith("com.docker.compose.")));

const enc = (ref: string) => ref.split("/").map(encodeURIComponent).join("/");

async function inspect(socket: string, kind: "containers" | "networks" | "volumes" | "exec" | "images", ref: string): Promise<Json> {
  const suffix = kind === "containers" || kind === "exec" || kind === "images" ? "/json" : "";
  const reply = await dockerApi(socket, "GET", `/${kind}/${enc(ref)}${suffix}`);
  if (reply.status !== 200) throw new Denied(messageOf(reply), reply.status || 502);
  return reply.data as Json;
}

const containerOwned = (info: Json) => labelsOf((info.Config as Json | undefined)?.Labels)[CONTAINER_LABEL] === "1";

/** 虚拟机能完全操作的容器：自己创建的；开启操作本机原有容器后，还有不能借机提权的原有容器。 */
const operable = (info: Json, context: DockerContext) => containerOwned(info) || (context.manage() && !elevated(info, os.homedir()));

const refusal = (context: DockerContext) =>
  context.manage()
    ? "这是本机原有的容器，带特权配置或挂载了 Docker 套接字、家目录、密钥目录，虚拟机不能操作"
    : "这是本机原有的容器，虚拟机只能查看状态和日志；需要操作时请让用户在“设置 → 设备与 Docker”打开“操作本机原有容器”";

function policyHost(socket: string, context: DockerContext): PolicyHost {
  return {
    shared: context.shared,
    async ownsNetwork(ref) {
      const info = await inspect(socket, "networks", ref).catch(() => undefined);
      // 只放行桥接网络：按 ID 引用 host 网络也要拦住。
      return labelsOf(info?.Labels)[NETWORK_LABEL] === "1" || (context.manage() && info?.Driver === "bridge");
    },
    async ownedContainer(ref) {
      const info = await inspect(socket, "containers", ref).catch(() => undefined);
      return info && operable(info, context) ? String(info.Id) : undefined;
    },
    async claimVolume(name) {
      const reply = await dockerApi(socket, "GET", `/volumes/${enc(name)}`);
      if (reply.status === 404) {
        const created = await dockerApi(socket, "POST", "/volumes/create", { Name: name, Labels: { [VOLUME_LABEL]: "1" } });
        if (created.status >= 300) throw new Denied(messageOf(created), created.status);
        return;
      }
      if (reply.status !== 200) throw new Denied(messageOf(reply), reply.status);
      if (labelsOf((reply.data as Json).Labels)[VOLUME_LABEL] === "1") return;
      // 本机原有的卷；带 device 参数的卷实际是本机目录，不放行。
      if (context.manage() && !labelsOf((reply.data as Json).Options).device) return;
      // 匿名卷：只有已经挂在虚拟机自己的容器上才能复用。
      const filters = encodeURIComponent(JSON.stringify({ volume: [name], label: [`${CONTAINER_LABEL}=1`] }));
      const users = await dockerApi(socket, "GET", `/containers/json?all=1&filters=${filters}`);
      if (users.status === 200 && (users.data as unknown[]).length > 0) return;
      throw new Denied(`卷 ${name} 不是虚拟机创建的，不能挂载`);
    },
  };
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_JSON_BYTES) throw new Denied("请求体过大", 413);
    chunks.push(chunk as Buffer);
  }
  return parseJson(Buffer.concat(chunks));
}

function parseJson(data: Buffer): unknown {
  if (data.length === 0) return {};
  try {
    return JSON.parse(data.toString("utf8"));
  } catch {
    throw new Denied("请求体不是合法的 JSON", 400);
  }
}

/** 只保留列出的查询参数，重新编码后转发。 */
function query(search: URLSearchParams, allowed: readonly string[]): URLSearchParams {
  const out = new URLSearchParams();
  for (const [key, value] of search) {
    if (!allowed.includes(key)) {
      if (["", "0", "false", "null", "[]", "{}"].includes(value)) continue;
      throw new Denied(`cagee 不允许的参数：${key}`);
    }
    if (out.has(key) && key !== "t") throw new Denied(`参数重复：${key}`, 400);
    out.append(key, value);
  }
  return out;
}

const BUILD_PARAMS = [
  "t", "dockerfile", "q", "nocache", "pull", "rm", "forcerm", "buildargs", "labels", "target", "platform",
  "version", "cachefrom", "shmsize", "memory", "memswap", "cpushares", "cpusetcpus", "cpusetmems",
  "cpuperiod", "cpuquota", "networkmode", "extrahosts", "ulimits",
];

function buildQuery(search: URLSearchParams): URLSearchParams {
  const out = query(search, BUILD_PARAMS);
  if (!["", "default", "bridge", "none"].includes(out.get("networkmode") ?? "")) throw new Denied("构建只能用默认网络");
  let labels: Record<string, string> = {};
  const raw = out.get("labels");
  if (raw && raw !== "null") labels = parseJson(Buffer.from(raw)) as Record<string, string>;
  out.set("labels", JSON.stringify({ ...labels, [IMAGE_LABEL]: "1" }));
  out.set("version", "2");
  return out;
}

interface Plan {
  path: string;
  search: URLSearchParams;
  /** 已校验、重新序列化的请求体。 */
  json?: unknown;
  /** 原样转发请求体（仅 tar 内容）。 */
  stream?: boolean;
  /** 整体读取响应后改写。 */
  rewrite?: (data: unknown) => unknown;
  /** 逐段改写响应。 */
  transform?: () => (chunk: string) => string;
  headers?: Record<string, string>;
}

const NONE: string[] = [];

/** 决定请求是否放行以及如何改写。 */
async function plan(
  method: string,
  route: string,
  search: URLSearchParams,
  body: () => Promise<unknown>,
  socket: string,
  context: DockerContext,
): Promise<Plan> {
  const host = policyHost(socket, context);
  const pass = (allowed: readonly string[] = NONE, extra: Partial<Plan> = {}): Plan => ({
    path: route,
    search: query(search, allowed),
    ...extra,
  });
  const is = (verb: string, pattern: RegExp) => (method === verb ? pattern.exec(route) : null);
  let match: RegExpExecArray | null;

  if ((method === "GET" || method === "HEAD") && route === "/_ping") {
    // 让客户端使用经典构建接口；BuildKit 的会话通道无法逐项检查。
    return pass(NONE, { headers: { "builder-version": "1" } });
  }
  if (is("GET", /^\/version$/)) return pass();
  if (is("GET", /^\/info$/)) {
    return pass(NONE, {
      rewrite: (data) => {
        const info = { ...(data as Json) };
        for (const key of ["HttpProxy", "HttpsProxy", "NoProxy"]) delete info[key];
        return info;
      },
    });
  }
  if (is("GET", /^\/events$/)) {
    return pass(["since", "until", "filters"], {
      transform: () => {
        let rest = "";
        return (chunk) => {
          const lines = (rest + chunk).split("\n");
          rest = lines.pop() ?? "";
          return lines.filter((line) => visibleEvent(line, context.manage())).map((line) => `${line}\n`).join("");
        };
      },
    });
  }

  // 容器
  if (is("GET", /^\/containers\/json$/)) {
    return pass(["all", "limit", "size", "filters"], {
      rewrite: (data) =>
        (data as Json[]).map((item) =>
          labelsOf(item.Labels)[CONTAINER_LABEL] === "1" || context.manage()
            ? item
            : { ...item, Command: "", Labels: composeLabels(item.Labels), Mounts: [] },
        ),
    });
  }
  if (is("POST", /^\/containers\/create$/)) {
    const checked = await checkContainerCreate(await body(), host);
    return pass(["name", "platform"], { json: checked });
  }
  if ((match = /^\/containers\/([^/]+)(\/[a-z]+)?$/.exec(route))) {
    const info = await inspect(socket, "containers", match[1]!);
    const action = match[2] ?? "";
    const owned = containerOwned(info);
    const full = operable(info, context);
    const id = String(info.Id);
    const target = (allowed: readonly string[] = NONE, extra: Partial<Plan> = {}): Plan => ({
      path: `/containers/${id}${action}`,
      search: query(search, allowed),
      ...extra,
    });
    if (method === "GET" && action === "/json") return target(["size"], full ? {} : { rewrite: (data) => safeInspect(data as Json) });
    if (method === "GET" && action === "/logs") {
      return target(["follow", "stdout", "stderr", "since", "until", "timestamps", "tail", ...(full ? ["details"] : [])]);
    }
    if (method === "GET" && action === "/stats") return target(["stream", "one-shot"]);
    if (!full) throw new Denied(refusal(context));
    if (method === "GET" && action === "/top") return target(["ps_args"]);
    if (method === "GET" && (action === "/changes" || action === "/export")) return target();
    if ((method === "GET" || method === "HEAD") && action === "/archive") return target(["path"]);
    if (method === "PUT" && action === "/archive") return target(["path", "noOverwriteDirNonDir", "copyUIDGID"], { stream: true });
    // 原有容器不连带删卷，数据要能找回来。
    if (method === "DELETE" && !action) return target(owned ? ["v", "force"] : ["force"]);
    if (method === "POST") {
      if (action === "/start" || action === "/restart") {
        (owned ? checkMountsStillShared : checkExistingMounts)(info, context.shared());
        return target(["detachKeys", "t", "signal"]);
      }
      if (action === "/stop") return target(["t", "signal"]);
      if (action === "/kill") return target(["signal"]);
      if (action === "/pause" || action === "/unpause") return target();
      if (action === "/wait") return target(["condition"]);
      if (action === "/resize") return target(["h", "w"]);
      if (action === "/rename") return target(["name"]);
      if (action === "/attach") return target(["logs", "stream", "stdin", "stdout", "stderr", "detachKeys"]);
      if (action === "/exec") return target(NONE, { json: checkExecCreate(await body()) });
    }
    throw new Denied(`cagee 不允许这个容器操作：${method} ${action || "(删除)"}`);
  }

  // exec
  if ((match = /^\/exec\/([0-9a-f]+)\/(start|resize|json)$/.exec(route))) {
    const exec = await inspect(socket, "exec", match[1]!);
    if (!(await host.ownedContainer(String(exec.ContainerID)))) throw new Denied(refusal(context));
    if (method === "GET" && match[2] === "json") return pass();
    if (method === "POST" && match[2] === "resize") return pass(["h", "w"]);
    if (method === "POST" && match[2] === "start") return pass(NONE, { json: checkExecStart(await body()) });
  }

  // 镜像
  if (is("GET", /^\/images\/json$/)) return pass(["all", "filters", "digests", "shared-size", "manifests"]);
  if (is("POST", /^\/images\/create$/)) {
    if (!search.get("fromImage") || search.get("fromSrc")) throw new Denied("只能拉取镜像，不能导入");
    return pass(["fromImage", "tag", "platform"]);
  }
  if ((match = is("GET", /^\/images\/(.+)\/json$/))) {
    return pass(["manifests"], { rewrite: (data) => safeImage(data as Json) });
  }
  if ((match = /^\/images\/(.+)\/(history|tag)$/.exec(route))) {
    const info = await inspect(socket, "images", match[1]!);
    if (labelsOf((info.Config as Json | undefined)?.Labels)[IMAGE_LABEL] !== "1") throw new Denied("这个镜像不是虚拟机构建的");
    if (method === "GET" && match[2] === "history") return pass(["platform"]);
    if (method === "POST" && match[2] === "tag") return pass(["repo", "tag"]);
  }
  if (is("GET", /^\/distribution\/(.+)\/json$/)) return pass();
  if (is("POST", /^\/build$/)) {
    const quiet = search.get("q") === "1" || search.get("q") === "true";
    return {
      path: route,
      search: buildQuery(search),
      stream: true,
      transform: () => {
        const output = new BuildOutput(quiet);
        return (chunk) => output.push(chunk);
      },
    };
  }

  // 卷
  if (is("GET", /^\/volumes$/)) return pass(["filters"]);
  if (is("POST", /^\/volumes\/create$/)) return pass(NONE, { json: checkVolumeCreate(await body()) });
  if ((match = /^\/volumes\/([^/]+)$/.exec(route))) {
    if (method === "GET") return pass();
    if (method === "DELETE") {
      const info = await inspect(socket, "volumes", match[1]!);
      if (labelsOf(info.Labels)[VOLUME_LABEL] !== "1") throw new Denied("只能删除虚拟机创建的卷");
      return pass(["force"]);
    }
  }

  // 网络
  if (is("GET", /^\/networks$/)) return pass(["filters"]);
  if (is("POST", /^\/networks\/create$/)) return pass(NONE, { json: checkNetworkCreate(await body()) });
  if ((match = /^\/networks\/([^/]+)(\/connect|\/disconnect)?$/.exec(route))) {
    const action = match[2] ?? "";
    if (method === "GET" && !action) return pass(["verbose", "scope"]);
    if (!(await host.ownsNetwork(match[1]!))) throw new Denied("只能操作虚拟机创建的网络");
    if (method === "DELETE" && !action) return pass();
    if (method === "POST" && action) {
      const checked = checkNetworkAttach(await body());
      const id = await host.ownedContainer(String(checked.Container));
      if (!id) throw new Denied(refusal(context));
      return pass(NONE, { json: { ...checked, Container: id } });
    }
  }

  throw new Denied(`cagee 不允许这个 Docker 操作：${method} ${route}`);
}

function visibleEvent(line: string, manage: boolean): boolean {
  try {
    const event = JSON.parse(line) as { Type?: string; Actor?: { Attributes?: Record<string, string> } };
    if (event.Type === "image") return true;
    return event.Type === "container" && (manage || event.Actor?.Attributes?.[CONTAINER_LABEL] === "1");
  } catch {
    return false;
  }
}

/** 本机原有容器的详情去掉环境变量、命令和挂载路径。 */
function safeInspect(info: Json): Json {
  const config = (info.Config ?? {}) as Json;
  const state = { ...((info.State ?? {}) as Json) };
  if (state.Health) state.Health = { Status: (state.Health as Json).Status };
  const host = (info.HostConfig ?? {}) as Json;
  return {
    Id: info.Id,
    Name: info.Name,
    Created: info.Created,
    Image: info.Image,
    Platform: info.Platform,
    RestartCount: info.RestartCount,
    State: state,
    Config: { Image: config.Image, Hostname: config.Hostname, Tty: config.Tty, ExposedPorts: config.ExposedPorts, Labels: composeLabels(config.Labels) },
    HostConfig: { NetworkMode: host.NetworkMode, RestartPolicy: host.RestartPolicy, PortBindings: host.PortBindings },
    NetworkSettings: info.NetworkSettings,
    Mounts: [],
  };
}

function safeImage(info: Json): Json {
  if (labelsOf((info.Config as Json | undefined)?.Labels)[IMAGE_LABEL] === "1") return info;
  const strip = (value: unknown) => (value ? { ...(value as Json), Env: [] } : value);
  return { ...info, Config: strip(info.Config), ContainerConfig: strip(info.ContainerConfig) };
}

interface Target {
  method: string;
  route: string;
  prefix: string;
  search: URLSearchParams;
}

function parseTarget(method: string, url: string): Target {
  const at = url.indexOf("?");
  const rawPath = at < 0 ? url : url.slice(0, at);
  if (!/^\/[A-Za-z0-9_.:@/+-]*$/.test(rawPath) || rawPath.includes("//") || rawPath.split("/").some((part) => part === ".." || part === ".")) {
    throw new Denied("请求路径无效", 400);
  }
  const prefix = /^\/v\d+\.\d+(?=\/)/.exec(rawPath)?.[0] ?? "";
  return { method, prefix, route: rawPath.slice(prefix.length), search: new URLSearchParams(at < 0 ? "" : url.slice(at + 1)) };
}

function upstreamPath(target: Target, planned: Plan): string {
  const search = planned.search.toString();
  const route = planned.path.split("/").map((part) => encodeURIComponent(part).replaceAll("%3A", ":").replaceAll("%40", "@")).join("/");
  return `${target.prefix}${route}${search ? `?${search}` : ""}`;
}

function ready(context: DockerContext): string {
  const blocked = context.blocked();
  if (blocked) throw new Denied(blocked);
  const socket = context.socket();
  if (!socket) throw new Denied("本机 Docker 没有运行（找不到 docker.sock）", 502);
  return socket;
}

function errorBody(err: unknown): { status: number; body: string } {
  const status = err instanceof Denied ? err.status : 502;
  const message = err instanceof Denied ? err.message : `cagee Docker 通道出错：${(err as Error).message}`;
  return { status, body: JSON.stringify({ message }) };
}

const PASS_HEADERS = ["x-registry-auth", "x-registry-config", "user-agent"];

function passHeaders(req: http.IncomingMessage): Record<string, string | string[]> {
  return Object.fromEntries(PASS_HEADERS.flatMap((name) => (req.headers[name] ? [[name, req.headers[name]!]] : [])));
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, context: DockerContext): Promise<void> {
  const socket = ready(context);
  const target = parseTarget(req.method ?? "GET", req.url ?? "/");
  const planned = await plan(target.method, target.route, target.search, () => readBody(req), socket, context);

  const headers: Record<string, string | string[] | number> = { host: "docker", ...passHeaders(req) };
  let payload: Buffer | undefined;
  if (planned.json !== undefined) {
    payload = Buffer.from(JSON.stringify(planned.json));
    headers["content-type"] = "application/json";
    headers["content-length"] = payload.length;
  } else if (planned.stream) {
    // 只按 tar 转发：表单类型会让 dockerd 从请求体里解析出额外参数。
    headers["content-type"] = "application/x-tar";
    if (req.headers["content-length"]) headers["content-length"] = req.headers["content-length"];
    else headers["transfer-encoding"] = "chunked";
  } else if (target.method === "POST" || target.method === "PUT") {
    headers["content-length"] = 0;
  }

  const upstream = http.request({ socketPath: socket, method: target.method, path: upstreamPath(target, planned), headers, agent: false });
  res.on("close", () => upstream.destroy());
  upstream.on("error", (err) => {
    if (!res.headersSent) sendError(res, err);
    else res.destroy();
  });
  upstream.on("response", (reply) => {
    const status = reply.statusCode ?? 502;
    const out = { ...reply.headers, ...planned.headers };
    delete out.connection;
    delete out["keep-alive"];
    delete out["transfer-encoding"];
    reply.on("error", () => res.destroy());

    if (planned.rewrite && status === 200) {
      const chunks: Buffer[] = [];
      reply.on("data", (chunk: Buffer) => chunks.push(chunk));
      reply.on("end", () => {
        try {
          const data = Buffer.from(JSON.stringify(planned.rewrite!(JSON.parse(Buffer.concat(chunks).toString("utf8")))));
          res.writeHead(status, { ...out, "content-type": "application/json", "content-length": data.length });
          res.end(data);
        } catch (err) {
          sendError(res, err);
        }
      });
      return;
    }
    if (planned.transform && status === 200) {
      delete out["content-length"];
      res.writeHead(status, out);
      res.flushHeaders();
      const transform = planned.transform();
      reply.setEncoding("utf8");
      reply.on("data", (chunk: string) => {
        try {
          const text = transform(chunk);
          if (text && !res.write(text)) {
            reply.pause();
            res.once("drain", () => reply.resume());
          }
        } catch {
          res.destroy();
        }
      });
      reply.on("end", () => res.end(transform("\n")));
      return;
    }
    res.writeHead(status, out);
    // docker run 先等 /wait 的响应头再启动容器，必须立即发出。
    res.flushHeaders();
    reply.pipe(res);
  });

  if (planned.stream) req.pipe(upstream);
  else {
    req.resume();
    upstream.end(payload);
  }
}

function sendError(res: http.ServerResponse, err: unknown): void {
  const { status, body } = errorBody(err);
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close" });
  res.end(body);
}

async function readHeader(reader: Reader): Promise<string> {
  let text = "";
  while (!text.endsWith("\r\n\r\n")) {
    text += (await reader.read(1)).toString("latin1");
    if (text.length > 64 * 1024) throw new Error("响应头过长");
  }
  return text;
}

/** attach 与 exec start 需要接管连接做双向传输。 */
async function upgrade(req: http.IncomingMessage, client: net.Socket, head: Buffer, context: DockerContext): Promise<void> {
  const socket = ready(context);
  const target = parseTarget(req.method ?? "GET", req.url ?? "/");
  if (target.method !== "POST" || !/^\/(containers\/[^/]+\/attach|exec\/[0-9a-f]+\/start)$/.test(target.route)) {
    throw new Denied(`cagee 不允许这个 Docker 操作：${target.route}`);
  }
  const length = Number(req.headers["content-length"] ?? 0);
  if (req.headers["transfer-encoding"] || !Number.isInteger(length) || length < 0 || length > MAX_JSON_BYTES) {
    throw new Denied("请求体格式错误", 400);
  }
  const reader = new Reader(client);
  let body = head.subarray(0, length);
  let early = head.subarray(length);
  if (body.length < length) {
    body = Buffer.concat([body, await reader.read(length - body.length)]);
  }
  const planned = await plan(target.method, target.route, target.search, async () => parseJson(body), socket, context);
  const payload = planned.json === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(planned.json));

  const upstream = net.connect({ path: socket, allowHalfOpen: true });
  upstream.on("error", () => client.destroy());
  client.once("close", () => upstream.destroy());
  upstream.write(
    `POST ${upstreamPath(target, planned)} HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\n\r\n`,
  );
  upstream.write(payload);

  const replies = new Reader(upstream);
  const header = await readHeader(replies);
  const hijacked = /^HTTP\/1\.1 101 /.test(header) || (/^HTTP\/1\.1 200 /.test(header) && /content-type:\s*application\/vnd\.docker\./i.test(header));
  client.write(header);
  const first = replies.release();
  if (first.length) client.write(first);
  upstream.pipe(client);
  early = Buffer.concat([early, reader.release()]);
  if (!hijacked) {
    // 连接没有被接管时，客户端后续数据会被当成新请求，绝不能转发。
    upstream.end();
    client.resume();
    return;
  }
  if (early.length) upstream.write(early);
  client.pipe(upstream);
  if (client.readableEnded) upstream.end();
}

export function createDockerProxy(context: DockerContext, connections: Connections): http.Server {
  const server = http.createServer({ requestTimeout: 0 }, (req, res) => {
    void handle(req, res, context).catch((err) => {
      req.resume();
      sendError(res, err);
    });
  });
  server.on("upgrade", (req, stream, head) => {
    const client = stream as net.Socket;
    client.on("error", () => client.destroy());
    void upgrade(req, client, head, context).catch((err) => {
      const { status, body } = errorBody(err);
      if (!client.writable) return;
      client.end(
        `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? "Error"}\r\nContent-Type: application/json\r\n` +
          `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      client.resume();
    });
  });
  server.on("connection", (socket) => connections.track(socket));
  return server;
}

export interface ContainerSummary {
  name: string;
  image: string;
  state: string;
  /** 映射到本机的 TCP 端口。 */
  ports: number[];
  owned: boolean;
}

export async function listContainers(socketPath: string): Promise<ContainerSummary[]> {
  const reply = await dockerApi(socketPath, "GET", "/containers/json?all=1");
  if (reply.status !== 200) throw new Error(messageOf(reply));
  return (reply.data as Json[])
    .map((item) => {
      const ports = ((item.Ports ?? []) as { Type?: string; PublicPort?: number }[])
        .filter((port) => port.Type === "tcp" && port.PublicPort)
        .map((port) => port.PublicPort!);
      return {
        name: String((item.Names as string[] | undefined)?.[0] ?? item.Id).replace(/^\//, ""),
        image: String(item.Image ?? ""),
        state: String(item.State ?? ""),
        ports: [...new Set(ports)].sort((a, b) => a - b),
        owned: labelsOf(item.Labels)[CONTAINER_LABEL] === "1",
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
