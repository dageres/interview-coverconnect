// Deploy tools: put a branch of dageres/interview-coverconnect live on
// interview.coverconnect.co, for full-access MCP callers.
//
// site_deploy:   build in a staging folder (live untouched if the build fails),
//                back up live, swap in server/ + frontend/ (+ dependencies if
//                the lock files changed), restart PM2 app, health-check, and
//                roll back automatically if the check fails.
// site_rollback: restore a backup.
// site_deploy_status: what is live, recent deploys, backups.
//
// Never touched: .env, interview.db*, mcp-server/ (the MCP server and its
// sign-in cannot be changed through a deploy).

import { execFile } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync, rmSync } from "fs";
import { join } from "path";
import { z } from "zod";

const REPO_DIR = process.env.INTERVIEW_REPO_DIR || "/root/interview-coverconnect-repo";
const LIVE_DIR = process.env.INTERVIEW_LIVE_DIR || "/root/interview-coverconnect";
const DEPLOY_ROOT = process.env.INTERVIEW_DEPLOY_DIR || "/root/interview-deploy";
const PM2_APP = process.env.INTERVIEW_PM2_APP || "interview-coverconnect";
const HEALTH_URL = process.env.INTERVIEW_HEALTH_URL || "http://127.0.0.1:3101";
const PM2_SOCK = process.env.PM2_RPC_SOCK || "/root/.pm2/rpc.sock";
const KEEP_BACKUPS = 5;
const DIRS = ["server", "frontend"]; // what a deploy replaces
const FILES = ["package.json", "package-lock.json"];

const text = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] });
const fail = (msg) => ({ isError: true, content: [{ type: "text", text: msg }] });

function run(cmd, args, { cwd, timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", CI: "1" } }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(" ")} failed: ${(stderr || stdout || err.message).trim().slice(-3000)}`));
      else resolve(stdout);
    });
  });
}

const BRANCH_RE = /^(?!.*\.\.)(?!-)[A-Za-z0-9._\/-]{1,100}$/;
const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : null);
const sameFile = (a, b) => read(a) !== null && read(a) === read(b);
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

let lock = Promise.resolve();
const serialized = (fn) => {
  const p = lock.then(fn, fn);
  lock = p.catch(() => {});
  return p;
};

async function pm2Restart() {
  // A bare pm2 call without the daemon socket spawns a second PM2 daemon.
  if (!existsSync(PM2_SOCK)) throw new Error("PM2 daemon socket missing; not restarting (would spawn a second daemon).");
  await run("pm2", ["restart", PM2_APP], { timeout: 60_000 });
}

async function healthCheck() {
  const deadline = Date.now() + 25_000;
  let last = "";
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const home = await fetch(HEALTH_URL + "/", { signal: AbortSignal.timeout(5000) });
      const body = await home.text();
      const api = await fetch(HEALTH_URL + "/api/profiles", { signal: AbortSignal.timeout(5000) });
      if (home.status === 200 && /<div id="root"|<script/i.test(body) && api.status < 500) return { ok: true };
      last = `home ${home.status}, api ${api.status}`;
    } catch (e) {
      last = e.message;
    }
  }
  return { ok: false, reason: last };
}

function logDeploy(entry) {
  mkdirSync(DEPLOY_ROOT, { recursive: true });
  appendFileSync(join(DEPLOY_ROOT, "deploys.log"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
}

async function snapshotLive(backupDir, withDeps) {
  mkdirSync(backupDir, { recursive: true });
  for (const d of DIRS) {
    if (existsSync(join(LIVE_DIR, d))) await run("rsync", ["-a", "--exclude", "node_modules", join(LIVE_DIR, d) + "/", join(backupDir, d) + "/"]);
  }
  for (const f of FILES) if (existsSync(join(LIVE_DIR, f))) await run("cp", ["-a", join(LIVE_DIR, f), join(backupDir, f)]);
  if (withDeps) {
    for (const nm of ["node_modules", "frontend/node_modules"]) {
      if (existsSync(join(LIVE_DIR, nm))) await run("rsync", ["-a", join(LIVE_DIR, nm) + "/", join(backupDir, nm) + "/"]);
    }
  }
  const prev = read(join(LIVE_DIR, "DEPLOYED_COMMIT"));
  writeFileSync(join(backupDir, "BACKUP_INFO.json"), JSON.stringify({ taken: new Date().toISOString(), live_commit_before: prev?.trim() || null, with_deps: withDeps }));
}

async function restoreBackup(backupDir) {
  for (const d of DIRS) {
    if (existsSync(join(backupDir, d))) await run("rsync", ["-a", "--delete", "--exclude", "node_modules", join(backupDir, d) + "/", join(LIVE_DIR, d) + "/"]);
  }
  for (const f of FILES) if (existsSync(join(backupDir, f))) await run("cp", ["-a", join(backupDir, f), join(LIVE_DIR, f)]);
  for (const nm of ["node_modules", "frontend/node_modules"]) {
    if (existsSync(join(backupDir, nm))) await run("rsync", ["-a", "--delete", join(backupDir, nm) + "/", join(LIVE_DIR, nm) + "/"]);
  }
  const info = JSON.parse(read(join(backupDir, "BACKUP_INFO.json")) || "{}");
  if (info.live_commit_before) writeFileSync(join(LIVE_DIR, "DEPLOYED_COMMIT"), info.live_commit_before + "\n");
}

function listBackups() {
  const dir = join(DEPLOY_ROOT, "backups");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().reverse();
}

function pruneBackups() {
  for (const b of listBackups().slice(KEEP_BACKUPS)) rmSync(join(DEPLOY_ROOT, "backups", b), { recursive: true, force: true });
}

async function deploy(branch) {
  if (!BRANCH_RE.test(branch)) throw new Error(`Invalid branch: ${branch}`);
  if (!existsSync(join(REPO_DIR, ".git"))) throw new Error("Repo clone missing on the server.");
  const steps = [];
  await run("git", ["fetch", "--quiet", "--prune", "origin"], { cwd: REPO_DIR });
  const sha = (await run("git", ["rev-parse", "--short", `origin/${branch}`], { cwd: REPO_DIR })).trim();
  const subject = (await run("git", ["log", "-1", "--format=%s", `origin/${branch}`], { cwd: REPO_DIR })).trim();

  // 1. Stage
  const staging = join(DEPLOY_ROOT, "staging");
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const tar = join(DEPLOY_ROOT, "staging.tar");
  await run("git", ["archive", "--format=tar", "-o", tar, `origin/${branch}`, ...DIRS, ...FILES], { cwd: REPO_DIR });
  await run("tar", ["-xf", tar, "-C", staging]);
  rmSync(tar, { force: true });
  steps.push(`staged ${branch}@${sha}`);

  // 2. Dependencies: reuse live ones (hard-linked copy) unless the lock file changed.
  const rootDepsChanged = !sameFile(join(staging, "package-lock.json"), join(LIVE_DIR, "package-lock.json"));
  const feDepsChanged = !sameFile(join(staging, "frontend/package-lock.json"), join(LIVE_DIR, "frontend/package-lock.json"));
  for (const [rel, changed] of [["", rootDepsChanged], ["frontend", feDepsChanged]]) {
    const dst = join(staging, rel);
    if (changed) {
      await run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: dst, timeout: 600_000 });
      steps.push(`installed dependencies in ${rel || "root"} (lock file changed)`);
    } else {
      await run("cp", ["-al", join(LIVE_DIR, rel, "node_modules"), join(dst, "node_modules")]);
    }
  }

  // 3. Build + checks, still on staging
  await run("npm", ["run", "build"], { cwd: join(staging, "frontend"), timeout: 600_000 });
  if (!existsSync(join(staging, "frontend/dist/index.html"))) throw new Error("Build produced no frontend/dist/index.html");
  await run("node", ["--check", join(staging, "server/index.js")]);
  steps.push("frontend built, server syntax ok");

  // 4. Back up live, then swap
  const withDeps = rootDepsChanged || feDepsChanged;
  const backupId = `${stamp()}_before_${sha}`;
  const backupDir = join(DEPLOY_ROOT, "backups", backupId);
  await snapshotLive(backupDir, withDeps);
  steps.push(`backup ${backupId}`);
  try {
    for (const d of DIRS) {
      await run("rsync", ["-a", "--delete", "--exclude", "node_modules", join(staging, d) + "/", join(LIVE_DIR, d) + "/"]);
    }
    for (const f of FILES) await run("cp", ["-a", join(staging, f), join(LIVE_DIR, f)]);
    if (rootDepsChanged) await run("rsync", ["-a", "--delete", join(staging, "node_modules") + "/", join(LIVE_DIR, "node_modules") + "/"]);
    if (feDepsChanged) await run("rsync", ["-a", "--delete", join(staging, "frontend/node_modules") + "/", join(LIVE_DIR, "frontend/node_modules") + "/"]);
    writeFileSync(join(LIVE_DIR, "DEPLOYED_COMMIT"), `${sha}\n`);
    await pm2Restart();
    const health = await healthCheck();
    if (!health.ok) throw new Error(`health check failed (${health.reason})`);
  } catch (err) {
    await restoreBackup(backupDir);
    await pm2Restart().catch(() => {});
    const health = await healthCheck();
    logDeploy({ branch, commit: sha, result: "rolled_back", error: err.message, backup: backupId });
    throw new Error(`Deploy of ${branch}@${sha} failed and was rolled back (${health.ok ? "site healthy again" : "SITE STILL UNHEALTHY: " + health.reason}). Cause: ${err.message}`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  pruneBackups();
  logDeploy({ branch, commit: sha, subject, result: "live", backup: backupId });
  steps.push("live and healthy");
  return { result: "Deployed and live", site: "https://interview.coverconnect.co", branch, commit: sha, subject, backup_for_rollback: backupId, steps };
}

const wrap = (fn) => async (args) => {
  try {
    return text(await fn(args));
  } catch (err) {
    return fail(err.message);
  }
};

export function registerDeployTools(server) {
  if (!existsSync(join(REPO_DIR, ".git")) || !existsSync(LIVE_DIR)) return false;

  server.tool(
    "site_deploy",
    "Deploy a branch of dageres/interview-coverconnect to the LIVE website https://interview.coverconnect.co. " +
      "Builds first (live site untouched if the build fails), backs up the live site, switches, restarts and checks the site; " +
      "if the check fails it rolls back by itself. Takes 1-5 minutes. Does not change the database, settings or the MCP server.",
    { branch: z.string().default("build").describe("Branch to put live, normally 'build'") },
    wrap(({ branch }) => serialized(() => deploy(branch)))
  );

  server.tool(
    "site_rollback",
    "Put the live website back to how it was before a deploy. Without backup_id, undoes the most recent deploy.",
    { backup_id: z.string().optional().describe("A backup id from site_deploy_status") },
    wrap(({ backup_id }) =>
      serialized(async () => {
        const backups = listBackups();
        const id = backup_id || backups[0];
        if (!id || !backups.includes(id)) throw new Error(`Unknown backup. Available: ${backups.join(", ") || "none"}`);
        await restoreBackup(join(DEPLOY_ROOT, "backups", id));
        await pm2Restart();
        const health = await healthCheck();
        logDeploy({ result: "rollback", backup: id, healthy: health.ok });
        if (!health.ok) throw new Error(`Restored ${id} but the site is not healthy: ${health.reason}`);
        return { result: "Rolled back, site healthy", restored: id, live_commit: read(join(LIVE_DIR, "DEPLOYED_COMMIT"))?.trim() };
      })
    )
  );

  server.tool(
    "site_deploy_status",
    "What is live on https://interview.coverconnect.co: deployed commit, recent deploys and available backups.",
    {},
    wrap(async () => {
      const log = (read(join(DEPLOY_ROOT, "deploys.log")) || "").trim().split("\n").filter(Boolean).slice(-10).map((l) => JSON.parse(l));
      const health = await healthCheck();
      return { live_commit: read(join(LIVE_DIR, "DEPLOYED_COMMIT"))?.trim() || "unknown", site_healthy: health.ok, recent_deploys: log.reverse(), backups: listBackups() };
    })
  );
  return true;
}
