import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { database, readDocument } from "../src/core/db";
import { migrateLegacyHome } from "../src/core/legacyHome";
import { paths } from "../src/core/paths";

const saved = { HOME: process.env.HOME, CAGEMATE_HOME: process.env.CAGEMATE_HOME };
let home = "";
let legacy = "";
let project = "";
let linked = "";
let outside = "";

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cagemate-migrate-")));
  process.env.HOME = home;
  delete process.env.CAGEMATE_HOME;
  legacy = path.join(home, ".cagee");
  project = path.join(home, "project");
  linked = path.join(home, "linked");
  outside = path.join(home, "outside");
  write(path.join(project, ".cagee", ".gitignore"), "*\n");
  write(path.join(project, ".cagee", "scripts", "app", "deploy.sh"), 'mac ./.cagee/scripts/app/deploy.mac.sh\nLOG="$ROOT/.cagee/a.log"\n');
  write(path.join(outside, "scripts", "keep.sh"), "cd .cagee\n");
  fs.mkdirSync(linked);
  fs.symlinkSync(outside, path.join(linked, ".cagee"));

  // 旧库建好后关掉连接，迁移时按新路径重新打开。
  fs.mkdirSync(legacy, { recursive: true });
  const db = database(path.join(legacy, "cagee.db"));
  db.prepare("INSERT INTO documents (key, value, revision) VALUES ('config', ?, 1)").run(JSON.stringify({ workspaces: [project, linked] }));
  const insert = db.prepare("INSERT INTO chat_items (chain_id, seq, data) VALUES ('c', ?, ?)");
  insert.run(1, JSON.stringify({ type: "user", text: "看附件", files: [{ path: `${legacy}/tmp/chat/a.txt` }] }));
  insert.run(2, JSON.stringify({ type: "tool", title: `cat ${legacy}/tmp/chat/a.txt` }));
  db.close();
});

afterAll(() => {
  process.env.HOME = saved.HOME;
  if (saved.CAGEMATE_HOME) process.env.CAGEMATE_HOME = saved.CAGEMATE_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("从 cagee 迁移", () => {
  it("数据目录、数据库、附件路径和项目脚本一起搬过来，重复执行不出错", async () => {
    await migrateLegacyHome();
    await migrateLegacyHome();

    expect(fs.existsSync(legacy)).toBe(false);
    expect(paths.home).toBe(path.join(home, ".cagemate"));
    expect(readDocument<{ workspaces: string[] }>("config", { workspaces: [] }).workspaces).toEqual([project, linked]);

    const rows = database().prepare("SELECT data FROM chat_items ORDER BY seq").all() as { data: string }[];
    expect(rows[0]!.data).toContain(`${paths.tmp}/chat/a.txt`);
    // 工具调用是当时的记录，保持原样。
    expect(rows[1]!.data).toContain(`${legacy}/tmp/chat/a.txt`);

    expect(fs.existsSync(path.join(project, ".cagee"))).toBe(false);
    expect(fs.readFileSync(path.join(project, ".cagemate", "scripts", "app", "deploy.sh"), "utf8")).toBe(
      'mac ./.cagemate/scripts/app/deploy.mac.sh\nLOG="$ROOT/.cagemate/a.log"\n',
    );
  });

  it("项目里的软链不跟随", () => {
    expect(fs.lstatSync(path.join(linked, ".cagee")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outside, "scripts", "keep.sh"), "utf8")).toBe("cd .cagee\n");
  });
});
