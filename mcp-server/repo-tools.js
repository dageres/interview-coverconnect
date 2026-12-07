// GitHub repo tools for dageres/interview-coverconnect, for full-access MCP
// callers (ChatGPT connector, static token). They work on a clone at
// INTERVIEW_REPO_DIR that pushes with a deploy key scoped to this one repo.
// Pushing to GitHub does NOT deploy: the live site changes only when someone
// deploys a branch to the VPS.
//
// Safety: no force-push, no branch deletion, paths must stay inside the repo
// and outside .git, one write at a time.

import { execFile } from "child_process";
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "fs";
import { dirname, join, normalize, isAbsolute } from "path";
import { z } from "zod";

const REPO_DIR = process.env.INTERVIEW_REPO_DIR || "/root/interview-coverconnect-repo";
const REPO_SLUG = "dageres/interview-coverconnect";
const DEFAULT_BASE = process.env.INTERVIEW_REPO_DEFAULT_BRANCH || "build";
const MAX_READ = 300 * 1024;
const MAX_OUT = 120 * 1024;

const text = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] });
const fail = (msg) => ({ isError: true, content: [{ type: "text", text: msg }] });

function git(args, { maxBuffer = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd: REPO_DIR, timeout: 60_000, maxBuffer, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim().slice(0, 2000)));
      else resolve(stdout);
    });
  });
}

const BRANCH_RE = /^(?!.*\.\.)(?!.*\/\/)(?!\/)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._\/-]{1,100}$/;
function checkBranch(b) {
  if (!BRANCH_RE.test(b) || b.startsWith("-")) throw new Error(`Invalid branch name: ${b}`);
  return b;
}
function checkPath(p) {
  const n = normalize(String(p || "").replace(/\\/g, "/")).replace(/^\.\/+/, "");
  if (!n || n === "." || isAbsolute(n) || n.split("/").includes("..") || n === ".git" || n.startsWith(".git/") || n.startsWith("-")) {
    throw new Error(`Path not allowed: ${p}`);
  }
  return n;
}
const clip = (s, n = MAX_OUT) => (s.length > n ? s.slice(0, n) + `\n… [cut at ${n} bytes]` : s);

let lock = Promise.resolve();
function serialized(fn) {
  const run = lock.then(fn, fn);
  lock = run.catch(() => {});
  return run;
}

async function remoteBranchExists(b) {
  try {
    await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}`]);
    return true;
  } catch {
    return false;
  }
}

const wrap = (fn) => async (args) => {
  try {
    return await fn(args);
  } catch (err) {
    return fail(err.message);
  }
};

export function registerRepoTools(server) {
  if (!existsSync(join(REPO_DIR, ".git"))) return false;
  const fetchAll = () => git(["fetch", "--quiet", "--prune", "origin"]);

  server.tool(
    "repo_list_branches",
    `List branches of the GitHub repo ${REPO_SLUG} (the interview website's code) with their last commit.`,
    {},
    wrap(async () => {
      await fetchAll();
      const out = await git(["for-each-ref", "--sort=-committerdate", "--format=%(refname:lstrip=3)\t%(objectname:short)\t%(committerdate:iso8601)\t%(subject)", "refs/remotes/origin"]);
      const branches = out.trim().split("\n").filter((l) => l && !l.startsWith("HEAD")).map((l) => {
        const [name, sha, date, subject] = l.split("\t");
        return { name, sha, date, subject };
      });
      return text({ repo: REPO_SLUG, default_base: DEFAULT_BASE, live_site_runs: "branch 'build' (deployed by hand)", branches });
    })
  );

  server.tool(
    "repo_list_files",
    `List files in ${REPO_SLUG} on a branch, optionally under a folder (e.g. "frontend/src").`,
    { branch: z.string().default(DEFAULT_BASE), path: z.string().optional().describe("Folder to list, e.g. frontend/src") },
    wrap(async ({ branch, path }) => {
      await fetchAll();
      const args = ["ls-tree", "-r", "--name-only", `origin/${checkBranch(branch)}`];
      if (path) args.push("--", checkPath(path));
      return text(clip(await git(args)));
    })
  );

  server.tool(
    "repo_read_file",
    `Read one file from ${REPO_SLUG} on a branch.`,
    { branch: z.string().default(DEFAULT_BASE), path: z.string().describe("File path, e.g. frontend/src/App.jsx") },
    wrap(async ({ branch, path }) => {
      await fetchAll();
      const out = await git(["show", `origin/${checkBranch(branch)}:${checkPath(path)}`], { maxBuffer: MAX_READ * 4 });
      return text(clip(out, MAX_READ));
    })
  );

  server.tool(
    "repo_search",
    `Search the text of all files in ${REPO_SLUG} on a branch (fixed string, case-insensitive).`,
    { branch: z.string().default(DEFAULT_BASE), query: z.string().min(1).max(200) },
    wrap(async ({ branch, query }) => {
      await fetchAll();
      try {
        const out = await git(["grep", "-n", "-I", "-i", "-F", "-e", query, `origin/${checkBranch(branch)}`, "--", ".", ":(exclude)package-lock.json", ":(exclude)**/package-lock.json"]);
        return text(clip(out.replaceAll(`origin/${branch}:`, "")));
      } catch (e) {
        // git grep exits 1 with no output when nothing matches.
        if (!e.message || /Command failed/.test(e.message)) return text("No matches.");
        throw e;
      }
    })
  );

  server.tool(
    "repo_log",
    `Recent commits on a branch of ${REPO_SLUG}.`,
    { branch: z.string().default(DEFAULT_BASE), limit: z.number().int().min(1).max(100).default(20) },
    wrap(async ({ branch, limit }) => {
      await fetchAll();
      return text(await git(["log", `-${limit}`, "--format=%h %ad %an: %s", "--date=short", `origin/${checkBranch(branch)}`]));
    })
  );

  server.tool(
    "repo_diff",
    `Show what changed between two branches of ${REPO_SLUG} (base...head).`,
    { base: z.string().default(DEFAULT_BASE), head: z.string() },
    wrap(async ({ base, head }) => {
      await fetchAll();
      return text(clip(await git(["diff", "--stat", "--patch", `origin/${checkBranch(base)}...origin/${checkBranch(head)}`])) || "No differences.");
    })
  );

  server.tool(
    "repo_write_files",
    `Create, change or delete files in ${REPO_SLUG} and push one commit to GitHub. ` +
      `Writes to 'branch'; if it does not exist yet it is created from 'base_branch' (default '${DEFAULT_BASE}'). ` +
      `Give full file contents. Pushing does not change the live website: it is deployed separately.`,
    {
      branch: z.string().describe("Branch to commit to, e.g. 'build' or a new branch like 'chatgpt/new-colors'"),
      base_branch: z.string().default(DEFAULT_BASE).describe("Where a new branch starts from"),
      message: z.string().min(3).max(500).describe("Commit message"),
      files: z.array(z.object({ path: z.string(), content: z.string().max(1_000_000) })).max(50).default([]).describe("Files to create or overwrite, full contents"),
      delete: z.array(z.string()).max(50).default([]).describe("Files to delete"),
    },
    wrap(({ branch, base_branch, message, files, delete: toDelete }) =>
      serialized(async () => {
        checkBranch(branch);
        checkBranch(base_branch);
        if (!files.length && !toDelete.length) throw new Error("Nothing to change: give files and/or delete.");
        await fetchAll();
        const exists = await remoteBranchExists(branch);
        if (!exists && !(await remoteBranchExists(base_branch))) throw new Error(`Base branch not found: ${base_branch}`);
        await git(["checkout", "--quiet", "--force", "-B", branch, `origin/${exists ? branch : base_branch}`]);
        await git(["clean", "-fdq"]);
        for (const f of files) {
          const p = checkPath(f.path);
          const target = join(REPO_DIR, p);
          mkdirSync(dirname(target), { recursive: true });
          // Refuse to follow symlinks out of the repo (e.g. a committed link to /etc).
          const realRoot = realpathSync(REPO_DIR);
          if (!realpathSync(dirname(target)).startsWith(realRoot + "/") && realpathSync(dirname(target)) !== realRoot) {
            throw new Error(`Path leaves the repo through a symlink: ${p}`);
          }
          if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error(`Refusing to write through a symlink: ${p}`);
          writeFileSync(target, f.content);
          await git(["add", "--", p]);
        }
        for (const d of toDelete) await git(["rm", "--quiet", "--ignore-unmatch", "--", checkPath(d)]);
        const staged = (await git(["diff", "--cached", "--name-status"])).trim();
        if (!staged) return text({ result: "No changes: files already had that content.", branch });
        await git(["commit", "--quiet", "-m", message]);
        await git(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`]);
        const sha = (await git(["rev-parse", "--short", "HEAD"])).trim();
        return text({
          result: "Committed and pushed to GitHub.",
          branch,
          created_branch: !exists,
          commit: sha,
          changed: staged.split("\n"),
          commit_url: `https://github.com/${REPO_SLUG}/commit/${sha}`,
          note: "The live site at interview.coverconnect.co changes only after a deploy.",
        });
      })
    )
  );
  return true;
}
