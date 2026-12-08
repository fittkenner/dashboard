// Loads the Studio backend (worker/src/index.js) outside Cloudflare: its one Cloudflare import is swapped for a stub
// and storage is an in-memory map, so the tests can call its routes directly.
import { readFileSync, writeFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export async function loadStore(env = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-"));
  writeFileSync(path.join(dir, "cf.mjs"), "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
  const src = path.join(here, "..", "worker", "src");
  for (const f of readdirSync(src)) if (f.endsWith(".js") && f !== "index.js") writeFileSync(path.join(dir, f), readFileSync(path.join(src, f)));
  writeFileSync(path.join(dir, "index.mjs"), readFileSync(path.join(here, "..", "worker", "src", "index.js"), "utf8").replace(/from "cloudflare:workers"/, 'from "./cf.mjs"'));
  const mod = await import(pathToFileURL(path.join(dir, "index.mjs")).href), { Store } = mod;
  const mem = new Map();
  const storage = {
    get: async k => Array.isArray(k) ? new Map(k.filter(x => mem.has(x)).map(x => [x, structuredClone(mem.get(x))])) : structuredClone(mem.get(k)),
    put: async (k, v) => { if (typeof k === "object") for (const [a, b] of Object.entries(k)) mem.set(a, structuredClone(b)); else mem.set(k, structuredClone(v)); },
    delete: async k => (Array.isArray(k) ? k : [k]).forEach(x => mem.delete(x)),
    list: async ({ prefix = "" } = {}) => new Map([...mem].filter(([k]) => k.startsWith(prefix))),
    alarm: null, setAlarm: async t => { storage.alarm = +t; }, getAlarm: async () => storage.alarm
  };
  const store = new Store({ storage }, { AI: { run: async () => ({ choices: [{ message: { content: "ok" } }] }) }, ...env });
  const call = async (p, method = "GET", body, raw) => {
    const r = await store.fetch(new Request("https://studio.test" + p, { method, body: raw ?? (body ? JSON.stringify(body) : undefined) }));
    const type = r.headers.get("content-type") || "";
    return { status: r.status, headers: r.headers, body: type.includes("json") ? await r.json() : new Uint8Array(await r.arrayBuffer()) };
  };
  return { store, mem, storage, call, mod };
}
