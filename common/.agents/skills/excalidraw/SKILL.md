---
name: excalidraw
description: Draw diagrams in Excalidraw's hand-drawn style from a small JSON spec, producing an inline SVG for pages, a ready HTML figure, and an editable .excalidraw scene. Use whenever a page, artifact, explainer, report, design doc, tutorial, or README you are making would include a diagram (architecture, data or request flow, pipeline, state machine, before/after, decision tree), when the user asks for Excalidraw diagrams or files, or mentions Excalidraw in any form.
---

# Excalidraw diagrams

Every diagram starts as one JSON spec.
The script lays it out on a grid, refuses a spec that would draw something hard to read, and writes three files next to each other:

- `<name>.svg`: the drawing, in Excalidraw's own palette, rough strokes, and Excalifont.
- `<name>.figure.html`: the SVG in a `<figure>` with its caption and a button that copies the editable scene.
- `<name>.excalidraw`: the same diagram as a real Excalidraw scene, labels bound to their shapes and arrows bound to both ends, so it stays editable.

## 1. Decide what to draw

- Write the caption first: the one claim the diagram makes. If a sentence says it as fast, write the sentence and skip the diagram.
- Draw the mechanism the reader would otherwise assemble from prose: the path a request takes, the boundary it crosses, the edge an option adds or removes.
- Keep each diagram to about 3-10 nodes. A bigger subject gets an overview plus one diagram per part, not one crowded drawing.
- Node labels are a word or three. Explanations go in the caption or the prose around it.
- Label arrows with what moves or happens: "writes", "polls every 30s", "on miss".
- Use color only when it means something, and say what in the legend. The script rejects a color the legend does not explain.
- Flows read left to right, layers top to bottom. To compare options, draw each as a group side by side.

## 2. Write the spec

Save it as `<name>.json` where the outputs belong: beside the page or doc, or in a scratch folder.
`scripts/example.json` is a complete spec:

```json
{
  "caption": "A read checks the cache first and falls back to the database on a miss",
  "nodes": [
    { "id": "client", "label": "Client", "at": [0, 1], "shape": "ellipse" },
    { "id": "api", "label": "API server", "at": [1.3, 1], "color": "blue" },
    { "id": "cache", "label": "Cache", "at": [2.6, 0.2], "color": "yellow" },
    { "id": "db", "label": "Database", "at": [2.6, 1.8], "color": "green" }
  ],
  "edges": [
    { "from": "client", "to": "api", "label": "GET /item" },
    { "from": "api", "to": "cache", "label": "1. look up" },
    { "from": "api", "to": "db", "label": "2. on miss", "dashed": true },
    { "from": "db", "to": "cache", "label": "fill", "color": "green" }
  ],
  "groups": [{ "label": "Private network", "nodes": ["api", "cache", "db"] }],
  "legend": { "blue": "Our code", "yellow": "In memory", "green": "Durable storage" }
}
```

| Field | Meaning |
| --- | --- |
| `caption` | Required. The claim; becomes the SVG's accessible name and the figure caption. |
| `grid` | `{ "col": 260, "row": 160 }` by default: pixels per grid step. Widen it when labels or arrows are reported cramped. |
| `nodes[]` | `id`, `label` (`\n` breaks lines), `at: [col, row]` (fractions allowed) for the center, optional `shape` (`box`, `ellipse`, `diamond`), `color`, `width` (minimum px). Boxes grow to fit their label. |
| `edges[]` | `from`, `to`, optional `label`, `color`, `dashed`, `both` (arrowheads at both ends), `bend` (px the middle bows sideways; a pair of edges between the same nodes in opposite directions curve apart when both get the same `bend`). |
| `groups[]` | `label`, `nodes` (ids), optional `color`: a dashed frame around those nodes with the label above it. |
| `notes[]` | `text`, `at`: a free annotation. |
| `legend` | Color name to meaning, drawn under the diagram. |

Colors are Excalidraw's: `red`, `orange`, `yellow`, `green`, `teal`, `blue`, `violet`, `pink`, `gray`.
A colored node gets the light shade as fill and the dark shade as outline; a colored edge or group uses the dark shade.

## 3. Render

```bash
S=~/.agents/skills/excalidraw/scripts
pnpm -C "$S" install --frozen-lockfile --silent
node "$S/excalidraw.ts" path/to/<name>.json --out path/to/dir
```

The script needs Node 24 or later and pnpm.
The install is a no-op once it has run; if it cannot run here (no network, or the skills folder is read-only), ask the user to run it once.
On success it prints the three output paths and the drawing's size as JSON.
On a bad spec it exits 1 and lists every problem: overlapping nodes or labels, an arrow too short for its label, an arrow cutting through another node, a color missing from the legend, unknown ids or fields.
Fix the spec and run again: move nodes, widen `grid`, shorten labels, or bend an edge around an obstacle.
Never shrink text or hand-edit the outputs to get past a problem; the next render would undo it.

If you can view images, look at the result before handing it over, for example with `google-chrome --headless=new --screenshot=<name>.png --window-size=<width>,<height> file://<abs path>/<name>.svg`.
Check that the eye follows the flow in reading order and that no arrow crosses another where moving a node would avoid it.

## 4. Put it where it goes

**An HTML page or artifact.**
Paste `<name>.figure.html` where the diagram belongs.
Add this once per page, in the `<head>`, and keep the script at the end of `<body>`:

```html
<style>
@font-face{font-family:Excalifont;src:url(https://cdn.jsdelivr.net/npm/@excalidraw/excalidraw@0.18.1/dist/prod/fonts/Excalifont/Excalifont-Regular-a88b72a24fb54c9f94e3b5fdaa7481c9.woff2) format("woff2");font-display:swap}
.excalidraw-figure{margin:24px 0}
.excalidraw-figure svg{display:block;max-width:100%;height:auto;border-radius:12px}
.excalidraw-figure figcaption{margin-top:8px;font-size:15px}
.excalidraw-figure button{margin-left:8px;font:inherit;font-size:13px;padding:4px 10px;min-height:32px;cursor:pointer}
/* Excalidraw's own dark mode: invert, then turn the hues back. */
:root[data-theme=dark] .excalidraw-figure svg{filter:invert(93%) hue-rotate(180deg)}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]) .excalidraw-figure svg{filter:invert(93%) hue-rotate(180deg)}}
</style>
```

```html
<script>
for (const button of document.querySelectorAll("[data-excalidraw-scene]")) {
  button.addEventListener("click", async () => {
    const scene = button.closest("figure").querySelector('script[type="application/json"]').textContent;
    try {
      await navigator.clipboard.writeText(scene);
      button.textContent = "Copied: paste it into excalidraw.com";
    } catch {
      button.textContent = "Copy failed: open the .excalidraw file instead";
    }
  });
}
</script>
```

The copy button is how a reader gets the editable scene where the page cannot offer downloads, as in sandboxed artifact viewers.
Excalidraw turns a pasted scene into editable shapes.
A page served beside its files can also link `<name>.excalidraw` with `<a href="<name>.excalidraw" download>`.

**Markdown (READMEs, wikis, pull requests).**
Embed `<name>.svg` as an image and keep `<name>.excalidraw` beside it so the next person can edit the source.
An SVG shown as an image cannot load Excalifont, so labels fall back to a system handwriting font and may sit slightly off-center in their boxes.

**The user wants files to edit or paste elsewhere.**
Hand over the `.excalidraw` paths.
They open at excalidraw.com through Open in the menu, or by dropping the file on the canvas.
