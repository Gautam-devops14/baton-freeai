// Smoke test for NODE_BACKEND projects: write the files to a temp folder, npm install, start the server on a
// random port, request "/" and one API route, then stop it. The generated code runs with a minimal environment:
// PATH, HOME and PORT only, never Baton's API keys. BATON_SMOKE_TEST=0 turns it off.

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SmokeResult } from "./projectCheck.js";

const INSTALL_MS = () => Number(process.env.BATON_SMOKE_INSTALL_MS ?? 180_000);
const START_MS = () => Number(process.env.BATON_SMOKE_START_MS ?? 8_000);

const tail = (s: string, n = 400) => {
  const lines = s.split("\n").map((l) => l.trim()).filter((l) => l && !/^npm (WARN|notice)/.test(l));
  const err = lines.find((l) => /Error|ERR!|error/i.test(l));
  return (err ?? lines.slice(-3).join(" ")).slice(0, n);
};

/** First project file named in a stack trace ("at ... (/tmp/x/routes/students.js:5:12)"). */
export function fileFromStack(text: string, root: string, files: string[]): string | undefined {
  const norm = root.replace(/\\/g, "/");
  for (const m of text.replace(/\\/g, "/").matchAll(/([\w./-]+\.(?:c|m)?js):\d+/g)) {
    const p = m[1].startsWith(norm) ? m[1].slice(norm.length + 1) : m[1].replace(/^\.\//, "");
    if (files.includes(p)) return p;
  }
  return undefined;
}

/** A GET route without parameters from the server code, e.g. /api/students. */
export function pickApiRoute(artifacts: Record<string, string>): string | undefined {
  for (const [p, code] of Object.entries(artifacts)) {
    if (!/\.(c|m)?js$/.test(p) || /^(public|static|client)\//.test(p)) continue;
    for (const m of code.matchAll(/\.get\(\s*["'`](\/api\/[^"'`:*]*)["'`]/g)) if (!m[1].includes("$")) return m[1];
  }
  return undefined;
}

export async function runSmokeTest(artifacts: Record<string, string>): Promise<SmokeResult> {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  if (spawnSync(npm, ["--version"], { encoding: "utf8" }).status !== 0) return { install: "skipped", skippedReason: "npm not available" };
  const root = mkdtempSync(join(tmpdir(), "baton-smoke-"));
  // Network settings npm needs behind a proxy (proxy URL, CA certificates, registry). Never API keys.
  const net = Object.fromEntries(
    Object.entries(process.env).filter(([k, v]) => v !== undefined && /^(https?_proxy|no_proxy|node_extra_ca_certs|ssl_cert_file|ssl_cert_dir|npm_config_(cafile|ca|registry|proxy|https_proxy|https-proxy|strict_ssl|noproxy))$/i.test(k)),
  ) as Record<string, string>;
  const env = { ...net, PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? root, NODE_ENV: "development", npm_config_update_notifier: "false" };
  try {
    for (const [p, content] of Object.entries(artifacts)) {
      if (p.includes("..") || /\.(db|sqlite3?)$/i.test(p)) continue;
      const file = join(root, p);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    const inst = spawnSync(npm, ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: root, env, encoding: "utf8", timeout: INSTALL_MS() });
    if (inst.error && (inst.error as NodeJS.ErrnoException).code === "ETIMEDOUT") return { install: "skipped", skippedReason: "npm install took too long" };
    if (inst.status !== 0) {
      const out = `${inst.stderr}\n${inst.stdout}`;
      if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|network/i.test(out) && !/E404|ETARGET/.test(out)) return { install: "skipped", skippedReason: "no network for npm" };
      if (/SELF_SIGNED_CERT|UNABLE_TO_GET_ISSUER|UNABLE_TO_VERIFY|CERT_HAS_EXPIRED|ERR_TLS/i.test(out)) return { install: "skipped", skippedReason: "npm can't verify the registry certificate on this machine" };
      return { install: { ok: false, detail: tail(out) } };
    }
    const port = 40000 + Math.floor(Math.random() * 20000);
    const pkg = JSON.parse(artifacts["package.json"] ?? "{}") as { scripts?: { start?: string }; main?: string };
    const args = pkg.scripts?.start ? ["start"] : null;
    const child = args
      ? spawn(npm, args, { cwd: root, env: { ...env, PORT: String(port) }, detached: process.platform !== "win32" })
      : spawn(process.execPath, [pkg.main ?? "server.js"], { cwd: root, env: { ...env, PORT: String(port) }, detached: process.platform !== "win32" });
    let output = "";
    let exited: number | null = null;
    child.stdout?.on("data", (d) => (output += d));
    child.stderr?.on("data", (d) => (output += d));
    child.on("exit", (code) => (exited = code ?? 1));
    const stop = () => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    };
    try {
      const deadline = Date.now() + START_MS();
      let home: number | undefined;
      while (Date.now() < deadline && exited === null) {
        try {
          home = (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) })).status;
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      const files = Object.keys(artifacts);
      if (home === undefined) {
        const why = exited !== null ? `it exited: ${tail(output)}` : `nothing answered on the port within ${Math.round(START_MS() / 1000)}s (does it use process.env.PORT?)`;
        return { install: { ok: true, detail: "npm install ok" }, start: { ok: false, detail: why, file: fileFromStack(output, root, files) } };
      }
      const route = pickApiRoute(artifacts);
      let api: number | undefined;
      if (route) {
        try {
          api = (await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(3000) })).status;
        } catch {
          api = 0;
        }
      }
      // A thrown error in a route usually prints its stack: point at that file.
      await new Promise((r) => setTimeout(r, 150));
      const okHome = home < 500;
      const okApi = api === undefined || (api > 0 && api < 500) || api === 401 || api === 403;
      const detail = `GET / → ${home}${route ? `, GET ${route} → ${api || "no answer"}` : ""}`;
      return {
        install: { ok: true, detail: "npm install ok" },
        start: { ok: okHome && okApi, detail: okHome && okApi ? detail : `${detail}. ${tail(output)}`, file: okHome && okApi ? undefined : fileFromStack(output, root, files) },
      };
    } finally {
      stop();
    }
  } finally {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}
