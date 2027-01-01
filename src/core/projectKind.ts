// 按项目里的文件判断能部署到哪里，以及有哪些运行 profile，供“启动与部署”菜单使用。
import fs from "node:fs";
import path from "node:path";

export interface ProjectKind {
  android: boolean;
  ios: boolean;
  mac: boolean;
  server: boolean;
  profiles: string[];
}

const MAX_DEPTH = 6;
const MAX_DIRS = 3000;
const MAX_FILE = 500_000;
const SKIP = new Set(["node_modules", "build", "target", "dist", "out", "vendor", "Pods", "DerivedData", "java", "kotlin", "test", "tests", "release"]);
const PROFILE_FILE = /^(?:(?:application|bootstrap)-([\w.-]+)\.(?:ya?ml|properties)|\.env\.([\w-]+))$/;
/** .env.local 之类是本机覆盖或示例，不是可部署的 profile。 */
const NOT_PROFILES = new Set(["local", "example", "sample", "template"]);

type Flag = "android" | "ios" | "mac" | "server";

/** 文件名匹配时读内容，命中哪条就打哪个标记。 */
const RULES: { file: RegExp; content?: RegExp; flag: Flag }[] = [
  { file: /^AndroidManifest\.xml$/, flag: "android" },
  { file: /^(build\.gradle(\.kts)?|libs\.versions\.toml)$/, content: /com\.android\.application/, flag: "android" },
  { file: /^project\.pbxproj$/, content: /IPHONEOS_DEPLOYMENT_TARGET|SDKROOT = iphoneos/, flag: "ios" },
  { file: /^project\.pbxproj$/, content: /MACOSX_DEPLOYMENT_TARGET|SDKROOT = macosx/, flag: "mac" },
  { file: /^package\.json$/, content: /"(electron|@tauri-apps\/cli)"\s*:/, flag: "mac" },
  { file: /^package\.json$/, content: /"(express|koa|fastify|@nestjs\/core|@hapi\/hapi|next|nuxt|egg|@midwayjs\/core)"\s*:/, flag: "server" },
  { file: /^(pom\.xml|build\.gradle(\.kts)?)$/, content: /spring-?boot|io\.quarkus|io\.micronaut|ktor[-.]server|<packaging>war</, flag: "server" },
  { file: /^go\.mod$/, content: /gin-gonic|labstack\/echo|gofiber|go-chi|gorilla\/mux|go-kratos|go-zero|beego/, flag: "server" },
  { file: /^(requirements\.txt|pyproject\.toml|Pipfile)$/, content: /\b(django|flask|fastapi|tornado|aiohttp)\b/i, flag: "server" },
  { file: /^Cargo\.toml$/, content: /^\s*(axum|actix-web|rocket|warp)\b/m, flag: "server" },
  { file: /^Gemfile$/, content: /\b(rails|sinatra)\b/, flag: "server" },
  { file: /^composer\.json$/, content: /laravel|symfony/, flag: "server" },
  { file: /\.csproj$/, content: /Microsoft\.NET\.Sdk\.Web/, flag: "server" },
  { file: /^(Dockerfile|Chart\.yaml|kustomization\.yaml)$/, flag: "server" },
];

function read(file: string): string {
  try {
    return fs.statSync(file).size > MAX_FILE ? "" : fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

export function detectProject(root: string): ProjectKind {
  const kind: ProjectKind = { android: false, ios: false, mac: false, server: false, profiles: [] };
  const profiles = new Set<string>();
  const queue = [{ dir: root, depth: 0 }];
  for (let i = 0; i < queue.length && i < MAX_DIRS; i++) {
    const { dir, depth } = queue[i]!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH && !entry.name.startsWith(".") && !SKIP.has(entry.name)) queue.push({ dir: full, depth: depth + 1 });
        continue;
      }
      const match = PROFILE_FILE.exec(entry.name);
      const profile = match?.[1] ?? match?.[2];
      if (profile && !NOT_PROFILES.has(profile)) profiles.add(profile);
      let text: string | undefined;
      for (const rule of RULES) {
        if (kind[rule.flag] || !rule.file.test(entry.name)) continue;
        if (!rule.content || rule.content.test((text ??= read(full)))) kind[rule.flag] = true;
      }
    }
  }
  kind.profiles = [...profiles].sort();
  return kind;
}
