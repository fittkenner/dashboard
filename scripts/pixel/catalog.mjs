// Writes worker/src/pixelfx-catalog.js: every pixelfx effect (id, loop or one-shot, length, size and what it does,
// shortened) from vendor/pixelfx/docs/CATALOG.md, so the Studio can show Claude the whole library when it plans a
// Pixel video. Run again after pixelfx is updated (the sync workflow does it).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export function catalogLines(md) {
  const out = [];
  for (const line of md.split("\n")) {
    const m = line.match(/^\|\s*[^|]+\|\s*`([a-z]+\/[a-z0-9-]+)`\s*\|\s*(loop|one-shot)\s+([\d.]+)s\s*\|\s*(\d+)×(\d+)\s*\|\s*(.+?)\s*\|\s*$/);
    if (!m) continue;
    const what = m[6].split(/(?<=[.:;])\s/)[0].replace(/[.:;]$/, "").slice(0, 110);
    out.push(`${m[1]} (${m[2] === "loop" ? "loop" : "once"} ${m[3]}s, ${m[4]}×${m[5]}): ${what}`);
  }
  return out;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const lines = catalogLines(readFileSync(path.join(root, "vendor", "pixelfx", "docs", "CATALOG.md"), "utf8"));
  if (lines.length < 100) throw new Error(`only ${lines.length} effects found in CATALOG.md: its format changed`);
  writeFileSync(path.join(root, "worker", "src", "pixelfx-catalog.js"),
    `// Made by scripts/pixel/catalog.mjs from vendor/pixelfx/docs/CATALOG.md (pixelfx, MIT, github.com/patch-gg/pixelfx). Don't edit.\nexport const PIXELFX_COUNT = ${lines.length};\nexport const PIXELFX_CATALOG = ${JSON.stringify(lines.join("\n"))};\n`);
  console.log(`${lines.length} effects`);
}
