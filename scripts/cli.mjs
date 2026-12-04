// Small helpers for the interactive `npm run connect:*` scripts.
import readline from "node:readline";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ROOT } from "./lib.mjs";

export function ask(question, { hidden = false, fallback = "" } = {}) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = s => { if (s.includes(question)) process.stdout.write(s); else if (!/^\r?\n$/.test(s)) process.stdout.write("•"); else process.stdout.write(s); };
    rl.question(question + (fallback ? ` [${fallback}]` : "") + " ", a => { rl.close(); if (hidden) process.stdout.write("\n"); resolve(a.trim() || fallback); });
  });
}
export const yes = async q => !/^n/i.test(await ask(q + " (Y/n)"));

export const bold = s => `\x1b[1m${s}\x1b[0m`;
export const green = s => `\x1b[32m${s}\x1b[0m`;
export const red = s => `\x1b[31m${s}\x1b[0m`;
export const step = (n, s) => console.log(`\n${bold(n + ".")} ${s}`);
export function fail(msg) { console.error("\n" + red("✗ " + msg)); process.exit(1); }

export async function getJSON(url, init) {
  const r = await fetch(url, init);
  const body = await r.json().catch(() => ({}));
  const err = body?.error && (body.error.message || body.error_description || (body.error.code && body.error.code !== "ok" ? body.error.code : null) || (typeof body.error === "string" ? body.error : null));
  if (!r.ok || err) throw new Error(`${r.status} ${err || body.error_description || r.statusText}`);
  return body;
}

// Saves a GitHub Actions secret with the GitHub CLI (the value goes through stdin, never the command line).
// Without the CLI, prints what to paste in Settings → Secrets and variables → Actions.
export async function saveSecrets(secrets) {
  const hasGh = spawnSync("gh", ["--version"], { stdio: "ignore" }).status === 0;
  if (hasGh && await yes(`\nSave ${Object.keys(secrets).join(", ")} as GitHub Actions secrets of this repository with the GitHub CLI?`)) {
    for (const [name, value] of Object.entries(secrets)) {
      const r = spawnSync("gh", ["secret", "set", name], { input: value, stdio: ["pipe", "inherit", "inherit"], cwd: ROOT });
      console.log(r.status === 0 ? green(`  ✓ ${name} saved`) : red(`  ✗ ${name} was not saved`));
    }
    return;
  }
  console.log(`\nAdd these in GitHub → your repository → Settings → Secrets and variables → Actions → ${bold("New repository secret")}:`);
  console.log(red("(They give access to your account: don't share them or paste them anywhere else.)"));
  for (const [name, value] of Object.entries(secrets)) console.log(`\n  ${bold(name)}\n  ${value}`);
}

// Adds or updates one channel in config.json (matched by id, then by platform)
export function upsertChannel(channel) {
  const file = path.join(ROOT, "config.json"), config = JSON.parse(readFileSync(file, "utf8"));
  const i = config.channels.findIndex(c => c.id === channel.id) >= 0 ? config.channels.findIndex(c => c.id === channel.id) : config.channels.findIndex(c => c.platform === channel.platform);
  if (i >= 0) config.channels[i] = { ...config.channels[i], ...channel, id: config.channels[i].id };
  else config.channels.push(channel);
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
  console.log(green(`  ✓ config.json: ${channel.name} (${channel.platform})`));
}
