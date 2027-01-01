import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectProject } from "../src/core/projectKind";
import { tempDir } from "./helpers";

function project(files: Record<string, string>): string {
  const root = tempDir("kind-");
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}

describe("项目类型识别", () => {
  it("识别移动端、服务端和 profile", () => {
    const kind = detectProject(
      project({
        "app/android/app/src/main/AndroidManifest.xml": "<manifest/>",
        "app/ios/Runner.xcodeproj/project.pbxproj": "SDKROOT = iphoneos;",
        "service/pom.xml": "<artifactId>spring-boot-starter-web</artifactId>",
        "service/src/main/resources/application.yml": "",
        "service/src/main/resources/application-prod.yml": "",
        "service/src/main/resources/application-dev.properties": "",
        "web/.env.staging": "",
        "web/.env.local": "",
        "web/node_modules/x/Dockerfile": "",
      }),
    );
    expect(kind).toEqual({ android: true, ios: true, mac: false, server: true, profiles: ["dev", "prod", "staging"] });
  });

  it("桌面应用只算 Mac，纯前端不算服务端", () => {
    expect(detectProject(project({ "package.json": '{"devDependencies":{"electron":"1"}}' }))).toMatchObject({ mac: true, server: false });
    expect(detectProject(project({ "package.json": '{"dependencies":{"react":"19"}}' }))).toMatchObject({
      android: false,
      ios: false,
      mac: false,
      server: false,
    });
    expect(detectProject(project({ "package.json": '{"dependencies":{"express":"5"}}' }))).toMatchObject({ server: true });
  });
});
