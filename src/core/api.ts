// 控制接口：unix socket 上的 HTTP/JSON。套接字权限 0600，只有当前用户能访问。
import fs from "node:fs";
import http from "node:http";
import { parseChatContext } from "./chatContext";
import type { Daemon, Status } from "./daemon";
import { isAgent, type Agent } from "./gateway/policy";
import { importLegacy } from "./legacyImport";
import { paths } from "./paths";
import { isQuickAction, parseBuiltinTask, type QuickAction } from "./quickActions";

type Body = Record<string, any>;

const BODY_LIMIT = 1_000_000;
const CHAT_BODY_LIMIT = 64_000_000;

export function createApi(daemon: Daemon, shutdown: () => Promise<void>): http.Server {
  let closing = false;

  const routes: Record<string, (body: Body) => unknown> = {
    "GET /status": () => daemon.status(),
    "GET /bridge/info": () => daemon.bridgeInfo(),
    "GET /env": () => daemon.envInfo(),
    "POST /env/scan": () => daemon.scanToolchains(),
    "POST /models": (body) => {
      if (!isAgent(body.agent)) throw new Error("工具类型无效");
      return daemon.listModels(body.agent);
    },
    "GET /vm/stats": () => daemon.vmStats(),
    "POST /vm/kill": (body) => daemon.killVmProcess(Number(body.pid), Number(body.startTime), body.force === true),
    "POST /vm/restart": async () => {
      await daemon.restartVm();
      return daemon.status();
    },
    // 执行完才返回；期间客户端轮询 /status 取进度。
    "POST /up": async () => {
      await daemon.up();
      return daemon.status();
    },
    "POST /down": async () => {
      await daemon.down();
      return daemon.status();
    },
    "POST /check": async () => {
      await daemon.checkNow();
      return daemon.status();
    },
    "POST /pause": () => {
      daemon.pause();
      return daemon.status();
    },
    "PUT /config": ({ baseRevision, ...patch }) => daemon.updateConfig(patch, typeof baseRevision === "number" ? baseRevision : undefined),
    "POST /accounts": (body) => daemon.addAccount(body.agent as Agent, String(body.name ?? "")),
    "POST /accounts/remove": (body) => daemon.removeAccount(String(body.id)),
    "POST /accounts/use": (body) => daemon.useAccount(String(body.id)),
    "POST /accounts/usage": (body) => daemon.refreshUsage(String(body.id), body.manual === true),
    "POST /mcp/save": async (body) => {
      await daemon.saveMcp((body.server ?? {}) as Body, String(body.original ?? ""));
      return daemon.status();
    },
    "POST /mcp/toggle": async (body) => {
      await daemon.toggleMcp(String(body.name), body.enabled === true);
      return daemon.status();
    },
    "POST /mcp/remove": async (body) => {
      await daemon.removeMcp(String(body.name));
      return daemon.status();
    },
    "POST /mcp/dismiss-remove": async (body) => {
      await daemon.dismissMcpRemove(String(body.name));
      return daemon.status();
    },
    "POST /k8s/test": (body) => daemon.testK8s(String(body.id ?? "")),
    "POST /mcp/tools": (body) => daemon.listMcpTools(String(body.name ?? "")),
    "POST /mcp/authorize": (body) => daemon.authorizeMcp(String(body.name ?? "")),
    "POST /mcp/logout": (body) => {
      daemon.logoutMcp(String(body.name ?? ""));
      return daemon.status();
    },
    "POST /login-command": (body) =>
      daemon.loginCommand(body.agent as Agent, String(body.name ?? "")),
    "POST /sessions": (body) =>
      daemon.startSession({
        agent: body.agent as Agent,
        cwd: String(body.cwd),
        args: body.args ?? [],
        account: body.account,
        resume: body.resume,
        from: body.from,
        owner: body.owner === "cli" ? "cli" : "desktop",
        cli: body.cli === "grok" ? "grok" : body.cli === "cursor" ? "cursor" : undefined,
        action: isQuickAction(body.action) ? body.action : undefined,
        mcpInstall: typeof body.mcpInstall === "string" ? body.mcpInstall : undefined,
        target: body.target
          ? {
              envId: String(body.target.envId ?? ""),
              profile: String(body.target.profile ?? ""),
              devices: Array.isArray(body.target.devices) ? body.target.devices : undefined,
              serials: body.target.serials,
              app: body.target.app ? String(body.target.app) : undefined,
            }
          : undefined,
      }),
    "POST /sessions/discard": (body) => daemon.discardSession(String(body.sessionId)),
    "POST /sessions/result": (body) => daemon.runResult(String(body.runId), String(body.sessionId)),
    "POST /sessions/interrupted": (body) => daemon.interruption(String(body.runId)),
    "POST /sessions/limited": (body) => daemon.runLimited(String(body.runId), String(body.sessionId), String(body.accountId)),
    "POST /sessions/limit": (body) => daemon.reportLimit(body as Parameters<Daemon["reportLimit"]>[0]),
    "POST /sessions/continue": (body) => daemon.continueSession(body as Parameters<Daemon["continueSession"]>[0]),
    "POST /sessions/continue-proposal": (body) => {
      if (!isAgent(body.agent)) throw new Error("工具类型无效");
      return daemon.continueProposal(String(body.sessionId), body.agent);
    },
    "POST /sessions/title": (body) => daemon.setSessionTitle(String(body.id), String(body.title ?? "")),
    "POST /sessions/auto-title": (body) => daemon.rememberSessionTitle(String(body.id), String(body.title ?? "")),
    "POST /sessions/stop": (body) => daemon.stopSession(String(body.id)),
    "POST /sessions/resume-limit": (body) => daemon.resumeLimit(String(body.sessionId)),
    "POST /sessions/wait": (body) => daemon.waitProposal(String(body.sessionId), body.owner === "cli" ? "cli" : "desktop"),
    "POST /sessions/abandon-wait": (body) => daemon.abandonWait(String(body.sessionId)),
    "POST /sessions/end": (body) => daemon.endSession(body as Parameters<Daemon["endSession"]>[0]),
    "POST /sessions/close": (body) => daemon.closeSession(String(body.id)),
    "POST /sessions/purge": (body) => daemon.purgeSessions(Array.isArray(body.ids) ? body.ids.map(String) : [String(body.id ?? "")]),
    "POST /chats/start": (body) =>
      daemon.startChat({
        agent: body.agent as Agent,
        cli: body.cli === "grok" ? "grok" : undefined,
        cwd: String(body.cwd ?? ""),
        chainId: typeof body.chainId === "string" && body.chainId ? body.chainId : undefined,
        action: body.action === undefined ? undefined : (body.action as QuickAction),
        mcpInstall: body.mcpInstall === true,
      }),
    "POST /chats/task": (body) =>
      daemon.prepareChatTask({
        ...parseBuiltinTask(body),
        agent: body.agent as Agent,
        chainId: typeof body.chainId === "string" && body.chainId ? body.chainId : undefined,
      }),
    "POST /sessions/to-chat": (body) => daemon.convertToChat(typeof body.id === "string" && body.id ? body.id : undefined),
    "POST /chats/probe": (body) =>
      daemon.probeChat({ agent: body.agent as Agent, cli: body.cli === "grok" ? "grok" : undefined, cwd: String(body.cwd ?? "") }),
    "POST /chats/adapters": () => daemon.chatAdapters(),
    "POST /chats/adapters/install": (body) => daemon.installChatAdapters(body.agent as Agent),
    "POST /chats/session": (body) =>
      daemon.updateChatSession(String(body.sessionId), {
        nativeId: typeof body.nativeId === "string" ? body.nativeId : undefined,
        seenSeq: typeof body.seenSeq === "number" ? body.seenSeq : undefined,
        title: typeof body.title === "string" ? body.title : undefined,
        context: parseChatContext(body.context),
      }),
    "POST /chats/rewind": (body) =>
      daemon.rewindChat(String(body.sessionId), {
        seq: Number(body.seq),
        nativeId: String(body.nativeId ?? ""),
        seenSeq: Number(body.seenSeq),
        title: typeof body.title === "string" ? body.title : undefined,
      }),
    "POST /chats/items": (body) => daemon.chatItems(String(body.chainId)),
    "POST /chats/save": (body) => daemon.saveChat(String(body.chainId), Array.isArray(body.entries) ? body.entries : []),
    "POST /chats/texts/save": (body) => daemon.saveChatTexts(String(body.chainId), body.texts && typeof body.texts === "object" ? body.texts : {}),
    "POST /chats/texts": (body) => daemon.chatText(String(body.chainId), String(body.id)),
    "POST /chats/title": (body) => daemon.setChatTitle(String(body.chainId), String(body.title ?? "")),
    "POST /chats/close": (body) => daemon.setChatOpen(String(body.chainId), false),
    "POST /chats/restore": (body) => daemon.setChatOpen(String(body.chainId), true),
    "POST /chats/purge": (body) => daemon.purgeChat(String(body.chainId)),
    // 关闭完成后才回复，调用方返回时可以放心启动新实例。
    "POST /shutdown": async () => {
      closing = true;
      await daemon.dispose();
      setImmediate(() => void shutdown().catch((err: Error) => daemon.log(err.message)));
      return { ok: true };
    },
  };

  return http.createServer((req, res) => {
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value ?? { ok: true }));
    };
    const handler = routes[`${req.method} ${req.url}`];
    if (!handler) return reply(404, { error: "未知接口" });
    if (closing && req.method !== "GET") return reply(400, { error: "守护进程正在退出，请稍后重试" });
    // 对话历史里有图片和文件改动，单独放宽上限。
    const limit = req.url === "/chats/save" || req.url === "/chats/texts/save" ? CHAT_BODY_LIMIT : BODY_LIMIT;
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size > limit) req.destroy();
    });
    req.on("end", () => {
      void (async () => {
        try {
          const raw = Buffer.concat(chunks).toString();
          reply(200, await handler(raw ? (JSON.parse(raw) as Body) : {}));
        } catch (err) {
          reply(400, { error: (err as Error).message });
        }
      })();
    });
  });
}

export async function listenApi(server: http.Server, socketPath = paths.controlSocket): Promise<void> {
  fs.rmSync(socketPath, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      fs.chmodSync(socketPath, 0o600);
      resolve();
    });
  });
}

export function request<T = Status>(method: "GET" | "POST" | "PUT", route: string, body?: unknown, socketPath = paths.controlSocket): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path: route, headers: { "content-type": "application/json" } }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (raw += chunk));
      res.on("end", () => {
        try {
          const value = JSON.parse(raw) as T & { error?: string };
          if (res.statusCode === 200) resolve(value);
          else reject(new Error(value.error ?? `HTTP ${res.statusCode}`));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

export async function daemonAlive(socketPath = paths.controlSocket): Promise<boolean> {
  try {
    await request("GET", "/status", undefined, socketPath);
    return true;
  } catch {
    return false;
  }
}

/** 在当前进程内启动守护服务；已有实例时返回 null。 */
export async function startDaemonServer(create: () => Daemon, onShutdown: () => void) {
  if (await daemonAlive()) return null;
  // 没有其他实例在写旧文件时，才把它们导入数据库。
  importLegacy();
  const daemon = create();
  let server: http.Server;
  let closing: Promise<void> | undefined;
  // 控制套接字最后释放：虚拟机和网关没关完之前不允许新实例启动，
  // 否则旧实例关闭网关时会删掉新实例刚建好的套接字。
  const shutdown = () =>
    (closing ??= daemon.dispose().then(() => {
      server.close();
      server.closeAllConnections();
      onShutdown();
    }));
  server = createApi(daemon, shutdown);
  await listenApi(server);
  await daemon.listen();
  return { daemon, shutdown };
}
