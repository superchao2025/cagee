// 远程 MCP 服务的 OAuth 2.0 登录。令牌只保存在宿主数据库，虚拟机看不到。
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import { fetchViaDialer, type FetchResult } from "./checks/https";
import { readDocument, transaction, writeDocument } from "./db";
import type { Dialer } from "./gateway/upstream";
import type { McpServer } from "./mcp";

export const MCP_OAUTH_DOCUMENT = "mcp-oauth";

const REQUEST_MS = 20_000;
const LOGIN_TIMEOUT_MS = 5 * 60_000;
/** 令牌到期前这么久就先刷新。 */
const REFRESH_MARGIN_MS = 60_000;

interface OAuthToken {
  /** 登录时的服务地址；地址变了令牌作废。 */
  url: string;
  clientId: string;
  clientSecret: string;
  basicAuth: boolean;
  tokenEndpoint: string;
  resource: string;
  accessToken: string;
  refreshToken: string;
  /** 0 表示服务没有给出有效期。 */
  expiresAt: number;
}

type OAuthStore = Record<string, OAuthToken>;

interface Endpoints {
  authorization: string;
  token: string;
  registration: string;
  resource: string;
  scope: string;
}

interface Client {
  clientId: string;
  clientSecret: string;
  basicAuth: boolean;
}

interface Grant {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

interface Flow {
  server: http.Server;
  timer: NodeJS.Timeout;
}

export interface McpOauthHost {
  /** 出站请求用的拨号器。 */
  dialer: Dialer;
  servers(): McpServer[];
  /** 登录状态变化。 */
  changed(): void;
  log(message: string): void;
}

/** 授权服务器明确拒绝：凭据已经失效，和网络故障分开处理。 */
class OAuthRejected extends Error {}

const load = (): OAuthStore => readDocument<OAuthStore>(MCP_OAUTH_DOCUMENT, {});

/** change 返回 false 表示没有改动。 */
function update(change: (store: OAuthStore) => boolean): boolean {
  return transaction(() => {
    const store = load();
    if (!change(store)) return false;
    writeDocument(MCP_OAUTH_DOCUMENT, store);
    return true;
  });
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const data = JSON.parse(text) as unknown;
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function requireHttps(value: unknown, label: string): string {
  let url: URL;
  try {
    url = new URL(str(value));
  } catch {
    throw new Error(`授权服务器没有给出有效的${label}`);
  }
  if (url.protocol !== "https:") throw new Error(`${label}必须使用 https`);
  return url.href;
}

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

function page(response: http.ServerResponse, status: number, message: string): void {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", connection: "close" });
  response.end(`<!doctype html><meta charset="utf-8"><title>Cagemate</title><p style="font:16px system-ui;margin:48px">${escapeHtml(message)}</p>`);
}

export class McpOauth {
  private readonly flows = new Map<string, Flow>();
  private readonly refreshing = new Map<string, Promise<string>>();

  constructor(private readonly host: McpOauthHost) {}

  authorized(server: McpServer): boolean {
    if (server.auth !== "oauth") return false;
    const token = load()[server.name];
    return !!token && token.url === server.url && !!(token.accessToken || token.refreshToken);
  }

  forget(name: string): void {
    this.cancel(name);
    if (update((store) => name in store && delete store[name])) this.host.changed();
  }

  /** 删掉服务已不存在、改了地址或改了认证方式的令牌。 */
  prune(servers: readonly McpServer[]): void {
    const urls = new Map(servers.filter((server) => server.auth === "oauth").map((server) => [server.name, server.url]));
    for (const name of this.flows.keys()) if (!urls.has(name)) this.cancel(name);
    update((store) => {
      const stale = Object.keys(store).filter((name) => urls.get(name) !== store[name]!.url);
      for (const name of stale) delete store[name];
      return stale.length > 0;
    });
  }

  /** 当前可用的访问令牌；没登录时返回空串。 */
  async accessToken(server: McpServer): Promise<string> {
    const token = load()[server.name];
    if (!token || token.url !== server.url) return "";
    const expiring = token.expiresAt > 0 && Date.now() > token.expiresAt - REFRESH_MARGIN_MS;
    if (expiring && token.refreshToken) return this.refresh(server, token.accessToken);
    return token.accessToken;
  }

  /** stale 是已经不能用的令牌。别的请求刚换过就直接用新的，同一服务同时只刷新一次。 */
  refresh(server: McpServer, stale: string): Promise<string> {
    const running = this.refreshing.get(server.name);
    if (running) return running;
    const token = load()[server.name];
    if (!token || token.url !== server.url) return Promise.resolve("");
    if (token.accessToken !== stale) return Promise.resolve(token.accessToken);
    const job = this.renew(server.name, token).finally(() => this.refreshing.delete(server.name));
    this.refreshing.set(server.name, job);
    return job;
  }

  /** 发起登录，返回要在本机浏览器里打开的授权地址。 */
  async authorize(server: McpServer): Promise<string> {
    this.cancel(server.name);
    const endpoints = await this.discover(server);
    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(48).toString("base64url");
    let redirectUri = "";
    let client: Client | undefined;

    const callback = http.createServer((request, response) => {
      const url = new URL(request.url ?? "/", redirectUri);
      if (url.pathname !== "/callback") return page(response, 404, "页面不存在");
      // 对不上的请求不结束登录流程，免得别的页面打断它。
      if (url.searchParams.get("state") !== state || !client) return page(response, 400, "登录请求已失效");
      const flow = this.flows.get(server.name);
      if (flow?.server !== callback) return page(response, 400, "登录请求已失效");
      this.flows.delete(server.name);
      clearTimeout(flow.timer);
      void this.finish(server, endpoints, client, { code: url.searchParams.get("code") ?? "", verifier, redirectUri }, url.searchParams)
        .then(() => page(response, 200, `${server.name} 登录成功，可以关闭此页面。`))
        .catch((err: Error) => {
          this.host.log(`MCP ${server.name} 登录失败：${err.message}`);
          page(response, 400, `登录失败：${err.message}`);
        })
        .finally(() => callback.close());
    });

    await new Promise<void>((resolve, reject) => {
      callback.once("error", reject);
      callback.listen(0, "127.0.0.1", resolve);
    });
    try {
      redirectUri = `http://127.0.0.1:${(callback.address() as { port: number }).port}/callback`;
      client = await this.register(endpoints, redirectUri);
    } catch (err) {
      callback.close();
      throw err;
    }
    // 登录期间可能又点了一次，旧的回调作废。
    this.cancel(server.name);
    const timer = setTimeout(() => this.cancel(server.name), LOGIN_TIMEOUT_MS);
    timer.unref();
    this.flows.set(server.name, { server: callback, timer });

    const url = new URL(endpoints.authorization);
    const params: Record<string, string> = {
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: redirectUri,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: endpoints.resource,
      ...(endpoints.scope ? { scope: endpoints.scope } : {}),
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url.href;
  }

  close(): void {
    for (const name of [...this.flows.keys()]) this.cancel(name);
  }

  private cancel(name: string): void {
    const flow = this.flows.get(name);
    if (!flow) return;
    this.flows.delete(name);
    clearTimeout(flow.timer);
    flow.server.close();
    flow.server.closeAllConnections();
  }

  private async finish(
    server: McpServer,
    endpoints: Endpoints,
    client: Client,
    exchange: { code: string; verifier: string; redirectUri: string },
    query: URLSearchParams,
  ): Promise<void> {
    const error = query.get("error");
    if (error) throw new Error(query.get("error_description") || error);
    if (!exchange.code) throw new Error("授权服务器没有返回授权码");
    const grant = await this.token(endpoints.token, client, {
      grant_type: "authorization_code",
      code: exchange.code,
      redirect_uri: exchange.redirectUri,
      code_verifier: exchange.verifier,
      resource: endpoints.resource,
    });
    const current = this.host.servers().find((item) => item.name === server.name);
    if (!current || current.auth !== "oauth" || current.url !== server.url) throw new Error("服务配置已经改过，请重新登录");
    update((store) => {
      store[server.name] = { url: server.url, ...client, tokenEndpoint: endpoints.token, resource: endpoints.resource, ...grant };
      return true;
    });
    this.host.log(`MCP ${server.name} 已登录`);
    this.host.changed();
  }

  private async renew(name: string, token: OAuthToken): Promise<string> {
    // 期间重新登录或删除过就不覆盖。
    const unchanged = (store: OAuthStore) => store[name]?.accessToken === token.accessToken;
    const logout = (reason: string) => {
      if (update((store) => unchanged(store) && delete store[name])) {
        this.host.log(`MCP ${name} 需要重新登录：${reason}`);
        this.host.changed();
      }
      return "";
    };
    if (!token.refreshToken) return logout("访问令牌已失效");
    let grant: Grant;
    try {
      grant = await this.token(token.tokenEndpoint, token, {
        grant_type: "refresh_token",
        refresh_token: token.refreshToken,
        resource: token.resource,
      });
    } catch (err) {
      if (err instanceof OAuthRejected) return logout(err.message);
      throw err;
    }
    // 轮换后的刷新令牌只能用一次，立即落库。
    update((store) => {
      if (!unchanged(store)) return false;
      store[name] = { ...token, ...grant, refreshToken: grant.refreshToken || token.refreshToken };
      return true;
    });
    return grant.accessToken;
  }

  private request(url: string, options: { method?: string; headers?: Record<string, string>; body?: string; headersOnly?: boolean } = {}): Promise<FetchResult> {
    return fetchViaDialer(url, { dialer: this.host.dialer, timeoutMs: REQUEST_MS, ...options });
  }

  private async metadata(candidates: string[]): Promise<Record<string, unknown> | undefined> {
    for (const url of new Set(candidates.filter(Boolean))) {
      if (!url.startsWith("https://")) continue;
      const result = await this.request(url, { headers: { accept: "application/json" } });
      const data = result.status === 200 ? parseObject(result.body) : undefined;
      if (data) return data;
    }
    return undefined;
  }

  /** 按 RFC 9728 和 RFC 8414 找授权端点；旧版服务没有资源元数据时用服务自身的域名。 */
  private async discover(server: McpServer): Promise<Endpoints> {
    const service = new URL(server.url);
    service.hash = "";
    const probe = await this.request(service.href, {
      headersOnly: true,
      headers: { accept: "application/json, text/event-stream", ...(server.transport === "sse" ? {} : { "content-type": "application/json" }) },
      ...(server.transport === "sse"
        ? {}
        : {
            method: "POST",
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "Cagemate", version: "0.1.0" } },
            }),
          }),
    });
    const challenge = str(probe.headers["www-authenticate"]);
    const path = service.pathname.replace(/\/$/, "");
    const resourceData = await this.metadata([
      /resource_metadata="([^"]+)"/.exec(challenge)?.[1] ?? "",
      `${service.origin}/.well-known/oauth-protected-resource${path}`,
      `${service.origin}/.well-known/oauth-protected-resource`,
    ]);

    const issuer = new URL(strings(resourceData?.authorization_servers)[0] ?? service.origin);
    const issuerPath = issuer.pathname.replace(/\/$/, "");
    const found = await this.metadata([
      `${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`,
      `${issuer.origin}/.well-known/openid-configuration${issuerPath}`,
      `${issuer.origin}${issuerPath}/.well-known/openid-configuration`,
    ]);
    if (!found && resourceData) throw new Error("读不到授权服务器信息");
    const data = found ?? {
      authorization_endpoint: `${issuer.origin}/authorize`,
      token_endpoint: `${issuer.origin}/token`,
      registration_endpoint: `${issuer.origin}/register`,
    };
    const methods = strings(data.code_challenge_methods_supported);
    if (methods.length && !methods.includes("S256")) throw new Error("授权服务器不支持 PKCE（S256）");
    if (!data.registration_endpoint) throw new Error("该服务不支持动态客户端注册，无法在 Cagemate 里登录");

    // 令牌的受众只能是这个服务所在的站点。
    const declared = str(resourceData?.resource);
    const resource = declared.startsWith(`${service.origin}/`) || declared === service.origin ? declared : service.href;
    let scope = /\bscope="([^"]*)"/.exec(challenge)?.[1] ?? strings(resourceData?.scopes_supported).join(" ");
    if (scope && strings(data.scopes_supported).includes("offline_access") && !scope.split(" ").includes("offline_access")) {
      scope += " offline_access";
    }
    return {
      authorization: requireHttps(data.authorization_endpoint, "授权地址"),
      token: requireHttps(data.token_endpoint, "令牌地址"),
      registration: requireHttps(data.registration_endpoint, "注册地址"),
      resource,
      scope,
    };
  }

  private async register(endpoints: Endpoints, redirectUri: string): Promise<Client> {
    const result = await this.request(endpoints.registration, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: "Cagemate",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(endpoints.scope ? { scope: endpoints.scope } : {}),
      }),
    });
    const data = parseObject(result.body);
    const clientId = str(data?.client_id);
    if (result.status >= 300 || !clientId) {
      const reason = str(data?.error_description) || str(data?.error) || `HTTP ${result.status}`;
      throw new Error(`该服务不接受客户端注册，无法在 Cagemate 里登录（${reason.slice(0, 200)}）`);
    }
    return { clientId, clientSecret: str(data?.client_secret), basicAuth: data?.token_endpoint_auth_method === "client_secret_basic" };
  }

  private async token(endpoint: string, client: Client, params: Record<string, string>): Promise<Grant> {
    const form = new URLSearchParams({ ...params, client_id: client.clientId });
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    if (client.basicAuth) {
      const pair = `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`;
      headers.authorization = `Basic ${Buffer.from(pair).toString("base64")}`;
    } else if (client.clientSecret) {
      form.set("client_secret", client.clientSecret);
    }
    const result = await this.request(endpoint, { method: "POST", headers, body: form.toString() });
    const data = parseObject(result.body);
    const accessToken = str(data?.access_token);
    if (result.status === 200 && accessToken) {
      const lifetime = Number(data?.expires_in);
      return { accessToken, refreshToken: str(data?.refresh_token), expiresAt: lifetime > 0 ? Date.now() + lifetime * 1000 : 0 };
    }
    const reason = (str(data?.error_description) || str(data?.error) || `HTTP ${result.status}`).slice(0, 200);
    if (str(data?.error) && result.status < 500 && result.status !== 429) throw new OAuthRejected(reason);
    throw new Error(`换取令牌失败：${reason}`);
  }
}
