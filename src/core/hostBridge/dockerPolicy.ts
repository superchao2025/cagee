// Docker 请求体校验。dockerd 按不区分大小写匹配 JSON 字段，所以只认完全一致的字段名，其余一律拒绝。
import path from "node:path";
import { resolveShared } from "./common";

export const CONTAINER_LABEL = "dev.cagemate.container";
export const IMAGE_LABEL = "dev.cagemate.image";
export const VOLUME_LABEL = "dev.cagemate.volume";
export const NETWORK_LABEL = "dev.cagemate.network";

/** 改名前虚拟机创建的容器、镜像、卷和网络带的是旧标签，仍算虚拟机自己的。 */
export const hasLabel = (labels: unknown, label: string): boolean => {
  const map = (labels ?? {}) as Record<string, string>;
  return map[label] === "1" || map[label.replace("dev.cagemate.", "dev.cagee.")] === "1";
};

export class Denied extends Error {
  constructor(
    message: string,
    readonly status = 403,
  ) {
    super(message);
  }
}

export type Json = Record<string, unknown>;

type Rule = (value: unknown, name: string) => unknown;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === "" || value === 0 || value === false) return true;
  if (Array.isArray(value)) return value.every((item) => item === 0);
  return isObject(value) && Object.keys(value).length === 0;
}

const any: Rule = (value) => value;

const empty: Rule = (value, name) => {
  if (!isEmpty(value)) throw new Denied(`Cagemate 不允许设置 ${name}`);
  return value;
};

const oneOf =
  (...allowed: unknown[]): Rule =>
  (value, name) => {
    if (value !== undefined && value !== null && !allowed.includes(value)) throw new Denied(`Cagemate 不允许 ${name}=${JSON.stringify(value)}`);
    return value;
  };

/** 按字段表逐个校验，表里没有的字段直接拒绝。 */
export function shape(value: unknown, rules: Record<string, Rule>, name: string): Json {
  if (!isObject(value)) throw new Denied(`请求体格式错误：${name}`, 400);
  const out: Json = {};
  for (const [key, item] of Object.entries(value)) {
    if (!Object.hasOwn(rules, key)) {
      if (isEmpty(item)) continue;
      throw new Denied(`Cagemate 不支持的字段：${name}.${key}`);
    }
    out[key] = rules[key]!(item, `${name}.${key}`);
  }
  return out;
}

const object =
  (rules: Record<string, Rule>): Rule =>
  (value, name) =>
    value === undefined || value === null ? value : shape(value, rules, name);

const list =
  (rule: Rule): Rule =>
  (value, name) => {
    if (value === undefined || value === null) return value;
    if (!Array.isArray(value)) throw new Denied(`请求体格式错误：${name}`, 400);
    return value.map((item) => rule(item, name));
  };

const map =
  (rule: Rule): Rule =>
  (value, name) => {
    if (value === undefined || value === null) return value;
    if (!isObject(value)) throw new Denied(`请求体格式错误：${name}`, 400);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rule(item, `${name}.${key}`)]));
  };

const text: Rule = (value, name) => {
  if (value !== undefined && value !== null && typeof value !== "string") throw new Denied(`请求体格式错误：${name}`, 400);
  return value;
};

export interface PolicyHost {
  /** 已共享给虚拟机的项目目录（真实路径）。 */
  shared(): string[];
  /** 虚拟机能不能用这个网络。 */
  ownsNetwork(ref: string): Promise<boolean>;
  /** 解析容器引用；虚拟机不能操作的容器返回 undefined。 */
  ownedContainer(ref: string): Promise<string | undefined>;
  /** 卷不存在时带归属标签创建；存在但虚拟机不能用时拒绝。 */
  claimVolume(name: string): Promise<void>;
}

const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]+$/;
const BIND_OPTIONS = new Set(["ro", "rw", "z", "Z", "cached", "delegated", "consistent", "nocopy"]);

const endpoint = object({
  IPAMConfig: object({ IPv4Address: text, IPv6Address: text, LinkLocalIPs: list(text) }),
  Links: empty,
  Aliases: list(text),
  NetworkID: text,
  EndpointID: empty,
  Gateway: empty,
  IPAddress: empty,
  IPPrefixLen: empty,
  IPv6Gateway: empty,
  GlobalIPv6Address: empty,
  GlobalIPv6PrefixLen: empty,
  MacAddress: text,
  DriverOpts: empty,
  DNSNames: list(text),
  GwPriority: any,
});

const mount = object({
  Type: oneOf("bind", "volume", "tmpfs"),
  Source: text,
  Target: text,
  ReadOnly: any,
  Consistency: any,
  BindOptions: object({
    Propagation: oneOf("", "rprivate"),
    NonRecursive: any,
    CreateMountpoint: any,
    ReadOnlyNonRecursive: any,
    ReadOnlyForceRecursive: any,
  }),
  VolumeOptions: object({ NoCopy: any, Labels: map(text), DriverConfig: empty, Subpath: text }),
  TmpfsOptions: object({ SizeBytes: any, Mode: any, Options: empty }),
});

const hostConfig: Record<string, Rule> = {
  Binds: list(text),
  Mounts: list(mount),
  NetworkMode: text,
  PortBindings: map(list(object({ HostIp: text, HostPort: text }))),
  RestartPolicy: object({ Name: text, MaximumRetryCount: any }),
  LogConfig: object({ Type: oneOf("", "json-file", "local"), Config: map(text) }),
  IpcMode: oneOf("", "private", "shareable", "none"),
  CgroupnsMode: oneOf("", "private"),
  Runtime: oneOf("", "runc"),
  SecurityOpt: list(oneOf("no-new-privileges", "no-new-privileges:true")),
  Privileged: empty,
  CapAdd: empty,
  Devices: empty,
  DeviceRequests: empty,
  DeviceCgroupRules: empty,
  VolumesFrom: empty,
  VolumeDriver: oneOf("", "local"),
  Links: empty,
  Sysctls: empty,
  CgroupParent: empty,
  Cgroup: empty,
  StorageOpt: empty,
  MaskedPaths: empty,
  ReadonlyPaths: empty,
  Annotations: empty,
  ContainerIDFile: empty,
  PidMode: empty,
  UTSMode: empty,
  UsernsMode: empty,
  Isolation: oneOf("", "default"),
  PublishAllPorts: empty,
  AutoRemove: any,
  CapDrop: any,
  ConsoleSize: any,
  Dns: any,
  DnsOptions: any,
  DnsSearch: any,
  ExtraHosts: any,
  GroupAdd: any,
  OomScoreAdj: any,
  ReadonlyRootfs: any,
  ShmSize: any,
  Tmpfs: any,
  Init: any,
  CpuShares: any,
  Memory: any,
  NanoCpus: any,
  BlkioWeight: any,
  BlkioWeightDevice: empty,
  BlkioDeviceReadBps: empty,
  BlkioDeviceWriteBps: empty,
  BlkioDeviceReadIOps: empty,
  BlkioDeviceWriteIOps: empty,
  CpuPeriod: any,
  CpuQuota: any,
  CpuRealtimePeriod: any,
  CpuRealtimeRuntime: any,
  CpusetCpus: any,
  CpusetMems: any,
  MemoryReservation: any,
  MemorySwap: any,
  MemorySwappiness: any,
  OomKillDisable: empty,
  PidsLimit: any,
  Ulimits: any,
  CpuCount: any,
  CpuPercent: any,
  IOMaximumIOps: any,
  IOMaximumBandwidth: any,
  KernelMemory: empty,
  KernelMemoryTCP: empty,
};

const containerConfig: Record<string, Rule> = {
  Hostname: any,
  Domainname: any,
  User: any,
  AttachStdin: any,
  AttachStdout: any,
  AttachStderr: any,
  ExposedPorts: any,
  Tty: any,
  OpenStdin: any,
  StdinOnce: any,
  Env: any,
  Cmd: any,
  Healthcheck: any,
  ArgsEscaped: any,
  Image: text,
  Volumes: any,
  WorkingDir: any,
  Entrypoint: any,
  NetworkDisabled: any,
  MacAddress: any,
  OnBuild: any,
  Labels: map(text),
  StopSignal: any,
  StopTimeout: any,
  Shell: any,
  HostConfig: object(hostConfig),
  NetworkingConfig: object({ EndpointsConfig: map(endpoint) }),
};

async function checkNetwork(name: string, host: PolicyHost): Promise<void> {
  if (["", "default", "bridge", "none"].includes(name)) return;
  if (name.startsWith("container:")) {
    if (await host.ownedContainer(name.slice("container:".length))) return;
  } else if (name !== "host" && (await host.ownsNetwork(name))) {
    return;
  }
  throw new Denied(`Cagemate 不允许使用网络 ${name}，只能用默认网络或虚拟机里创建的网络`);
}

interface BindSpec {
  source: string;
  target: string;
  options: string[];
}

function sharedSource(source: string, roots: string[]): string {
  try {
    return resolveShared(source, roots);
  } catch (err) {
    throw new Denied((err as Error).message);
  }
}

function parseBind(spec: string): BindSpec {
  const parts = spec.split(":");
  if (parts.length < 2 || parts.length > 3) throw new Denied(`挂载格式不支持：${spec}`, 400);
  const options = parts[2] ? parts[2].split(",") : [];
  if (options.some((item) => !BIND_OPTIONS.has(item))) throw new Denied(`Cagemate 不允许的挂载选项：${parts[2]}`);
  return { source: parts[0]!, target: parts[1]!, options };
}

/** 校验并改写创建容器的请求：路径换成真实路径、端口只监听回环、打归属标签。 */
export async function checkContainerCreate(body: unknown, host: PolicyHost): Promise<Json> {
  const out = shape(body, containerConfig, "Config");
  const config = (out.HostConfig ?? {}) as Json;
  let hasBind = false;

  const binds: string[] = [];
  for (const spec of (config.Binds ?? []) as string[]) {
    const bind = parseBind(spec);
    if (bind.source.startsWith("/")) {
      bind.source = sharedSource(bind.source, host.shared());
      hasBind = true;
    } else if (VOLUME_NAME.test(bind.source)) {
      await host.claimVolume(bind.source);
    } else {
      throw new Denied(`挂载来源无效：${bind.source}`, 400);
    }
    binds.push([bind.source, bind.target, ...(bind.options.length ? [bind.options.join(",")] : [])].join(":"));
  }
  if (config.Binds) config.Binds = binds;

  for (const item of (config.Mounts ?? []) as Json[]) {
    const source = (item.Source ?? "") as string;
    if (item.Type === "bind") {
      item.Source = sharedSource(source, host.shared());
      hasBind = true;
    } else if (item.Type === "volume") {
      if (source) {
        if (!VOLUME_NAME.test(source)) throw new Denied(`卷名无效：${source}`, 400);
        await host.claimVolume(source);
      }
    } else if (item.Type !== "tmpfs" || source) {
      throw new Denied("挂载类型无效", 400);
    }
  }

  // 自动重启会绕过启动前的路径复查（目录可能已被换成软链）。
  if (hasBind) config.RestartPolicy = { Name: "no", MaximumRetryCount: 0 };

  for (const bindings of Object.values((config.PortBindings ?? {}) as Record<string, Json[] | null>)) {
    for (const item of bindings ?? []) item.HostIp = "127.0.0.1";
  }

  await checkNetwork((config.NetworkMode ?? "") as string, host);
  const endpoints = ((out.NetworkingConfig as Json | undefined)?.EndpointsConfig ?? {}) as Json;
  for (const name of Object.keys(endpoints)) await checkNetwork(name, host);

  out.HostConfig = config;
  out.Labels = { ...(out.Labels as Json | undefined), [CONTAINER_LABEL]: "1" };
  return out;
}

function bindSources(inspect: Json): string[] {
  const config = (inspect.HostConfig ?? {}) as Json;
  return [
    ...((config.Binds ?? []) as string[]).map((spec) => spec.split(":")[0]!).filter((item) => item.startsWith("/")),
    ...((config.Mounts ?? []) as Json[]).filter((item) => item.Type === "bind").map((item) => String(item.Source)),
  ];
}

const within = (target: string, dir: string) => {
  const rel = path.relative(dir, target);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
};

const SECRET_DIRS = [".ssh", ".aws", ".kube", ".gnupg", ".docker", ".config", ".cagemate", ".cagee"];
const DOCKER_SOCKETS = ["/var/run/docker.sock", "/run/docker.sock"];

/** 进得去就等于拿到本机控制权或密钥的容器：特权、宿主进程空间、危险能力、挂载了 Docker 套接字、家目录或密钥目录。 */
export function elevated(inspect: Json, home: string): boolean {
  const config = (inspect.HostConfig ?? {}) as Json;
  const capabilities = ((config.CapAdd ?? []) as string[]).map((item) => item.replace(/^CAP_/, ""));
  // Docker Desktop 报告的来源可能带 /host_mnt 前缀。
  const sources = [...bindSources(inspect), ...((inspect.Mounts ?? []) as Json[]).filter((item) => item.Type === "bind").map((item) => String(item.Source))].map(
    (source) => source.replace(/^\/host_mnt(?=\/)/, ""),
  );
  return (
    !!config.Privileged ||
    config.PidMode === "host" ||
    capabilities.some((item) => item === "ALL" || item === "SYS_ADMIN") ||
    sources.some(
      (source) =>
        source.endsWith("docker.sock") ||
        [home, ...DOCKER_SOCKETS].some((target) => within(target, source)) ||
        SECRET_DIRS.some((name) => within(source, path.join(home, name))),
    )
  );
}

/** 启动本机原有容器前：项目目录里的挂载来源不能已被换成指向目录外的软链。 */
export function checkExistingMounts(inspect: Json, roots: string[]): void {
  for (const source of bindSources(inspect)) {
    if (roots.some((root) => within(source, root))) sharedSource(source, roots);
  }
}

/** 启动前复查虚拟机所建容器的挂载来源。 */
export function checkMountsStillShared(inspect: Json, roots: string[]): void {
  for (const source of bindSources(inspect)) {
    if (sharedSource(source, roots) !== source) throw new Denied(`挂载目录已发生变化，请删除容器后重新创建：${source}`);
  }
}

export function checkExecCreate(body: unknown): Json {
  return shape(
    body,
    {
      AttachStdin: any,
      AttachStdout: any,
      AttachStderr: any,
      Detach: any,
      DetachKeys: any,
      Tty: any,
      Env: any,
      Cmd: any,
      Privileged: empty,
      User: any,
      WorkingDir: any,
      ConsoleSize: any,
    },
    "Exec",
  );
}

export function checkExecStart(body: unknown): Json {
  return shape(body, { Detach: any, Tty: any, ConsoleSize: any }, "ExecStart");
}

export function checkNetworkCreate(body: unknown): Json {
  const out = shape(
    body,
    {
      Name: text,
      CheckDuplicate: any,
      Driver: oneOf("", "bridge"),
      Internal: any,
      Attachable: any,
      Ingress: empty,
      EnableIPv4: any,
      EnableIPv6: any,
      IPAM: object({
        Driver: oneOf("", "default"),
        Options: empty,
        Config: list(object({ Subnet: text, IPRange: text, Gateway: text, AuxiliaryAddresses: map(text) })),
      }),
      Options: empty,
      Labels: map(text),
      Scope: oneOf("", "local"),
      ConfigOnly: empty,
      ConfigFrom: empty,
    },
    "Network",
  );
  out.Labels = { ...(out.Labels as Json | undefined), [NETWORK_LABEL]: "1" };
  return out;
}

export function checkVolumeCreate(body: unknown): Json {
  const out = shape(
    body,
    { Name: text, Driver: oneOf("", "local"), DriverOpts: empty, Labels: map(text), ClusterVolumeSpec: empty },
    "Volume",
  );
  out.Labels = { ...(out.Labels as Json | undefined), [VOLUME_LABEL]: "1" };
  return out;
}

export function checkNetworkAttach(body: unknown): Json {
  return shape(body, { Container: text, EndpointConfig: endpoint, Force: any }, "NetworkAttach");
}
