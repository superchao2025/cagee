// 用户确认过的 iOS 模拟器应用（按内容摘要），只保留最近的一批。
import { database, transaction } from "../db";

const LIMIT = 200;

export function isApproved(digest: string): boolean {
  return !!database().prepare("SELECT 1 FROM ios_approved WHERE digest = ?").get(digest);
}

export function approve(digests: string[], now = Date.now()): void {
  transaction((db) => {
    const insert = db.prepare("INSERT OR REPLACE INTO ios_approved (digest, created_at) VALUES (?, ?)");
    for (const digest of digests) insert.run(digest, now);
    db.prepare("DELETE FROM ios_approved WHERE digest IN (SELECT digest FROM ios_approved ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)").run(
      LIMIT,
    );
  });
}
