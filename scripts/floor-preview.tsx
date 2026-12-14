// Renders the floor client's real components with the sample floor
// (tests/floor/sample-floor.ts) into one self-contained HTML file, for
// design review and screenshots: `node --import tsx scripts/floor-preview.tsx out.html`.
// Needs `npm run build:floor` first for the stylesheet and fonts.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { renderToString } from "preact-render-to-string";
import { seedSampleFloor } from "../tests/floor/sample-floor.ts";
import { projectFactoryState } from "../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../cli/src/readmodel/load.ts";
import { floorViewFor } from "../cli/src/floor/view.ts";
import { Frame } from "../floor-client/src/components/Shell.tsx";
import { FloorView } from "../floor-client/src/components/App.tsx";

const out = process.argv[2];
if (!out) throw new Error("usage: floor-preview.tsx <out.html>");
const assets = resolve(import.meta.dirname, "..", "factory", "floor", "assets");
const root = mkdtempSync(join(tmpdir(), "tera-preview-"));
try {
  seedSampleFloor(root);
  const view = floorViewFor(projectFactoryState(loadFactoryEvents(root), { now: new Date() }), ["engineering_lead"], () => ({}));
  const me = { id: "priya", roles: ["engineering_lead"], provider: "local", banner: "Local sign-in, for development only." } as const;
  const body = renderToString(<Frame me={me}><FloorView feed={{ kind: "live", view, receivedAt: Date.now() }} /></Frame>);
  const css = readFileSync(join(assets, "app.css"), "utf8").replaceAll("/assets/fonts/", `file://${assets}/fonts/`);
  writeFileSync(out, `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><style>${css}</style></head><body>${body}</body></html>`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
