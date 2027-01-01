// 按项目里的文件找出可以部署的应用（可能在子目录里）和各自的运行 profile，供“启动与部署”菜单使用。
import fs from "node:fs";
import path from "node:path";

export interface DeployApp {
  /** 相对项目目录的路径，项目目录本身是空字符串。 */
  dir: string;
  android: boolean;
  ios: boolean;
  /** macOS 桌面应用。 */
  mac: boolean;
  server: boolean;
  profiles: string[];
}

const MAX_DEPTH = 6;
const MAX_DIRS = 3000;
const MAX_APPS = 50;
const MAX_FILE = 2_000_000;
const SKIP = new Set([
  "node_modules", "build", "target", "dist", "out", "vendor", "Pods", "DerivedData", "java", "kotlin", "test", "tests", "release", "example", "examples", "samples", "docs",
]);
const PROFILE_FILE = /^(?:(?:application|bootstrap)-([\w.-]+)\.(?:ya?ml|properties)|\.env\.([\w-]+))$/;
/** .env.local 之类是本机覆盖或示例，不是可部署的 profile。 */
const NOT_PROFILES = new Set(["local", "example", "sample", "template"]);

/** cross 是跨平台框架的工程，Mac、Android、iOS 都可以选。 */
type Flag = "android" | "ios" | "mac" | "server" | "cross";

/** 文件名匹配时读内容，命中哪条就打哪个标记。只认能运行的应用，依赖库模块不算。 */
const RULES: { file: RegExp; content?: RegExp; flag: Flag }[] = [
  { file: /^AndroidManifest\.xml$/, content: /android\.intent\.category\.LAUNCHER/, flag: "android" },
  { file: /^build\.gradle(\.kts)?$/, content: /com\.android\.application|libs\.plugins\.android\.?[aA]pplication/, flag: "android" },
  { file: /^project\.pbxproj$/, content: /^(?=[\s\S]*com\.apple\.product-type\.application)(?=[\s\S]*(IPHONEOS_DEPLOYMENT_TARGET|SDKROOT = iphoneos))/, flag: "ios" },
  { file: /^project\.pbxproj$/, content: /^(?=[\s\S]*com\.apple\.product-type\.application)(?=[\s\S]*(MACOSX_DEPLOYMENT_TARGET|SDKROOT = macosx))/, flag: "mac" },
  { file: /^package\.json$/, content: /"(@tauri-apps\/cli|react-native|expo|@capacitor\/core|@dcloudio\/uni-app)"\s*:/, flag: "cross" },
  { file: /^package\.json$/, content: /"electron"\s*:/, flag: "mac" },
  { file: /^pubspec\.yaml$/, content: /sdk:\s*flutter/, flag: "cross" },
  { file: /\.csproj$/, content: /<UseMaui>\s*true/i, flag: "cross" },
  { file: /^package\.json$/, content: /"(express|koa|fastify|@nestjs\/core|@hapi\/hapi|next|nuxt|egg|@midwayjs\/core)"\s*:/, flag: "server" },
  {
    file: /^(pom\.xml|build\.gradle(\.kts)?)$/,
    content: /spring-boot-maven-plugin|spring-boot-starter-(web|webflux)|org\.springframework\.boot['")]|plugins\.spring\.?[bB]oot|io\.quarkus|io\.micronaut|ktor[-.]server|<packaging>war</,
    flag: "server",
  },
  { file: /^go\.mod$/, content: /gin-gonic|labstack\/echo|gofiber|go-chi|gorilla\/mux|go-kratos|go-zero|beego/, flag: "server" },
  { file: /^(requirements\.txt|pyproject\.toml|Pipfile)$/, content: /\b(django|flask|fastapi|tornado|aiohttp)\b/i, flag: "server" },
  { file: /^Cargo\.toml$/, content: /^\s*(axum|actix-web|rocket|warp)\b/m, flag: "server" },
  { file: /^Gemfile$/, content: /\b(rails|sinatra)\b/, flag: "server" },
  { file: /^composer\.json$/, content: /laravel|symfony/, flag: "server" },
  { file: /\.csproj$/, content: /Microsoft\.NET\.Sdk\.Web/, flag: "server" },
];

/** 部署描述文件：旁边或上下层有服务端代码时归那个应用，单独出现时自己算一个服务端应用。 */
const DESCRIPTOR = /^(Dockerfile|Chart\.yaml|kustomization\.yaml)$/;
const DESCRIPTOR_DIRS = new Set(["docker", "deploy", "deployment", "k8s", "kubernetes", "helm", "charts", "chart", "base", "overlays", "ci"]);

function read(file: string): string {
  try {
    return fs.statSync(file).size > MAX_FILE ? "" : fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

const parentOf = (dir: string): string => (dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "");
const baseOf = (dir: string): string => dir.slice(dir.lastIndexOf("/") + 1);
/** 从自己到项目目录。 */
const ancestors = (dir: string): string[] => (dir ? [dir, ...ancestors(parentOf(dir))] : [""]);
const within = (dir: string, root: string): boolean => !root || dir === root || dir.startsWith(`${root}/`);

/** charts/<名称>、deploy/k8s 这类部署目录归到放它们的目录。 */
function descriptorOwner(dir: string): string {
  let owner = dir;
  while (owner && (DESCRIPTOR_DIRS.has(baseOf(owner)) || DESCRIPTOR_DIRS.has(baseOf(parentOf(owner))))) owner = parentOf(owner);
  return owner;
}

interface Scan {
  /** 目录 → 里面的文件和子目录名。 */
  names: Map<string, Set<string>>;
  hits: { dir: string; flag: Flag }[];
  descriptors: Set<string>;
  profiles: { dir: string; name: string }[];
  /** 只用来聚合子模块的清单。 */
  aggregators: Set<string>;
}

function scan(root: string): Scan {
  const found: Scan = { names: new Map(), hits: [], descriptors: new Set(), profiles: [], aggregators: new Set() };
  const queue = [{ rel: "", depth: 0 }];
  for (let i = 0; i < queue.length && i < MAX_DIRS; i++) {
    const { rel, depth } = queue[i]!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    found.names.set(rel, new Set(entries.map((entry) => entry.name)));
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH && !entry.name.startsWith(".") && !SKIP.has(entry.name)) queue.push({ rel: child, depth: depth + 1 });
        continue;
      }
      const match = PROFILE_FILE.exec(entry.name);
      const profile = match?.[1] ?? match?.[2];
      if (profile && !NOT_PROFILES.has(profile)) found.profiles.push({ dir: rel, name: profile });
      if (DESCRIPTOR.test(entry.name)) found.descriptors.add(rel);
      let text: string | undefined;
      const content = () => (text ??= read(path.join(root, child)));
      if ((entry.name === "pom.xml" && content().includes("<modules>")) || (entry.name === "package.json" && /"workspaces"\s*:/.test(content()))) {
        found.aggregators.add(rel);
      }
      for (const rule of RULES) {
        if (rule.file.test(entry.name) && (!rule.content || rule.content.test(content()))) found.hits.push({ dir: rel, flag: rule.flag });
      }
    }
  }
  return found;
}

/** 移动端和桌面工程归到能整体构建的那一层；跨平台工程里的原生目录都算它的。 */
function nativeRoot(found: Scan, crossDirs: Set<string>, dir: string, flag: Flag): string {
  const has = (at: string, ...names: string[]) => names.some((name) => found.names.get(at)?.has(name));
  // pbxproj 在 X.xcodeproj 里面。
  const source = dir.endsWith(".xcodeproj") ? parentOf(dir) : dir;
  const cross = ancestors(source).find((at) => crossDirs.has(at));
  if (cross !== undefined) return cross;
  const gradle =
    flag === "android"
      ? (ancestors(source).find((at) => has(at, "settings.gradle", "settings.gradle.kts")) ??
        ancestors(source).find((at) => has(at, "build.gradle", "build.gradle.kts")))
      : undefined;
  const base = gradle ?? source;
  // Capacitor 之类：原生工程放在带 package.json 的项目的 android / ios 目录里。
  return ["android", "ios", "macos"].includes(baseOf(base)) && has(parentOf(base), "package.json") ? parentOf(base) : base;
}

export function detectApps(root: string): DeployApp[] {
  const found = scan(root);
  const apps = new Map<string, DeployApp>();
  const appAt = (dir: string): DeployApp => {
    const app = apps.get(dir) ?? { dir, android: false, ios: false, mac: false, server: false, profiles: [] };
    apps.set(dir, app);
    return app;
  };

  const aggregates = (dir: string): boolean =>
    found.aggregators.has(dir) ||
    (!!(found.names.get(dir)?.has("settings.gradle") || found.names.get(dir)?.has("settings.gradle.kts")) && !found.names.get(dir)?.has("src"));
  /** 命中这个标记、且不只是聚合子模块的目录。 */
  const runnable = (wanted: Flag): string[] => {
    const dirs = [...new Set(found.hits.filter((hit) => hit.flag === wanted).map((hit) => hit.dir))];
    return dirs.filter((dir) => !aggregates(dir) || !dirs.some((other) => other !== dir && within(other, dir)));
  };

  // Flutter 的依赖包也有 pubspec.yaml，有入口文件的才是应用。
  const crossDirs = new Set(
    runnable("cross").filter((dir) => !found.names.get(dir)?.has("pubspec.yaml") || found.names.get(dir ? `${dir}/lib` : "lib")?.has("main.dart")),
  );
  for (const dir of crossDirs) Object.assign(appAt(dir), { android: true, ios: true, mac: true });
  for (const { dir, flag } of found.hits) {
    if (flag !== "server" && flag !== "cross") appAt(nativeRoot(found, crossDirs, dir, flag))[flag] = true;
  }
  const mobile = [...apps.values()].filter((app) => app.android || app.ios || app.mac).map((app) => app.dir);

  const servers = runnable("server");
  for (const dir of servers) appAt(dir).server = true;
  for (const dir of new Set([...found.descriptors].map(descriptorOwner))) {
    const related = servers.some((server) => within(server, dir) || within(dir, server));
    if (!related && !mobile.some((app) => within(dir, app))) appAt(dir).server = true;
  }

  const list = [...apps.values()].sort((a, b) => a.dir.localeCompare(b.dir)).slice(0, MAX_APPS);
  const serverApps = list.filter((app) => app.server);
  for (const app of serverApps) {
    app.profiles = [
      ...new Set(
        found.profiles
          .filter((profile) => {
            // 归最近的应用；放在所有应用外层的公共配置，下面的应用都有。
            const owner = ancestors(profile.dir).find((at) => serverApps.some((item) => item.dir === at));
            return owner === undefined ? within(app.dir, profile.dir) : owner === app.dir;
          })
          .map((profile) => profile.name),
      ),
    ].sort();
  }
  return list;
}
