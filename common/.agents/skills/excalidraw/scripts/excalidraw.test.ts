import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { build, type DiagramSpec, SpecError, textWidth } from "./excalidraw.ts";

const example = JSON.parse(readFileSync(new URL("./example.json", import.meta.url), "utf8")) as DiagramSpec;

type El = { id: string; type: string; width: number; containerId?: string | null; boundElements: { id: string; type: string }[] | null };
const elements = (spec: DiagramSpec) => build(spec).scene.elements as unknown as El[];

function problemsOf(spec: DiagramSpec): string[] {
  try {
    build(spec);
  } catch (err) {
    if (err instanceof SpecError) return err.problems;
    throw err;
  }
  return [];
}

const two = (extra: Partial<DiagramSpec> = {}): DiagramSpec => ({
  caption: "a to b",
  nodes: [
    { id: "a", label: "A", at: [0, 0] },
    { id: "b", label: "B", at: [1, 0] },
  ],
  ...extra,
});

describe("build", () => {
  it("labels the svg with the caption for screen readers", () => {
    const { svg } = build(example);
    expect(svg).toContain(`role="img" aria-label="${example.caption}"`);
    expect(svg).toContain(`<title>${example.caption}</title>`);
  });

  it("gives the same output for the same spec", () => {
    expect(build(example)).toEqual(build(example));
  });

  it("binds every label to its shape and every arrow to both ends", () => {
    const els = elements(example);
    const byId = new Map(els.map((e) => [e.id, e]));
    for (const t of els.filter((e) => e.type === "text" && e.containerId)) {
      const container = byId.get(t.containerId ?? "");
      expect(container?.boundElements).toContainEqual({ id: t.id, type: "text" });
    }
    for (const arrow of els.filter((e) => e.type === "arrow")) {
      const a = arrow as El & { startBinding: { elementId: string }; endBinding: { elementId: string } };
      for (const end of [a.startBinding.elementId, a.endBinding.elementId]) {
        expect(byId.get(end)?.boundElements).toContainEqual({ id: arrow.id, type: "arrow" });
      }
    }
  });

  it("sizes a box to fit its longest label line", () => {
    const label = "A rather long component name\nshort";
    const box = elements(two({ nodes: [{ id: "a", label, at: [0, 0] }] })).find((e) => e.id === "node-a");
    expect(box?.width).toBeGreaterThanOrEqual(textWidth("A rather long component name", 20) + 40);
  });

  it("embeds the scene in the figure so no label can end its script block", () => {
    const spec = two({ nodes: [{ id: "a", label: "</script><b>", at: [0, 0] }] });
    const { figure, scene } = build(spec);
    expect(figure.match(/<\/script>/g)).toHaveLength(1);
    const json = /<script type="application\/json">(.*)<\/script>/.exec(figure)?.[1] ?? "";
    expect(JSON.parse(json)).toEqual(scene);
  });

  it("escapes markup in labels", () => {
    const { svg } = build(two({ caption: "a <b> & c", nodes: [{ id: "a", label: "<script>", at: [0, 0] }] }));
    expect(svg).toContain("&lt;script&gt;");
    expect(svg).not.toContain("<script>");
    expect(svg).toContain('aria-label="a &lt;b&gt; &amp; c"');
  });
});

describe("problems", () => {
  it("reports unknown fields", () => {
    expect(problemsOf({ ...two(), title: "x" } as DiagramSpec).join()).toMatch(/title/);
  });

  it("reports duplicate ids and edges to unknown nodes", () => {
    const problems = problemsOf(
      two({
        nodes: [
          { id: "a", label: "A", at: [0, 0] },
          { id: "a", label: "A2", at: [2, 0] },
        ],
        edges: [{ from: "a", to: "ghost" }],
      }),
    );
    expect(problems).toContain('node id "a" is used twice');
    expect(problems).toContain('edge 0 "to" names unknown node "ghost"');
  });

  it("reports overlapping nodes", () => {
    const problems = problemsOf(
      two({
        nodes: [
          { id: "a", label: "A", at: [0, 0] },
          { id: "b", label: "B", at: [0.3, 0] },
        ],
      }),
    );
    expect(problems.join()).toMatch(/node "a" overlaps node "b"/);
  });

  it("requires the legend to explain every color, and only colors in use", () => {
    const problems = problemsOf(
      two({
        nodes: [
          { id: "a", label: "A", at: [0, 0], color: "blue" },
          { id: "b", label: "B", at: [1, 0] },
        ],
        legend: { red: "Broken" },
      }),
    );
    expect(problems).toContain('color "blue" is used but the legend does not say what it means');
    expect(problems).toContain('legend explains "red" but nothing uses it');
  });

  it("reports an edge that cuts through another node", () => {
    const spec = two({
      nodes: [
        { id: "a", label: "A", at: [0, 0] },
        { id: "mid", label: "In the way", at: [1, 0] },
        { id: "b", label: "B", at: [2, 0] },
      ],
      edges: [{ from: "a", to: "b" }],
    });
    expect(problemsOf(spec)).toContain('edge 0 (a -> b) passes through node "mid": move that node or bend the edge');
    expect(problemsOf({ ...spec, edges: [{ from: "a", to: "b", bend: 120 }] })).toEqual([]);
  });

  it("reports an edge too short for its label", () => {
    const spec = two({ grid: { col: 200, row: 160 }, edges: [{ from: "a", to: "b", label: "a fairly long label" }] });
    expect(problemsOf(spec).join()).toMatch(/edge 0 \(a -> b\) is too short for its label/);
    expect(problemsOf({ ...spec, grid: { col: 400, row: 160 } })).toEqual([]);
  });
});
