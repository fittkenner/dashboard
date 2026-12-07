// A long Pixel video written in parts, at the same time (like a small studio): one Claude designs what every scene
// shares (palette, the object and its parts as draw functions, layout, the plan of each scene), then 3-4 Claudes write
// the scenes in parallel from that design. Same model and effort, so the same quality, in about a third of the time:
// one Claude writing 25 scenes at once thinks through all of them before the first line.
export const SPLIT_FROM = 8;                  // scenes: shorter videos are quick in one go
const MAX = 60000, WRAP = 900;                // the studio's program limit, and what joining the parts adds

export function batchesOf(n) {
  const k = Math.min(4, Math.max(2, Math.ceil(n / 7))), size = Math.ceil(n / k), out = [];
  for (let a = 1; a <= n; a += size) out.push([a, Math.min(n, a + size - 1)]);
  return out;
}
export function budgets(n) {
  const shared = Math.min(16000, Math.max(8000, 2000 + n * 400)), parts = batchesOf(n).length;
  return { shared, part: Math.floor((MAX - shared - WRAP) / parts), perScene: Math.floor((MAX - shared - WRAP) / n) };
}

export function designPrompt(prompt, n) {
  const b = budgets(n);
  return `${prompt}

FAST MODE: this video is written in parts at the same time. You are the lead: design it, other writers write the scenes from your design. IGNORE the reply format above and reply with exactly these three things:
1. The JSON object exactly as asked above ("plan" and "kit").
2. ONE \`\`\`js block with
export function shared(px, lib) {
  const { PAL, hex, mix, ease, seg, lerp, clamp, bump, rng, noise, fbm, TAU, Particles, P, sparkle, flare } = px;
  // everything the scenes share, so every part looks like one video
  return { video: { size: 360, fps: 24, bg: "dark", light: 1 }, /* palette, parts, layout, helpers */ };
}
   with: the palette (a ramp per material, as color numbers), the object and EACH of its parts as draw functions that every scene can call (for example part(p, name, x, y, k) where k 0..1 builds it in), where the object stands and how big (above or below the subtitle band), and small helpers for labels, arrows and glints. Real parts in their real order and place. Under ${b.shared} characters.
3. ONE \`\`\`text block with the plan of every scene, one line each, numbered 1 to ${n}: what is built or moves and where (which shared functions), which library fx (by id) at what second, and what changes on screen every 2-3 seconds. Each writer only sees your code and these lines, so be concrete.`;
}

export function partPrompt(prompt, { shared, brief, from, to, n, problem, previous }) {
  const b = budgets(n), count = to - from + 1;
  return `${prompt}

FAST MODE: this video is written in parts at the same time. IGNORE the reply format above. The lead already designed what every scene shares; S below is what shared(px, lib) returns:
\`\`\`js
${shared}
\`\`\`
The lead's plan of every scene (yours are ${from} to ${to}):
${brief}

Write ONLY scenes ${from} to ${to} of the script above (${count} scenes), following their plan lines and using S, in ONE \`\`\`js block and nothing else:
export function scenes(px, lib, S) {
  const { PAL, hex, mix, ease, seg, lerp, clamp, bump, rng, noise, fbm, TAU, Particles, P, sparkle, flare } = px;
  return [ /* exactly ${count} scene objects, in order: { bg, draw(p, t, s), front, top, fx: [...] } */ ];
}
Don't repeat the shared code, no JSON, no other text. The other scenes come before and after yours, so start and end where the plan says. Under ${b.part} characters (about ${b.perScene} per scene).${problem ? `

YOUR PREVIOUS PART:
\`\`\`js
${String(previous || "").slice(0, b.part + 4000)}
\`\`\`
When it was run, ${problem}. Fix that and send your whole part again.` : ""}`;
}

// The fenced blocks of an answer, in order, with their language (read line by line, so a closing fence is never
// taken for the start of the next block)
function fences(text) {
  const out = []; let cur = null;
  for (const line of String(text || "").split("\n")) {
    const m = line.match(/^\s*```\s*([\w-]*)\s*$/);
    if (m && !cur) cur = { lang: m[1].toLowerCase(), lines: [] };
    else if (m && cur) { out.push({ lang: cur.lang, code: cur.lines.join("\n").trim() }); cur = null; }
    else if (cur) cur.lines.push(line);
  }
  return out;
}
const blocks = (text, langs) => fences(text).filter(b => langs.includes(b.lang)).map(b => b.code);
const JS = ["js", "javascript", "mjs", ""];
// The lead's answer: the JSON (everything before the code), the shared code and the plan lines
export function parseDesign(text) {
  const s = String(text || ""), code = blocks(s, JS).find(c => /function\s+shared\s*\(/.test(c));
  const brief = blocks(s, ["text", "txt", "plain", "md", "markdown", ""])
    .find(c => !/function\s+shared\s*\(/.test(c) && /^\s*1[.)\s]/m.test(c) && !c.trim().startsWith("{"));
  const at = s.indexOf("```"), json = firstJSON(blocks(s, ["json"])[0] || (at >= 0 ? s.slice(0, at) : s));
  if (!code || !brief || !json) return null;
  return { json, shared: code, brief };
}
export const parsePart = text => blocks(text, JS).find(c => /function\s+scenes\s*\(/.test(c)) || null;

// The first whole JSON object in a text, checked (a stray brace after it is dropped), or null
export function firstJSON(text) {
  const s = String(text || ""), i = s.indexOf("{"); if (i < 0) return null;
  let depth = 0, str = false, esc = false;
  for (let k = i; k < s.length; k++) {
    const c = s[k];
    if (str) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') str = false; continue; }
    if (c === '"') str = true; else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) { try { JSON.parse(s.slice(i, k + 1)); return s.slice(i, k + 1); } catch { return null; } }
  }
  return null;
}
// One module from the parts: the shared design once, each part as its own function, the video calls them in order
export function joinParts(shared, parts) {
  const sh = shared.replace(/export\s+(function\s+shared\b)/, "$1");
  const ps = parts.map((c, i) => c.replace(/export\s+function\s+scenes\b/, `function scenes${i + 1}`));
  return `${sh}

${ps.join("\n\n")}

export default function video(px, lib) {
  const S = shared(px, lib), v = S && S.video || {};
  return { size: v.size || 360, fps: v.fps || 24, bg: v.bg || "dark", light: v.light ?? 1,
    scenes: [${parts.map((_, i) => `...scenes${i + 1}(px, lib, S)`).join(", ")}] };
}
`;
}
