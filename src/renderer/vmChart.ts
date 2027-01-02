// 虚拟机页的趋势曲线：节点只建一次，悬停时显示对应采样的数值和时间。
import { h } from "./dom";
import { chartIndex, chartPoints, duration } from "./vmFormat";

const SVG = "http://www.w3.org/2000/svg";
const W = 200;
const H = 40;

function svgNode<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

export interface Chart {
  node: HTMLElement;
  update(values: number[]): void;
}

export function chart(options: { slots: number; floor: number; stepMs: number; format: (value: number) => string }): Chart {
  const area = svgNode("polygon", { class: "vm-chart-area" });
  const line = svgNode("polyline", { class: "vm-chart-line", "vector-effect": "non-scaling-stroke" });
  const svg = svgNode("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", "aria-hidden": "true" });
  svg.append(area, line);
  const cursor = h("i", { class: "vm-chart-cursor", hidden: true });
  const dot = h("i", { class: "vm-chart-dot", hidden: true });
  const tip = h("span", { class: "vm-chart-tip", hidden: true });
  const waiting = h("span", { class: "vm-chart-wait", textContent: "正在采集趋势" });
  const node = h("div", { class: "vm-chart" }, svg, waiting, cursor, dot, tip);

  let values: number[] = [];
  let points: [number, number][] = [];
  let ratio: number | undefined;

  const paintHover = () => {
    const index = ratio === undefined ? -1 : chartIndex(ratio, values.length, options.slots);
    const point = points[index];
    cursor.hidden = dot.hidden = tip.hidden = !point;
    if (!point) return;
    const x = (point[0] / W) * 100;
    const y = (point[1] / H) * 100;
    cursor.style.left = dot.style.left = tip.style.left = `${x}%`;
    dot.style.top = `${y}%`;
    tip.style.transform = `translateX(-${x}%)`;
    const ago = ((values.length - 1 - index) * options.stepMs) / 1000;
    tip.textContent = `${options.format(values[index]!)} · ${ago < 1 ? "现在" : `${duration(ago)}前`}`;
  };

  node.addEventListener("mousemove", (event) => {
    const rect = node.getBoundingClientRect();
    ratio = rect.width ? Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) : undefined;
    paintHover();
  });
  node.addEventListener("mouseleave", () => {
    ratio = undefined;
    paintHover();
  });

  return {
    node,
    update(next) {
      values = next;
      waiting.hidden = next.length >= 2;
      if (next.length < 2) {
        points = [];
        area.setAttribute("points", "");
        line.setAttribute("points", "");
        paintHover();
        return;
      }
      points = chartPoints(next, options.slots, Math.max(options.floor, ...next, 1), W, H);
      const path = points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
      line.setAttribute("points", path);
      area.setAttribute("points", `${points[0]![0].toFixed(1)},${H} ${path} ${W},${H}`);
      paintHover();
    },
  };
}
