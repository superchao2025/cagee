// 设置页“虚拟机”：资源分配和端口映射。
import { ArrowRight, ArrowRightLeft, Cable, Cpu, HardDrive, MemoryStick, type IconNode } from "lucide";
import type { Status } from "../core/daemon";
import { h, keyed, toast } from "./dom";
import { apply, button, card, chip, emptyLine, frame, glyph, page, row, saveBar, section, slot, toggle } from "./settingsUi";
import { putConfig, show } from "./store";

interface Draft {
  cpus: number;
  memory: number;
  disk: number;
  swap: number;
}

let kept: { base: string; draft: Draft } | undefined;

interface Slider {
  node: HTMLElement;
  set(value: number): void;
  limit(max: number): void;
  valid(): boolean;
}

function slider(options: { icon: IconNode; title: string; desc: string; unit: string; min: number; max: number; value: number; off?: boolean; onchange: (value: number) => void }): Slider {
  let max = options.max;
  let value = options.value;
  const range = h("input", { type: "range", class: "set-range", min: String(options.min), max: String(max), step: "1", value: String(value) });
  const number = h("input", { type: "number", class: "set-number", min: String(options.min), max: String(max), step: "1", value: String(value) });
  range.setAttribute("aria-label", options.title);
  number.setAttribute("aria-label", options.title);
  const bounds = h("span", { class: "set-note" });
  const valid = () => Number.isInteger(value) && value >= options.min && value <= max;
  const paint = () => {
    const span = max - options.min;
    range.style.setProperty("--fill", `${span > 0 ? Math.max(0, Math.min(100, ((value - options.min) / span) * 100)) : 100}%`);
    range.disabled = span <= 0;
    bounds.textContent = options.off && value === 0 ? "已关闭" : `${options.min}–${max} ${options.unit}`;
    number.classList.toggle("invalid", !valid());
  };
  range.addEventListener("input", () => {
    value = Number(range.value);
    number.value = range.value;
    paint();
    options.onchange(value);
  });
  number.addEventListener("input", () => {
    value = number.value === "" ? NaN : Number(number.value);
    if (Number.isFinite(value)) range.value = number.value;
    paint();
    options.onchange(value);
  });
  paint();
  return {
    node: h(
      "div",
      { class: "set-row set-slider" },
      glyph(options.icon),
      h("div", { class: "set-text" }, h("div", { class: "set-title" }, h("span", { class: "set-title-text", textContent: options.title })), h("div", { class: "set-desc", textContent: options.desc })),
      h("div", { class: "set-slider-track" }, range, bounds),
      h("label", { class: "set-number-box" }, number, h("span", { textContent: options.unit })),
    ),
    set(next) {
      value = next;
      range.value = number.value = String(next);
      paint();
    },
    limit(next) {
      max = next;
      range.max = number.max = String(next);
      range.value = String(value);
      paint();
    },
    valid,
  };
}

function resources(status: Status): HTMLElement[] {
  const { config } = status;
  // 旧守护进程还没有 vmLimits 时，先按当前配置展示，避免设置页渲染失败。
  const limits = status.vmLimits ?? {
    minCpus: 1,
    maxCpus: Math.max(1, config.vm.cpus),
    minMemoryMiB: 2048,
    maxMemoryMiB: Math.max(2048, config.vm.memoryMiB),
    minDiskGiB: config.vm.diskGiB ?? 50,
    maxDiskGiB: Math.max(config.vm.diskGiB ?? 50, 50),
    minSwapGiB: 0,
    maxSwapGiB: Math.max(0, (config.vm.diskGiB ?? 50) - 8),
  };
  const base = JSON.stringify(config.vm);
  const saved: Draft = { cpus: config.vm.cpus, memory: config.vm.memoryMiB / 1024, disk: config.vm.diskGiB ?? 50, swap: config.vm.swapGiB ?? 16 };
  const draft: Draft = kept?.base === base ? { ...kept.draft } : { ...saved };
  const dirty = () => (Object.keys(saved) as (keyof Draft)[]).some((key) => draft[key] !== saved[key]);
  const swapMax = () => Math.max(0, Math.min(64, (draft.disk || limits.minDiskGiB) - 8));

  const change = (key: keyof Draft) => (value: number) => {
    draft[key] = value;
    if (key === "disk") sliders.swap.limit(swapMax());
    sync();
  };
  const sliders: Record<keyof Draft, Slider> = {
    cpus: slider({ icon: Cpu, title: "CPU", desc: "可用的核心数", unit: "核", min: limits.minCpus, max: limits.maxCpus, value: draft.cpus, onchange: change("cpus") }),
    memory: slider({ icon: MemoryStick, title: "内存上限", desc: "按实际用量分配", unit: "G", min: limits.minMemoryMiB / 1024, max: limits.maxMemoryMiB / 1024, value: draft.memory, onchange: change("memory") }),
    disk: slider({ icon: HardDrive, title: "硬盘", desc: "只能扩大", unit: "G", min: limits.minDiskGiB, max: limits.maxDiskGiB, value: draft.disk, onchange: change("disk") }),
    swap: slider({ icon: ArrowRightLeft, title: "交换区", desc: "设为 0 时关闭", unit: "G", min: limits.minSwapGiB, max: swapMax(), value: draft.swap, off: true, onchange: change("swap") }),
  };
  const bar = saveBar({
    hint: "保存后虚拟机会自动重启",
    label: "保存并应用",
    dirty,
    reset: () => {
      Object.assign(draft, saved);
      sliders.swap.limit(swapMax());
      for (const key of Object.keys(sliders) as (keyof Draft)[]) sliders[key].set(draft[key]);
      sync();
    },
    save: async () => {
      if (!Object.values(sliders).every((item) => item.valid())) throw new Error("请填写范围内的整数");
      await putConfig({ vm: { ...config.vm, cpus: draft.cpus, memoryMiB: draft.memory * 1024, diskGiB: draft.disk, swapGiB: draft.swap } });
      kept = undefined;
      toast("已保存");
    },
  });
  function sync(): void {
    kept = dirty() ? { base, draft: { ...draft } } : undefined;
    bar.sync();
  }
  return [
    section(
      "资源",
      { info: "内存是虚拟机可用上限，最多为本机内存的一半，本机按实际用量分配。硬盘只能扩大。交换区为 0 时关闭。保存后会自动重启虚拟机。" },
      card(sliders.cpus.node, sliders.memory.node, sliders.disk.node, sliders.swap.node),
    ),
    bar.node,
  ];
}

function ports(status: Status): HTMLElement {
  const on = status.config.forwardPorts;
  const mapped = status.ports ?? [];
  return section(
    "端口",
    {},
    card(
      row({
        icon: glyph(Cable, on ? "on" : ""),
        title: "端口映射到本机",
        info: "虚拟机端口固定偏移 10000 后映射到本机回环地址；冲突则继续偏移。用本机浏览器打开这些地址时，页面引用的外部资源走本机网络，不经过检查网关。",
        desc: "在 Mac 上访问虚拟机里的服务，端口号加 10000",
        controls: [toggle("端口映射到本机", on, (next) => apply(() => putConfig({ forwardPorts: next })))],
      }),
      on &&
        status.vm.running &&
        (mapped.length
          ? h(
              "div",
              { class: "set-row sub set-ports" },
              ...mapped.map((item) => (item.state === "mapped" && item.host ? chip(`${item.guest} → ${item.host}`, "on") : chip(`${item.guest} 冲突`, "warn"))),
            )
          : emptyLine("虚拟机里暂时没有可映射的端口")),
    ),
  );
}

export function renderVmTab(body: HTMLElement, status: Status): void {
  const at = frame(body, "vm", () =>
    page("虚拟机", "分配给虚拟机的资源和端口访问", [button("运行状态", () => show("vm"), { icon: ArrowRight })], slot("ports"), slot("resources")),
  );
  keyed(at("ports"), [status.config.forwardPorts, status.ports, status.vm.running], () => [ports(status)]);
  keyed(at("resources"), status.config.vm, () => resources(status));
}
