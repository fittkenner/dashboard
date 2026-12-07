// Pure helpers of the video maker (scripts/render.mjs), kept apart so the tests can check them without rendering.
import { createHash } from "node:crypto";

// The same sentence in the same voice is the same take (Studio computes the same fingerprint)
export const takeHash = (voice, text) => createHash("sha256").update(`mark:${voice}|${String(text).replace(/\s+/g, " ").trim()}`).digest("hex");

// Your own recording: the whole narration in one file. Each scene gets a share of it by how many words it says,
// so the pictures and subtitles follow your pace instead of the script's guess.
export function splitByWords(scenes, total) {
  const w = scenes.map(s => (String(s.say || "").match(/\S+/g) || []).length + 1), sum = w.reduce((a, b) => a + b, 0);
  return w.map(x => total * x / sum);
}
