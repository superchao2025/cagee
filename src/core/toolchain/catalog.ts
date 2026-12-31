// 本机编译环境清单：正常研发会用到哪些环境、怎么核对版本、会话里怎么调用。

export interface CatalogItem {
  name: string;
  group: string;
  /** 允许登记的可执行文件名；为空表示登记的是目录。 */
  bins: string[];
  versionArgs: string[];
  /** 会话里的用法。 */
  usage: string;
  aliases?: string[];
}

const tool = (name: string, group: string, bin: string, usage: string, extra: Partial<CatalogItem> = {}): CatalogItem => ({
  name,
  group,
  bins: [bin],
  versionArgs: ["--version"],
  usage,
  ...extra,
});

const JAVA = "Java / Kotlin";
const ANDROID = "Android";
const APPLE = "iOS / macOS";
const NODE = "Node";
const NATIVE = "C / C++";
const PYTHON = "Python";

export const CATALOG: readonly CatalogItem[] = [
  tool("jdk", JAVA, "java", "./gradlew、./mvnw 直接执行；其他 Java 程序用 mac java", { versionArgs: ["-version"], aliases: ["java", "javac", "openjdk"] }),
  tool("gradle", JAVA, "gradle", "优先 ./gradlew，否则直接执行 gradle"),
  tool("maven", JAVA, "mvn", "优先 ./mvnw，否则直接执行 mvn", { aliases: ["mvn"] }),
  tool("kotlinc", JAVA, "kotlinc", "直接执行 kotlinc", { versionArgs: ["-version"], aliases: ["kotlin"] }),

  { name: "android-sdk", group: ANDROID, bins: [], versionArgs: [], usage: "Gradle 按 ANDROID_HOME 使用", aliases: ["android", "sdk"] },
  { name: "android-ndk", group: ANDROID, bins: [], versionArgs: [], usage: "Gradle 按 ANDROID_NDK_HOME 使用", aliases: ["ndk"] },
  tool("build-tools", ANDROID, "aapt2", "直接执行 aapt2、apksigner、zipalign", { versionArgs: ["version"], aliases: ["aapt2", "apksigner", "zipalign"] }),
  tool("platform-tools", ANDROID, "adb", "直接执行 adb", { versionArgs: ["version"], aliases: ["adb"] }),
  tool("cmdline-tools", ANDROID, "sdkmanager", "直接执行 sdkmanager、avdmanager", { aliases: ["sdkmanager", "avdmanager"] }),
  tool("emulator", ANDROID, "emulator", "直接执行 emulator", { versionArgs: ["-version"] }),

  tool("xcode", APPLE, "xcodebuild", "直接执行 xcodebuild、xcrun、swift", { versionArgs: ["-version"], aliases: ["xcodebuild", "swift", "xcrun"] }),
  tool("ios-simulator", APPLE, "xcrun", "xcrun simctl", { versionArgs: ["simctl", "list", "runtimes"], aliases: ["simulator", "simctl"] }),
  tool("cocoapods", APPLE, "pod", "直接执行 pod", { aliases: ["pod"] }),
  tool("fastlane", APPLE, "fastlane", "直接执行 fastlane"),
  tool("xcodegen", APPLE, "xcodegen", "直接执行 xcodegen"),
  tool("tuist", APPLE, "tuist", "直接执行 tuist", { versionArgs: ["version"] }),

  tool("flutter", "Flutter", "flutter", "直接执行 flutter"),
  tool("dart", "Flutter", "dart", "直接执行 dart"),

  tool("node", NODE, "node", "mac node", { aliases: ["nodejs"] }),
  tool("npm", NODE, "npm", "mac npm"),
  tool("pnpm", NODE, "pnpm", "mac pnpm"),
  tool("yarn", NODE, "yarn", "mac yarn"),
  tool("bun", NODE, "bun", "mac bun"),

  tool("go", "Go", "go", "mac go", { versionArgs: ["version"], aliases: ["golang"] }),
  tool("cargo", "Rust", "cargo", "mac cargo", { aliases: ["rust"] }),
  tool("rustup", "Rust", "rustup", "mac rustup"),

  tool("clang", NATIVE, "clang", "mac clang"),
  tool("make", NATIVE, "make", "mac make"),
  tool("cmake", NATIVE, "cmake", "mac cmake"),
  tool("ninja", NATIVE, "ninja", "mac ninja"),

  tool("python3", PYTHON, "python3", "mac python3", { aliases: ["python"] }),
  tool("uv", PYTHON, "uv", "mac uv"),
  tool("pip3", PYTHON, "pip3", "mac pip3", { aliases: ["pip"] }),
  tool("poetry", PYTHON, "poetry", "mac poetry"),

  tool("ruby", "Ruby", "ruby", "mac ruby"),
  tool("bundle", "Ruby", "bundle", "mac bundle", { aliases: ["bundler"] }),

  tool("dotnet", ".NET", "dotnet", "mac dotnet"),
];

export const catalogItem = (name: string): CatalogItem | undefined => CATALOG.find((item) => item.name === name);

/** 别名归到清单里的名称；清单外的名称原样返回。 */
export function canonicalName(input: string): string {
  const name = input.trim().toLowerCase();
  if (catalogItem(name)) return name;
  return CATALOG.find((item) => item.aliases?.includes(name))?.name ?? name;
}
