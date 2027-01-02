// 宿主数据库：项目、会话、账号和配置都以这里为准。同一进程内按文件复用一个连接。
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { paths } from "./paths";

const SCHEMA_VERSION = 3;
const BUSY_TIMEOUT_MS = 5_000;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS documents (key TEXT PRIMARY KEY, value TEXT NOT NULL, revision INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, agent TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (agent, name)) STRICT;
  CREATE TABLE IF NOT EXISTS current_accounts (agent TEXT PRIMARY KEY, account_id TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, data TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS ios_approved (digest TEXT PRIMARY KEY, created_at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS chat_items (chain_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (chain_id, seq)) STRICT;
  CREATE TABLE IF NOT EXISTS chat_texts (chain_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (chain_id, id)) STRICT;
`;

const connections = new Map<string, DatabaseSync>();
const inTransaction = new Set<DatabaseSync>();

/** node:sqlite 加载时会打印实验特性警告，命令行里不该出现。 */
function loadSqlite(): typeof import("node:sqlite") {
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (!String(warning).includes("SQLite")) (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    return process.getBuiltinModule("node:sqlite");
  } finally {
    process.emitWarning = emit;
  }
}

function migrate(db: DatabaseSync): void {
  const version = () => Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  if (version() >= SCHEMA_VERSION) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(SCHEMA);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function database(file = paths.database): DatabaseSync {
  const known = connections.get(file);
  if (known) return known;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // 先建好文件再打开，库文件和 WAL 附属文件都只有当前用户可读写。
  fs.closeSync(fs.openSync(file, "a", 0o600));
  fs.chmodSync(file, 0o600);
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }
  connections.set(file, db);
  return db;
}

/**
 * 读-改-写放在一个写事务里。task 必须是同步的：事务期间不能让出执行权，
 * 否则同一连接上的其他写入会混进这个事务。嵌套调用并入外层事务。
 */
export function transaction<T>(task: (db: DatabaseSync) => T, file = paths.database): T {
  const db = database(file);
  if (inTransaction.has(db)) return task(db);
  db.exec("BEGIN IMMEDIATE");
  inTransaction.add(db);
  try {
    const result = task(db);
    if (result instanceof Promise) throw new Error("数据库事务里不能有异步操作");
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  } finally {
    inTransaction.delete(db);
  }
}

/** 文档不存在时返回 fallback。 */
export function readDocument<T>(key: string, fallback: T, file = paths.database): T {
  const row = database(file).prepare("SELECT value FROM documents WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as T) : fallback;
}

/** 每写一次版本号加一；不存在的文档版本号是 0。 */
export function documentRevision(key: string, file = paths.database): number {
  const row = database(file).prepare("SELECT revision FROM documents WHERE key = ?").get(key) as { revision: number } | undefined;
  return row ? Number(row.revision) : 0;
}

export function writeDocument(key: string, value: unknown, file = paths.database): void {
  database(file)
    .prepare(
      "INSERT INTO documents (key, value, revision) VALUES (?, ?, 1) ON CONFLICT (key) DO UPDATE SET value = excluded.value, revision = revision + 1",
    )
    .run(key, JSON.stringify(value));
}
