// Studio: the backend of the dashboard's Studio section.
//   AI chat · video ideas · scripts (write, revise with notes, edit, approve) · title check
// AI runs on Workers AI (free daily allowance). Everything is stored in one SQLite-backed Durable Object.
// Every request needs "Authorization: Bearer <STUDIO_TOKEN>"; the token travels inside the encrypted page.
import { DurableObject } from "cloudflare:workers";

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
const uid = () => crypto.randomUUID().slice(0, 8);

function cors(env, req) {
  const origin = req.headers.get("origin") || "";
  const allowed = (env.ALLOWED_ORIGIN || "").split(",").map(s => s.trim());
  return allowed.includes(origin) ? {
    "access-control-allow-origin": origin, "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS", "access-control-max-age": "86400", vary: "origin"
  } : {};
}
async function sameToken(a, b) {
  if (!a || !b) return false;
  const enc = new TextEncoder(), [x, y] = await Promise.all([a, b].map(s => crypto.subtle.digest("SHA-256", enc.encode(s))));
  const u = new Uint8Array(x), v = new Uint8Array(y); let d = 0;
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}

export default {
  async fetch(req, env) {
    const h = cors(env, req);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
    const url = new URL(req.url);
    if (url.pathname === "/health") return json({ ok: true, service: "studio" }, 200, h);
    const auth = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!(await sameToken(auth, env.STUDIO_TOKEN))) return json({ error: "unauthorized" }, 401, h);
    const stub = env.STORE.get(env.STORE.idFromName("main"));
    const res = await stub.fetch(req);
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(h)) out.headers.set(k, v);
    return out;
  }
};

// ───────── AI ─────────
const SYSTEM = `You are Studio, the creative assistant of a content creator who posts on YouTube, TikTok, Instagram and Facebook.
You help with video ideas, hooks, titles and scripts, and you read their channel numbers to give concrete advice.
Be direct and practical. Reply in the language the creator writes in, unless they ask for another one.`;

function context(ctx) {
  if (!ctx) return "";
  return "\n\nThe creator's channels right now (from their dashboard):\n" + String(ctx).slice(0, 6000);
}

async function ask(env, messages, { maxTokens = 1800, temperature = 0.7 } = {}) {
  const models = (env.AI_MODELS || "@cf/meta/llama-3.1-8b-instruct").split(",").map(s => s.trim()).filter(Boolean);
  let last = null;
  for (const model of models) {
    try {
      const r = await env.AI.run(model, { messages, max_tokens: maxTokens, temperature });
      const text = r?.response ?? r?.choices?.[0]?.message?.content ?? r?.result?.response;
      if (typeof text === "string" && text.trim()) return { text: text.trim(), model };
      if (text && typeof text === "object") return { text: JSON.stringify(text), model };
      last = new Error("empty answer from " + model);
    } catch (e) { last = e; }
  }
  const m = String(last?.message || last);
  if (/neuron|limit|quota|4006|capacity/i.test(m)) throw new Error("The free AI allowance for today is used up. It resets at 00:00 UTC.");
  throw new Error("The AI is not available right now: " + m);
}
// The first JSON object/array in a model's answer
function parseJSON(text) {
  const s = text.replace(/```(?:json)?/g, "");
  // Whichever comes first: an array answer, or an object (that may contain arrays)
  const pairs = [["[", "]"], ["{", "}"]].sort((a, b) => ((s.indexOf(a[0]) + 1 || 1e9) - (s.indexOf(b[0]) + 1 || 1e9)));
  for (const [o, c] of pairs) {
    const i = s.indexOf(o), j = s.lastIndexOf(c);
    if (i >= 0 && j > i) { try { return JSON.parse(s.slice(i, j + 1)); } catch {} }
  }
  return null;
}

// ───────── Storage + routes ─────────
export class Store extends DurableObject {
  async get(k, d) { return (await this.ctx.storage.get(k)) ?? d; }
  async put(k, v) { await this.ctx.storage.put(k, v); }

  async fetch(req) {
    const url = new URL(req.url), p = url.pathname.replace(/\/+$/, ""), m = req.method;
    const body = m === "POST" || m === "PUT" ? await req.json().catch(() => ({})) : {};
    try {
      // Chat (the conversation is shared between your devices)
      if (p === "/chat" && m === "GET") return json({ messages: await this.get("chat", []) });
      if (p === "/chat" && m === "DELETE") { await this.put("chat", []); return json({ ok: true }); }
      if (p === "/chat" && m === "POST") {
        const chat = await this.get("chat", []), text = String(body.text || "").trim().slice(0, 4000);
        if (!text) return json({ error: "empty message" }, 400);
        chat.push({ role: "user", content: text, t: Date.now() });
        const recent = chat.slice(-16).map(({ role, content }) => ({ role, content }));
        const a = await ask(this.env, [{ role: "system", content: SYSTEM + context(body.context) }, ...recent]);
        chat.push({ role: "assistant", content: a.text, t: Date.now(), model: a.model });
        await this.put("chat", chat.slice(-60));
        return json({ messages: chat.slice(-60) });
      }

      // Ideas
      if (p === "/ideas" && m === "GET") return json({ ideas: await this.get("ideas", []) });
      if (p === "/ideas" && m === "POST") {
        const ideas = await this.get("ideas", []), title = String(body.title || "").trim().slice(0, 200);
        if (!title) return json({ error: "the idea needs a title" }, 400);
        ideas.unshift({ id: uid(), title, notes: String(body.notes || "").slice(0, 2000), by: "me", status: "new", t: Date.now() });
        await this.put("ideas", ideas); return json({ ideas });
      }
      if (p === "/ideas/generate" && m === "POST") {
        const n = Math.min(10, Math.max(1, +body.count || 5)), topic = String(body.topic || "").slice(0, 500);
        const ideas = await this.get("ideas", []);
        const a = await ask(this.env, [
          { role: "system", content: SYSTEM + context(body.context) },
          { role: "user", content: `Give me ${n} new video ideas${topic ? ` about: ${topic}` : " based on what is working on my channels"}.
${body.language ? "Write them in " + body.language + "." : ""}
Avoid these, I already have them: ${ideas.slice(0, 30).map(i => i.title).join(" | ") || "none"}.
Answer ONLY with a JSON array: [{"title": "...", "hook": "first 3 seconds", "why": "why it should work", "platform": "youtube|tiktok|instagram|facebook|any"}]` }
        ], { temperature: 0.9 });
        const list = parseJSON(a.text);
        if (!Array.isArray(list)) return json({ error: "The AI answered in an unexpected format, try again." }, 502);
        const fresh = list.filter(x => x && x.title).slice(0, n).map(x => ({
          id: uid(), title: String(x.title).slice(0, 200), notes: [x.hook && "Hook: " + x.hook, x.why && "Why: " + x.why].filter(Boolean).join("\n"),
          platform: x.platform || "any", by: "ai", status: "new", t: Date.now()
        }));
        await this.put("ideas", [...fresh, ...ideas].slice(0, 300));
        return json({ ideas: [...fresh, ...ideas].slice(0, 300), added: fresh.length });
      }
      let mm = p.match(/^\/ideas\/([\w-]+)$/);
      if (mm && (m === "PUT" || m === "DELETE")) {
        let ideas = await this.get("ideas", []);
        if (m === "DELETE") ideas = ideas.filter(i => i.id !== mm[1]);
        else ideas = ideas.map(i => i.id === mm[1] ? { ...i, ...pick(body, ["title", "notes", "status"]) } : i);
        await this.put("ideas", ideas); return json({ ideas });
      }

      // Scripts
      if (p === "/scripts" && m === "GET") {
        const ids = await this.get("scripts", []), all = await this.ctx.storage.get(ids.map(id => "script:" + id));
        return json({ scripts: ids.map(id => all.get("script:" + id)).filter(Boolean).map(s => ({ ...s, versions: undefined, words: words(s.versions.at(-1)?.text) })) });
      }
      if (p === "/scripts" && m === "POST") {
        const title = String(body.title || "").trim().slice(0, 200);
        if (!title) return json({ error: "the script needs a title" }, 400);
        const spec = { platform: body.platform || "youtube", length: body.length || "8-10 minutes", language: body.language || "English", brief: String(body.brief || "").slice(0, 3000) };
        const a = await ask(this.env, [
          { role: "system", content: SYSTEM + context(body.context) },
          { role: "user", content: `Write a complete video script.
Title: ${title}
Platform: ${spec.platform} · Length: ${spec.length} · Language: ${spec.language}
${spec.brief ? "What I want: " + spec.brief : ""}
Format it in Markdown: a strong HOOK (first seconds), then the sections with what I say (spoken lines) and [B-ROLL / ON SCREEN] notes, and a closing with a call to action.
Add at the end 3 title options and a thumbnail idea.` }
        ], { maxTokens: 3000 });
        const s = { id: uid(), title, ideaId: body.ideaId || null, ...spec, status: "draft", t: Date.now(), updated: Date.now(), versions: [{ t: Date.now(), by: "ai", note: "First draft", text: a.text, model: a.model }] };
        await this.put("script:" + s.id, s);
        await this.put("scripts", [s.id, ...(await this.get("scripts", []))]);
        if (body.ideaId) await this.put("ideas", (await this.get("ideas", [])).map(i => i.id === body.ideaId ? { ...i, status: "script" } : i));
        return json({ script: s });
      }
      mm = p.match(/^\/scripts\/([\w-]+)(\/revise)?$/);
      if (mm) {
        const key = "script:" + mm[1], s = await this.get(key, null);
        if (!s) return json({ error: "not found" }, 404);
        if (m === "GET") return json({ script: s });
        if (m === "DELETE") {
          await this.ctx.storage.delete(key);
          await this.put("scripts", (await this.get("scripts", [])).filter(id => id !== s.id));
          return json({ ok: true });
        }
        if (mm[2] && m === "POST") {   // revise with a note
          const note = String(body.note || "").trim().slice(0, 3000);
          if (!note) return json({ error: "write what to change" }, 400);
          const a = await ask(this.env, [
            { role: "system", content: SYSTEM + context(body.context) },
            { role: "user", content: `Here is my script "${s.title}" (${s.platform}, ${s.length}, ${s.language}):\n\n${s.versions.at(-1).text}\n\nRewrite it applying this note: ${note}\nReturn the full updated script in Markdown, nothing else.` }
          ], { maxTokens: 3000 });
          s.versions.push({ t: Date.now(), by: "ai", note, text: a.text, model: a.model });
        } else if (m === "PUT") {     // your own edit and/or status
          if (typeof body.text === "string" && body.text !== s.versions.at(-1).text) s.versions.push({ t: Date.now(), by: "me", note: "Edited by you", text: body.text.slice(0, 60000) });
          if (body.status) s.status = body.status === "approved" ? "approved" : "draft";
          if (typeof body.title === "string" && body.title.trim()) s.title = body.title.trim().slice(0, 200);
        } else if (m === "POST" && body.undo) {
          if (s.versions.length > 1) s.versions.pop();
        } else return json({ error: "not found" }, 404);
        s.versions = s.versions.slice(-30); s.updated = Date.now();
        await this.put(key, s);
        return json({ script: s });
      }

      // Title check
      if (p === "/titles/check" && m === "POST") {
        const title = String(body.title || "").trim().slice(0, 200);
        if (!title) return json({ error: "write a title" }, 400);
        const a = await ask(this.env, [
          { role: "system", content: SYSTEM + context(body.context) },
          { role: "user", content: `Rate this ${body.platform || "YouTube"} title from 1 to 10 for click-through without being clickbait: "${title}".
Answer ONLY with JSON: {"score": 7, "why": "one or two sentences", "better": ["3 stronger alternatives in the same language"]}` }
        ], { temperature: 0.5, maxTokens: 600 });
        const r = parseJSON(a.text);
        if (!r || typeof r !== "object") return json({ error: "The AI answered in an unexpected format, try again." }, 502);
        return json({ score: r.score, why: r.why, better: Array.isArray(r.better) ? r.better.slice(0, 5) : [] });
      }

      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: e.message || String(e) }, 500);
    }
  }
}
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, String(o[k]).slice(0, 2000)]));
const words = t => (t || "").split(/\s+/).filter(Boolean).length;
