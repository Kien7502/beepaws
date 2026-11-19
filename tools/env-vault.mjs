#!/usr/bin/env node
// Keeps .env.local ENCRYPTED on this computer (owner, 2026-11-19; the admin app does the same for its keys since
// 2026-11-04). .env.local holds the Shopify Admin client secret (the same Shopify app as the admin tool, with
// customer and order scopes), so a plain copy is readable by anything that can read the folder: backups, sync,
// file-grabbing malware.
//
//   npm run keys -- lock     encrypt .env.local → .env.local.enc, check it decrypts back, then wipe the plain file
//   npm run keys -- unlock   write a plain .env.local back (to edit a key, or as a backup); run `lock` again after
//   npm run keys -- list     the key NAMES in the vault (never the values)
//   npm run dev              = `run next dev`: decrypts in memory and starts Next with the keys as environment
//                              variables; nothing plain is written to disk
//
// Encryption: Windows DPAPI, CurrentUser scope (via PowerShell, no native module), with a fixed app-specific
// "entropy". Only this Windows account on this computer can decrypt it: another machine, another account or a
// reset Windows profile can't, so keep the keys in the password manager (Shopify can also show them again).
// Protects against copied / synced / stolen files; NOT against malware running as your own Windows user.
//
// Without a .env.local.enc (a partner's machine, CI, Vercel, macOS) `run` just starts the command and Next reads
// .env.local itself, so nothing changes there. `npm run build` doesn't go through this at all.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = process.env.BEEPAWS_ENV_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLAIN = path.join(ROOT, ".env.local");
const VAULT = path.join(ROOT, ".env.local.enc");
const ENTROPY = "beepaws-storefront-env-v1";

const say = (msg) => process.stderr.write(`[keys] ${msg}\n`);
const fail = (msg) => {
  say(msg);
  process.exit(1);
};

// ── DPAPI through PowerShell: the data goes through stdin/stdout as base64, never on a command line ──
function dpapi(op, data) {
  if (process.platform !== "win32") throw new Error("the encrypted .env.local only works on Windows (DPAPI)");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$in = [Console]::In.ReadToEnd().Trim()",
    "$bytes = [Convert]::FromBase64String($in)",
    `$entropy = [Text.Encoding]::UTF8.GetBytes('${ENTROPY}')`,
    `$out = [Security.Cryptography.ProtectedData]::${op}($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    "[Console]::Out.Write([Convert]::ToBase64String($out))",
  ].join("; ");
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    input: data.toString("base64"),
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const why = (r.stderr || "").split(/\r?\n/).find((l) => l.trim()) || `exit ${r.status}`;
    throw new Error(op === "Unprotect" ? `can't decrypt it on this Windows account (${why.trim()})` : why.trim());
  }
  return Buffer.from(r.stdout.trim(), "base64");
}

function readVault() {
  let file;
  try {
    file = JSON.parse(fs.readFileSync(VAULT, "utf8"));
  } catch {
    throw new Error(".env.local.enc is damaged (not the expected format)");
  }
  if (file?.v !== 1 || typeof file.data !== "string") throw new Error(".env.local.enc has an unknown format");
  const text = dpapi("Unprotect", Buffer.from(file.data, "base64")).toString("utf8");
  if (file.sha256 && sha256(text) !== file.sha256) throw new Error(".env.local.enc decrypted to something else than was saved");
  return text;
}

function writeVault(text) {
  const blob = dpapi("Protect", Buffer.from(text, "utf8"));
  const tmp = `${VAULT}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ v: 1, scheme: "dpapi-currentuser", data: blob.toString("base64"), sha256: sha256(text) }, null, 2) + "\n");
  fs.renameSync(tmp, VAULT);
}

const sha256 = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

/** Overwrite a file with zeros before deleting it, so the plain text isn't left in the freed disk space as-is. */
function shred(file) {
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, "r+");
    fs.writeSync(fd, Buffer.alloc(size, 0), 0, size, 0);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// ── .env parsing, the dotenv basics Next uses: KEY=value, optional `export`, quotes, # comments ──
function parseEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2];
    const q = v[0];
    if ((q === '"' || q === "'" || q === "`") && v.lastIndexOf(q) > 0) {
      v = v.slice(1, v.lastIndexOf(q));
      if (q === '"') v = v.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    } else {
      v = v.replace(/\s+#.*$/, "").trim();
    }
    out[m[1]] = v;
  }
  return out;
}
const keyNames = (text) => Object.keys(parseEnv(text));
/** A value written back into .env form: bare when it's a plain token, quoted otherwise. */
const fmt = (v) => (/^[^\s#"'`]*$/.test(v) ? v : v.includes('"') && !v.includes("'") ? `'${v}'` : `"${v.replace(/\n/g, "\\n")}"`);

// ── Commands ──
const [cmd, ...rest] = process.argv.slice(2);

if (cmd === "lock") {
  if (!fs.existsSync(PLAIN)) fail("there's no plain .env.local to encrypt.");
  const plain = fs.readFileSync(PLAIN, "utf8");
  let text = plain;
  if (fs.existsSync(VAULT)) {
    // A plain file next to a vault: its keys win, the vault keeps the rest (e.g. after `unlock`, one key edited).
    const old = parseEnv(readVault());
    const fresh = parseEnv(plain);
    const kept = Object.keys(old).filter((k) => !(k in fresh));
    text = plain.replace(/\s*$/, "\n") + kept.map((k) => `${k}=${fmt(old[k])}`).join("\n") + (kept.length ? "\n" : "");
    if (kept.length) say(`kept from the existing vault: ${kept.join(", ")}`);
  }
  writeVault(text);
  // Prove it decrypts back to exactly this before the plain copy goes.
  if (sha256(readVault()) !== sha256(text)) fail("the encrypted copy didn't read back the same; the plain .env.local was left as it was.");
  shred(PLAIN);
  say(`encrypted ${keyNames(text).length} keys into .env.local.enc (${keyNames(text).join(", ")}); the plain .env.local is wiped.`);
} else if (cmd === "unlock") {
  if (!fs.existsSync(VAULT)) fail("there's no .env.local.enc.");
  if (fs.existsSync(PLAIN)) fail("a plain .env.local already exists; lock or move it first.");
  fs.writeFileSync(PLAIN, readVault(), { mode: 0o600 });
  say("wrote a PLAIN .env.local. Edit it, then run `npm run keys -- lock` to encrypt it again.");
} else if (cmd === "list") {
  if (!fs.existsSync(VAULT)) fail("there's no .env.local.enc.");
  say(`keys in the vault: ${keyNames(readVault()).join(", ")}`);
} else if (cmd === "run") {
  if (!rest.length) fail("usage: node tools/env-vault.mjs run <command> [args]");
  const env = { ...process.env };
  if (fs.existsSync(VAULT)) {
    let vars;
    try {
      vars = parseEnv(readVault());
    } catch (e) {
      fail(`${e.message}. Restore the keys with a plain .env.local (password manager / Shopify), then \`npm run keys -- lock\`.`);
    }
    // Like Next: a variable already set in the shell wins over the file.
    for (const [k, v] of Object.entries(vars)) if (!(k in process.env)) env[k] = v;
    say(`loaded ${Object.keys(vars).length} keys from .env.local.enc`);
    if (fs.existsSync(PLAIN)) say("note: a plain .env.local is here too. Run `npm run keys -- lock` to fold it in and wipe it.");
  }
  // Windows needs a shell to start `next` (a .cmd shim); one quoted command line, since passing an argument list
  // with shell: true is deprecated in Node (DEP0190: the arguments wouldn't be escaped).
  const quote = (a) => (/^[\w./:=@+-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`);
  const child =
    process.platform === "win32"
      ? spawn(rest.map(quote).join(" "), { stdio: "inherit", env, shell: true })
      : spawn(rest[0], rest.slice(1), { stdio: "inherit", env });
  const forward = (sig) => () => child.kill(sig);
  process.on("SIGINT", forward("SIGINT"));
  process.on("SIGTERM", forward("SIGTERM"));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
} else {
  fail("usage: npm run keys -- lock | unlock | list   (npm run dev decrypts on its own)");
}
