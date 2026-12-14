#!/usr/bin/env node
// Renders a diagram spec to a hand-drawn SVG and an editable .excalidraw scene.
// Usage: excalidraw.ts <spec.json> [--out <dir>]
// Writes <stem>.svg, <stem>.excalidraw and <stem>.figure.html (the svg, caption and scene for an HTML page).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, extname, join, resolve } from "node:path";
import type { RoughGenerator } from "roughjs/bin/generator.js";
import { z } from "zod";

// roughjs ships CommonJS with typings for an ES default export, so it is loaded through require.
const rough = createRequire(import.meta.url)("roughjs") as { generator(): RoughGenerator };

// Excalidraw's own palette: each color's light shade fills, its dark shade strokes.
const PALETTE = {
  red: ["#ffc9c9", "#e03131"],
  orange: ["#ffd8a8", "#e8590c"],
  yellow: ["#ffec99", "#f08c00"],
  green: ["#b2f2bb", "#2f9e44"],
  teal: ["#96f2d7", "#099268"],
  blue: ["#a5d8ff", "#1971c2"],
  violet: ["#d0bfff", "#6741d9"],
  pink: ["#fcc2d7", "#c2255c"],
  gray: ["#e9ecef", "#343a40"],
} as const;
type ColorName = keyof typeof PALETTE;
const INK = "#1e1e1e";
const PAPER = "#ffffff";
const FONT_STACK = "Excalifont, Virgil, 'Segoe Print', 'Comic Sans MS', cursive";
const EXCALIFONT = 5;
const LINE_HEIGHT = 1.25;
const LABEL_SIZE = 20;
const SMALL_SIZE = 16;
const MARGIN = 40;
const CLEARANCE = 24;
const ARROW_GAP = 6;

// Excalifont advance widths in em for ASCII 0x20-0x7e, measured in Chrome.
const ADVANCE = [
  0.4, 0.31, 0.37, 0.78, 0.72, 0.93, 0.72, 0.22, 0.44, 0.4, 0.52, 0.55, 0.26, 0.41, 0.27, 0.56,
  0.66, 0.43, 0.7, 0.61, 0.58, 0.62, 0.64, 0.56, 0.64, 0.63, 0.26, 0.3, 0.55, 0.55, 0.55, 0.47,
  0.83, 0.68, 0.76, 0.63, 0.78, 0.71, 0.66, 0.78, 0.57, 0.54, 0.57, 0.61, 0.54, 0.77, 0.63, 0.77,
  0.7, 0.77, 0.74, 0.62, 0.86, 0.73, 0.59, 0.79, 0.63, 0.56, 0.83, 0.47, 0.59, 0.5, 0.51, 0.67,
  0.6, 0.58, 0.55, 0.5, 0.6, 0.54, 0.5, 0.55, 0.57, 0.24, 0.33, 0.53, 0.22, 0.66, 0.53, 0.6,
  0.54, 0.54, 0.41, 0.54, 0.55, 0.55, 0.52, 0.69, 0.59, 0.53, 0.57, 0.5, 0.3, 0.54, 0.67,
];

const Color = z.enum(Object.keys(PALETTE) as [ColorName, ...ColorName[]]);
const GridPoint = z.tuple([z.number(), z.number()]);
const Spec = z.strictObject({
  caption: z.string().min(1),
  grid: z
    .strictObject({ col: z.number().positive().default(260), row: z.number().positive().default(160) })
    .default({ col: 260, row: 160 }),
  nodes: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        label: z.string().min(1),
        at: GridPoint,
        shape: z.enum(["box", "ellipse", "diamond"]).default("box"),
        color: Color.optional(),
        width: z.number().positive().optional(),
      }),
    )
    .min(1),
  edges: z
    .array(
      z.strictObject({
        from: z.string(),
        to: z.string(),
        label: z.string().min(1).optional(),
        color: Color.optional(),
        dashed: z.boolean().default(false),
        both: z.boolean().default(false),
        bend: z.number().default(0),
      }),
    )
    .default([]),
  groups: z
    .array(z.strictObject({ label: z.string().min(1), nodes: z.array(z.string()).min(1), color: Color.optional() }))
    .default([]),
  notes: z.array(z.strictObject({ text: z.string().min(1), at: GridPoint })).default([]),
  legend: z.partialRecord(Color, z.string().min(1)).default({}),
});
export type DiagramSpec = z.input<typeof Spec>;
type Parsed = z.output<typeof Spec>;

export class SpecError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join("\n"));
    this.problems = problems;
  }
}

type Pt = [number, number];
type Box = { x: number; y: number; w: number; h: number };
type Shape = "box" | "ellipse" | "diamond";
type PlacedNode = Box & { id: string; label: string; shape: Shape; color: ColorName | undefined };
type PlacedEdge = {
  index: number;
  from: PlacedNode;
  to: PlacedNode;
  points: Pt[];
  label: string | undefined;
  labelBox: Box | undefined;
  color: ColorName | undefined;
  dashed: boolean;
  both: boolean;
};
type PlacedText = Box & { text: string; size: number; align: "left" | "center" };
type PlacedGroup = Box & { label: PlacedText; color: ColorName | undefined; members: Set<string> };

export function textWidth(text: string, size: number): number {
  let em = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    em += code >= 0x20 && code <= 0x7e ? (ADVANCE[code - 0x20] ?? 0.6) : code > 0x2e80 ? 1 : 0.65;
  }
  return em * size;
}

function textBlock(text: string, size: number): { w: number; h: number } {
  const lines = text.split("\n");
  return { w: Math.max(...lines.map((l) => textWidth(l, size))), h: lines.length * size * LINE_HEIGHT };
}

const center = (b: Box): Pt => [b.x + b.w / 2, b.y + b.h / 2];
const overlaps = (a: Box, b: Box, pad: number) =>
  a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad;
const contains = (outer: Box, inner: Box) =>
  inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;

// Liang-Barsky clipping: whether segment a-b enters the box.
function segmentHitsBox(a: Pt, b: Pt, box: Box): boolean {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  let t0 = 0;
  let t1 = 1;
  const sides: [number, number][] = [
    [-dx, a[0] - box.x],
    [dx, box.x + box.w - a[0]],
    [-dy, a[1] - box.y],
    [dy, box.y + box.h - a[1]],
  ];
  for (const [p, q] of sides) {
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const r = q / p;
    if (p < 0) t0 = Math.max(t0, r);
    else t1 = Math.min(t1, r);
    if (t0 > t1) return false;
  }
  return true;
}

// Where a ray from the node's center toward `toward` leaves its outline, pushed out by `gap`.
function boundaryPoint(n: PlacedNode, toward: Pt, gap: number): Pt {
  const [cx, cy] = center(n);
  const dx = toward[0] - cx;
  const dy = toward[1] - cy;
  const len = Math.hypot(dx, dy) || 1;
  const a = n.w / 2;
  const b = n.h / 2;
  const t =
    n.shape === "ellipse"
      ? 1 / Math.hypot(dx / a, dy / b)
      : n.shape === "diamond"
        ? 1 / (Math.abs(dx) / a + Math.abs(dy) / b)
        : Math.min(a / Math.abs(dx || 1e-9), b / Math.abs(dy || 1e-9));
  return [cx + dx * t + (dx / len) * gap, cy + dy * t + (dy / len) * gap];
}

function layout(spec: Parsed) {
  const problems: string[] = [];
  const nodes = new Map<string, PlacedNode>();
  for (const n of spec.nodes) {
    if (nodes.has(n.id)) problems.push(`node id "${n.id}" is used twice`);
    const t = textBlock(n.label, LABEL_SIZE);
    const scale = n.shape === "diamond" ? 2 : n.shape === "ellipse" ? Math.SQRT2 : 1;
    const w = Math.max(n.width ?? 0, (t.w + 40) * scale, 140);
    const h = Math.max((t.h + 28) * scale, 64);
    const cx = n.at[0] * spec.grid.col;
    const cy = n.at[1] * spec.grid.row;
    nodes.set(n.id, { id: n.id, label: n.label, shape: n.shape, color: n.color, x: cx - w / 2, y: cy - h / 2, w, h });
  }
  const node = (id: string, where: string) => {
    const n = nodes.get(id);
    if (!n) problems.push(`${where} names unknown node "${id}"`);
    return n;
  };

  const edges: PlacedEdge[] = [];
  spec.edges.forEach((e, index) => {
    const from = node(e.from, `edge ${index} "from"`);
    const to = node(e.to, `edge ${index} "to"`);
    if (!from || !to) return;
    if (from === to) return void problems.push(`edge ${index} connects "${e.from}" to itself`);
    const [fx, fy] = center(from);
    const [tx, ty] = center(to);
    const len = Math.hypot(tx - fx, ty - fy);
    const mid: Pt = [(fx + tx) / 2 - ((ty - fy) / len) * e.bend, (fy + ty) / 2 + ((tx - fx) / len) * e.bend];
    const start = boundaryPoint(from, e.bend ? mid : [tx, ty], ARROW_GAP);
    const end = boundaryPoint(to, e.bend ? mid : [fx, fy], ARROW_GAP);
    const points: Pt[] = e.bend ? [start, mid, end] : [start, end];
    const at: Pt = e.bend ? mid : [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2];
    let labelBox: Box | undefined;
    if (e.label) {
      const t = textBlock(e.label, SMALL_SIZE);
      labelBox = { x: at[0] - t.w / 2 - 4, y: at[1] - t.h / 2 - 2, w: t.w + 8, h: t.h + 4 };
    }
    // A readable arrow shows some line on both sides of its label, plus the arrowhead.
    let length = 0;
    for (let i = 1; i < points.length; i++) {
      const [a, b] = [points[i - 1] as Pt, points[i] as Pt];
      length += Math.hypot(b[0] - a[0], b[1] - a[1]);
    }
    const ux = Math.abs(end[0] - start[0]) / (Math.hypot(end[0] - start[0], end[1] - start[1]) || 1);
    const labelRun = labelBox ? ux * labelBox.w + Math.sqrt(1 - ux * ux) * labelBox.h : 0;
    if (length < labelRun + 64) {
      problems.push(
        `edge ${index} (${e.from} -> ${e.to}) is too short for ${e.label ? "its label" : "an arrow"}: move the nodes apart or widen the grid`,
      );
    }
    for (const other of nodes.values()) {
      if (other === from || other === to) continue;
      for (let i = 1; i < points.length; i++) {
        if (segmentHitsBox(points[i - 1] as Pt, points[i] as Pt, other)) {
          problems.push(`edge ${index} (${e.from} -> ${e.to}) passes through node "${other.id}": move that node or bend the edge`);
          break;
        }
      }
    }
    edges.push({ index, from, to, points, label: e.label, labelBox, color: e.color, dashed: e.dashed, both: e.both });
  });

  const notes: PlacedText[] = spec.notes.map((n) => {
    const t = textBlock(n.text, SMALL_SIZE);
    const cx = n.at[0] * spec.grid.col;
    const cy = n.at[1] * spec.grid.row;
    return { text: n.text, size: SMALL_SIZE, align: "center", x: cx - t.w / 2, y: cy - t.h / 2, ...t };
  });

  const groups: PlacedGroup[] = [];
  for (const g of spec.groups) {
    const members = g.nodes.map((id) => node(id, `group "${g.label}"`)).filter((n) => n !== undefined);
    if (members.length === 0) continue;
    const x = Math.min(...members.map((m) => m.x)) - CLEARANCE;
    const y = Math.min(...members.map((m) => m.y)) - CLEARANCE;
    const w = Math.max(...members.map((m) => m.x + m.w)) + CLEARANCE - x;
    const h = Math.max(...members.map((m) => m.y + m.h)) + CLEARANCE - y;
    const t = textBlock(g.label, SMALL_SIZE);
    const label: PlacedText = { text: g.label, size: SMALL_SIZE, align: "left", x: x + 8, y: y - t.h - 6, ...t };
    groups.push({ x, y, w, h, label, color: g.color, members: new Set(members.map((m) => m.id)) });
  }

  // Everything that must keep clear space around it, so no label or shape sits on another.
  const solids: { name: string; box: Box }[] = [
    ...[...nodes.values()].map((n) => ({ name: `node "${n.id}"`, box: n as Box })),
    ...edges.flatMap((e) => (e.labelBox ? [{ name: `label "${e.label}" of edge ${e.index}`, box: e.labelBox }] : [])),
    ...notes.map((n) => ({ name: `note "${n.text}"`, box: n as Box })),
    ...groups.map((g) => ({ name: `title of group "${g.label.text}"`, box: g.label as Box })),
  ];
  for (let i = 0; i < solids.length; i++) {
    for (let j = i + 1; j < solids.length; j++) {
      const a = solids[i];
      const b = solids[j];
      if (a && b && overlaps(a.box, b.box, a.name.startsWith("node") && b.name.startsWith("node") ? CLEARANCE : 4)) {
        problems.push(`${a.name} overlaps ${b.name}: move one, shorten a label, or widen the grid`);
      }
    }
  }
  for (const g of groups) {
    for (const n of nodes.values()) {
      if (!g.members.has(n.id) && overlaps(g, n, 0) && !contains(n, g)) {
        problems.push(`group "${g.label.text}" overlaps node "${n.id}", which is not in it`);
      }
    }
  }

  const used = new Set<ColorName>();
  for (const c of [...spec.nodes, ...spec.edges, ...spec.groups].map((x) => x.color)) if (c) used.add(c);
  for (const c of used) {
    if (!spec.legend[c]) problems.push(`color "${c}" is used but the legend does not say what it means`);
  }
  for (const c of Object.keys(spec.legend) as ColorName[]) {
    if (!used.has(c)) problems.push(`legend explains "${c}" but nothing uses it`);
  }
  if (problems.length > 0) throw new SpecError(problems);

  const all: Box[] = [
    ...solids.map((s) => s.box),
    ...groups,
    ...edges.flatMap((e) => e.points.map(([x, y]) => ({ x, y, w: 0, h: 0 }))),
  ];
  const minX = Math.min(...all.map((b) => b.x)) - MARGIN;
  const minY = Math.min(...all.map((b) => b.y)) - MARGIN;
  let maxX = Math.max(...all.map((b) => b.x + b.w)) + MARGIN;
  let maxY = Math.max(...all.map((b) => b.y + b.h)) + MARGIN;

  const legend: { color: ColorName; swatch: Box; text: PlacedText }[] = [];
  let lx = minX + MARGIN;
  for (const [color, meaning] of Object.entries(spec.legend) as [ColorName, string][]) {
    const t = textBlock(meaning, SMALL_SIZE);
    const swatch = { x: lx, y: maxY, w: 22, h: 22 };
    legend.push({ color, swatch, text: { text: meaning, size: SMALL_SIZE, align: "left", x: lx + 30, y: maxY + 11 - t.h / 2, ...t } });
    lx += 30 + t.w + 32;
  }
  if (legend.length > 0) {
    maxY += 22 + MARGIN;
    maxX = Math.max(maxX, lx - 32 + MARGIN);
  }

  return { nodes: [...nodes.values()], edges, notes, groups, legend, frame: { x: minX, y: minY, w: maxX - minX, h: maxY - minY } };
}

type Layout = ReturnType<typeof layout>;

function seedOf(key: string): number {
  let h = 2166136261;
  for (const ch of key) h = Math.imul(h ^ (ch.codePointAt(0) ?? 0), 16777619);
  return (h >>> 0) % 2 ** 31;
}

const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

function roundedRect(b: Box): string {
  const r = Math.min(32, Math.min(b.w, b.h) * 0.25);
  const { x, y, w, h } = b;
  return `M${x + r} ${y}L${x + w - r} ${y}Q${x + w} ${y} ${x + w} ${y + r}L${x + w} ${y + h - r}Q${x + w} ${y + h} ${x + w - r} ${y + h}L${x + r} ${y + h}Q${x} ${y + h} ${x} ${y + h - r}L${x} ${y + r}Q${x} ${y} ${x + r} ${y}`;
}

// Two strokes from the tip, like Excalidraw's "arrow" arrowhead.
function arrowhead(tip: Pt, from: Pt): Pt[][] {
  const angle = Math.atan2(tip[1] - from[1], tip[0] - from[0]);
  const wing = (side: number): Pt => [tip[0] - 16 * Math.cos(angle + side * 0.45), tip[1] - 16 * Math.sin(angle + side * 0.45)];
  return [
    [wing(1), tip],
    [wing(-1), tip],
  ];
}

function renderSvg(l: Layout, caption: string): string {
  const gen = rough.generator();
  const { frame } = l;
  const out: string[] = [];
  // toPaths drops roughjs's strokeLineDash, so dashes are set on the outline paths here.
  const draw = (d: ReturnType<typeof gen.line>, dash?: string) => {
    for (const p of gen.toPaths(d)) {
      const dashed = dash && p.stroke !== "none" ? ` stroke-dasharray="${dash}"` : "";
      out.push(`<path d="${p.d}" stroke="${p.stroke}" stroke-width="${p.strokeWidth}" fill="${p.fill ?? "none"}"${dashed}/>`);
    }
  };
  const opts = (key: string, stroke: string, extra: object = {}) => ({
    seed: seedOf(key),
    roughness: 1,
    stroke,
    strokeWidth: 2,
    fixedDecimalPlaceDigits: 1,
    ...extra,
  });
  const text = (t: PlacedText) => {
    const lines = t.text.split("\n");
    const lh = t.size * LINE_HEIGHT;
    const x = t.align === "center" ? t.x + t.w / 2 : t.x;
    const anchor = t.align === "center" ? "middle" : "start";
    const spans = lines
      .map((line, i) => `<tspan x="${x.toFixed(1)}" y="${(t.y + lh * i + lh / 2).toFixed(1)}">${escapeXml(line)}</tspan>`)
      .join("");
    out.push(`<text font-family="${FONT_STACK}" font-size="${t.size}" fill="${INK}" text-anchor="${anchor}" dominant-baseline="central">${spans}</text>`);
  };

  for (const g of l.groups) {
    const stroke = g.color ? PALETTE[g.color][1] : PALETTE.gray[1];
    draw(gen.path(roundedRect(g), opts(`group:${g.label.text}`, stroke, { disableMultiStroke: true, strokeWidth: 1.5 })), "10 8");
    text(g.label);
  }
  for (const n of l.nodes) {
    const [fill, stroke] = n.color ? PALETTE[n.color] : [undefined, INK];
    const o = opts(`node:${n.id}`, stroke, fill ? { fill, fillStyle: "solid" } : {});
    if (n.shape === "ellipse") draw(gen.ellipse(n.x + n.w / 2, n.y + n.h / 2, n.w, n.h, o));
    else if (n.shape === "diamond")
      draw(gen.polygon([[n.x + n.w / 2, n.y], [n.x + n.w, n.y + n.h / 2], [n.x + n.w / 2, n.y + n.h], [n.x, n.y + n.h / 2]], o));
    else draw(gen.path(roundedRect(n), o));
    const t = textBlock(n.label, LABEL_SIZE);
    const [cx, cy] = center(n);
    text({ text: n.label, size: LABEL_SIZE, align: "center", x: cx - t.w / 2, y: cy - t.h / 2, ...t });
  }
  for (const e of l.edges) {
    const stroke = e.color ? PALETTE[e.color][1] : INK;
    const o = opts(`edge:${e.index}`, stroke, e.dashed ? { disableMultiStroke: true } : {});
    const first = e.points[0] as Pt;
    const last = e.points[e.points.length - 1] as Pt;
    draw(e.points.length === 3 ? gen.curve(e.points, o) : gen.line(first[0], first[1], last[0], last[1], o), e.dashed ? "12 8" : undefined);
    const heads = arrowhead(last, e.points[e.points.length - 2] as Pt);
    if (e.both) heads.push(...arrowhead(first, e.points[1] as Pt));
    for (const head of heads) draw(gen.linearPath(head, opts(`edge:${e.index}:head`, stroke)));
    if (e.label && e.labelBox) {
      const b = e.labelBox;
      out.push(`<rect x="${b.x.toFixed(1)}" y="${b.y.toFixed(1)}" width="${b.w.toFixed(1)}" height="${b.h.toFixed(1)}" fill="${PAPER}"/>`);
      text({ text: e.label, size: SMALL_SIZE, align: "center", x: b.x + 4, y: b.y + 2, w: b.w - 8, h: b.h - 4 });
    }
  }
  for (const n of l.notes) text(n);
  for (const item of l.legend) {
    const [fill, stroke] = PALETTE[item.color];
    draw(gen.rectangle(item.swatch.x, item.swatch.y, item.swatch.w, item.swatch.h, opts(`legend:${item.color}`, stroke, { fill, fillStyle: "solid" })));
    text(item.text);
  }

  const w = frame.w.toFixed(0);
  const h = frame.h.toFixed(0);
  const label = escapeXml(caption);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" class="excalidraw" viewBox="${frame.x.toFixed(0)} ${frame.y.toFixed(0)} ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${label}">`,
    `<title>${label}</title>`,
    `<rect x="${frame.x.toFixed(0)}" y="${frame.y.toFixed(0)}" width="${w}" height="${h}" fill="${PAPER}"/>`,
    ...out,
    `</svg>`,
    "",
  ].join("\n");
}

function renderScene(l: Layout) {
  const elements: Record<string, unknown>[] = [];
  const base = (id: string, type: string, b: Box, stroke: string, extra: Record<string, unknown> = {}) => ({
    id,
    type,
    x: b.x,
    y: b.y,
    width: b.w,
    height: b.h,
    angle: 0,
    strokeColor: stroke,
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    index: null,
    roundness: null,
    seed: seedOf(id),
    version: 1,
    versionNonce: seedOf(`${id}:nonce`),
    isDeleted: false,
    boundElements: null,
    updated: 1,
    link: null,
    locked: false,
    ...extra,
  });
  const textEl = (id: string, t: PlacedText, containerId: string | null) =>
    base(id, "text", t, INK, {
      text: t.text,
      originalText: t.text,
      fontSize: t.size,
      fontFamily: EXCALIFONT,
      textAlign: t.align,
      verticalAlign: containerId ? "middle" : "top",
      containerId,
      autoResize: true,
      lineHeight: LINE_HEIGHT,
    });

  const arrowsOf = new Map<string, { id: string; type: "arrow" }[]>();
  for (const e of l.edges) {
    for (const n of [e.from, e.to]) arrowsOf.set(n.id, [...(arrowsOf.get(n.id) ?? []), { id: `edge-${e.index}`, type: "arrow" }]);
  }

  for (const g of l.groups) {
    const id = `group-${seedOf(g.label.text)}`;
    elements.push(
      base(id, "rectangle", g, g.color ? PALETTE[g.color][1] : PALETTE.gray[1], { strokeStyle: "dashed", strokeWidth: 1, roundness: { type: 3 } }),
      textEl(`${id}-title`, g.label, null),
    );
  }
  for (const n of l.nodes) {
    const id = `node-${n.id}`;
    const [fill, stroke] = n.color ? PALETTE[n.color] : ["transparent", INK];
    const type = n.shape === "box" ? "rectangle" : n.shape;
    const t = textBlock(n.label, LABEL_SIZE);
    const [cx, cy] = center(n);
    elements.push(
      base(id, type, n, stroke, {
        backgroundColor: fill,
        roundness: n.shape === "box" ? { type: 3 } : n.shape === "diamond" ? { type: 2 } : null,
        boundElements: [{ id: `${id}-label`, type: "text" }, ...(arrowsOf.get(n.id) ?? [])],
      }),
      textEl(`${id}-label`, { text: n.label, size: LABEL_SIZE, align: "center", x: cx - t.w / 2, y: cy - t.h / 2, ...t }, id),
    );
  }
  for (const e of l.edges) {
    const id = `edge-${e.index}`;
    const [x0, y0] = e.points[0] as Pt;
    const points = e.points.map(([x, y]) => [x - x0, y - y0]);
    const xs = points.map((p) => p[0] ?? 0);
    const ys = points.map((p) => p[1] ?? 0);
    const b = { x: x0, y: y0, w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
    elements.push(
      base(id, "arrow", b, e.color ? PALETTE[e.color][1] : INK, {
        strokeStyle: e.dashed ? "dashed" : "solid",
        roundness: e.points.length === 3 ? { type: 2 } : null,
        boundElements: e.labelBox ? [{ id: `${id}-label`, type: "text" }] : null,
        points,
        lastCommittedPoint: null,
        startBinding: { elementId: `node-${e.from.id}`, focus: 0, gap: ARROW_GAP },
        endBinding: { elementId: `node-${e.to.id}`, focus: 0, gap: ARROW_GAP },
        startArrowhead: e.both ? "arrow" : null,
        endArrowhead: "arrow",
        elbowed: false,
      }),
    );
    if (e.label && e.labelBox) {
      const lb = e.labelBox;
      elements.push(textEl(`${id}-label`, { text: e.label, size: SMALL_SIZE, align: "center", x: lb.x + 4, y: lb.y + 2, w: lb.w - 8, h: lb.h - 4 }, id));
    }
  }
  l.notes.forEach((n, i) => elements.push(textEl(`note-${i}`, n, null)));
  for (const item of l.legend) {
    const [fill, stroke] = PALETTE[item.color];
    elements.push(
      base(`legend-${item.color}`, "rectangle", item.swatch, stroke, { backgroundColor: fill }),
      textEl(`legend-${item.color}-text`, item.text, null),
    );
  }
  return {
    type: "excalidraw",
    version: 2,
    source: "https://excalidraw.com",
    elements,
    appState: { viewBackgroundColor: PAPER, gridSize: 20 },
    files: {},
  };
}

export function build(input: unknown): {
  svg: string;
  scene: ReturnType<typeof renderScene>;
  figure: string;
  width: number;
  height: number;
} {
  const parsed = Spec.safeParse(input);
  if (!parsed.success) {
    throw new SpecError(parsed.error.issues.map((i) => `${i.path.join(".") || "spec"}: ${i.message}`));
  }
  const l = layout(parsed.data);
  const svg = renderSvg(l, parsed.data.caption);
  const scene = renderScene(l);
  // The scene rides along for the page's copy button; \u003c keeps "</script>" in a label from ending the block.
  const figure = [
    `<figure class="excalidraw-figure">`,
    svg.trimEnd(),
    `<figcaption>${escapeXml(parsed.data.caption)} <button type="button" data-excalidraw-scene>Copy as Excalidraw scene</button></figcaption>`,
    `<script type="application/json">${JSON.stringify(scene).replace(/</g, "\\u003c")}</script>`,
    `</figure>`,
    "",
  ].join("\n");
  return { svg, scene, figure, width: Math.round(l.frame.w), height: Math.round(l.frame.h) };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const outAt = args.indexOf("--out");
  const outDir = resolve(outAt >= 0 ? (args[outAt + 1] ?? ".") : ".");
  const specPath = args.find((a, i) => !a.startsWith("--") && i !== outAt + 1);
  if (!specPath) {
    console.error("usage: excalidraw.ts <spec.json> [--out <dir>]");
    process.exit(2);
  }
  try {
    const { svg, scene, figure, width, height } = build(JSON.parse(readFileSync(specPath, "utf8")));
    const stem = basename(specPath, extname(specPath));
    mkdirSync(outDir, { recursive: true });
    const svgPath = join(outDir, `${stem}.svg`);
    const scenePath = join(outDir, `${stem}.excalidraw`);
    writeFileSync(svgPath, svg);
    const figurePath = join(outDir, `${stem}.figure.html`);
    writeFileSync(scenePath, `${JSON.stringify(scene, null, 2)}\n`);
    writeFileSync(figurePath, figure);
    console.log(JSON.stringify({ svg: svgPath, excalidraw: scenePath, figure: figurePath, width, height }));
  } catch (err) {
    if (!(err instanceof SpecError)) throw err;
    console.error(`${specPath} has problems:\n${err.problems.map((p) => `- ${p}`).join("\n")}`);
    process.exit(1);
  }
}
