// 3D frames are kept under a fingerprint of what the camera sees: a new version reuses the frames that didn't change
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SCENE3D = new URL("../scripts/blender/scene3d.py", import.meta.url).pathname;
const hasBpy = spawnSync("python3", ["-c", "import bpy"]).status === 0;
test("a changed last scene reuses the frames of the scenes before it", { skip: !hasBpy && "no bpy (pip install bpy)", timeout: 300e3 }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fc-"));
  try {
    const v1 = { palette: { bg: "#1a1030", accent: "#ff5fd2" }, objects: [{ id: "box", shape: "roundcube", size: 1, pos: [0, 0, 0.5] }, { id: "ball", shape: "sphere", size: 0.6, pos: [1.5, 0, 0.4] }],
      shots: [{ show: ["box"] }, { show: ["ball"], highlight: "ball" }, { spin: "box" }], durations: [1, 1, 1], fps: 12, width: 72, height: 128, samples: 1, cpu: true };
    const v2 = { ...v1, shots: [...v1.shots.slice(0, 2), { spin: "ball", highlight: "box" }] };
    const run = (plan, out) => {
      writeFileSync(path.join(dir, out + ".json"), JSON.stringify(plan));
      const r = spawnSync("python3", [SCENE3D, path.join(dir, out + ".json"), path.join(dir, out), "--cpu", `--cache=${path.join(dir, "cache")}`], { encoding: "utf8" });
      const m = (r.stdout + r.stderr).match(/REUSED: (\d+) of (\d+)/);
      assert.ok(m, (r.stdout + r.stderr).slice(-500));
      assert.equal(readdirSync(path.join(dir, out)).length, +m[2]);
      return +m[1];
    };
    assert.equal(run(v1, "a"), 0);
    assert.equal(run(v1, "b"), 36, "the same plan again: nothing drawn");
    const n = run(v2, "c");
    assert.ok(n >= 20 && n < 36, `only the changed scene is drawn again (reused ${n})`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
