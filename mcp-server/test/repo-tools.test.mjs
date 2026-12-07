// Exercises the repo tools against a throwaway local "GitHub" (a bare repo),
// through a real MCP client over an in-memory transport. Nothing is pushed
// to GitHub.   node test/repo-tools.test.mjs
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const root = mkdtempSync(join(tmpdir(), "repo-tools-test-"));
const sh = (args, cwd) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
const origin = join(root, "origin.git");
const seed = join(root, "seed");
const clone = join(root, "clone");
sh(["init", "-q", "--bare", origin]);
sh(["init", "-q", "-b", "build", seed]);
sh(["config", "user.email", "t@t"], seed);
sh(["config", "user.name", "t"], seed);
writeFileSync(join(seed, "README.md"), "# Human Map\nhello world\n");
sh(["add", "."], seed);
sh(["commit", "-qm", "init"], seed);
sh(["remote", "add", "origin", origin], seed);
sh(["push", "-q", "origin", "build"], seed);
sh(["clone", "-q", origin, clone]);
sh(["config", "user.email", "mcp@t"], clone);
sh(["config", "user.name", "mcp"], clone);
process.env.INTERVIEW_REPO_DIR = clone;
process.env.INTERVIEW_DB_PATH = join(root, "none.db");

const { createServer } = await import("../tools.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

async function connect(readOnly) {
  const server = createServer({ readOnly });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(c ? "PASS" : "FAIL", m); };
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  return { err: !!r.isError, text: r.content?.[0]?.text || "" };
};

const ro = await connect(true);
const roNames = (await ro.listTools()).tools.map((t) => t.name);
ok(!roNames.some((n) => n.startsWith("repo_")), "read-only callers get no repo tools");

const c = await connect(false);
const names = (await c.listTools()).tools.map((t) => t.name);
ok(["repo_list_branches", "repo_list_files", "repo_read_file", "repo_search", "repo_log", "repo_diff", "repo_write_files"].every((n) => names.includes(n)), "full callers get 7 repo tools");

ok(/README\.md/.test((await call(c, "repo_list_files", { branch: "build" })).text), "list files");
ok(/hello world/.test((await call(c, "repo_read_file", { branch: "build", path: "README.md" })).text), "read file");
ok(/README\.md:2:hello world/.test((await call(c, "repo_search", { branch: "build", query: "HELLO" })).text), "search (case-insensitive)");
ok(/No matches/.test((await call(c, "repo_search", { branch: "build", query: "zzzz-nothing" })).text), "search with no match");

let w = await call(c, "repo_write_files", { branch: "chatgpt/test", message: "Add page", files: [{ path: "frontend/src/New.jsx", content: "export default 1;\n" }] });
ok(!w.err && /created_branch": true/.test(w.text), "write creates new branch from build and pushes");
ok(sh(["ls-tree", "-r", "--name-only", "chatgpt/test"], origin).includes("frontend/src/New.jsx"), "file is on the remote branch");
ok(!sh(["ls-tree", "-r", "--name-only", "build"], origin).includes("New.jsx"), "build branch untouched");
w = await call(c, "repo_write_files", { branch: "chatgpt/test", message: "Edit + delete", files: [{ path: "README.md", content: "changed\n" }], delete: ["frontend/src/New.jsx"] });
ok(!w.err && /created_branch": false/.test(w.text), "second commit on existing branch");
ok(/changed/.test((await call(c, "repo_diff", { base: "build", head: "chatgpt/test" })).text), "diff shows change");
ok(/Edit \+ delete/.test((await call(c, "repo_log", { branch: "chatgpt/test" })).text), "log shows commit");
ok(/No changes/.test((await call(c, "repo_write_files", { branch: "chatgpt/test", message: "same", files: [{ path: "README.md", content: "changed\n" }] })).text), "identical content -> no empty commit");

for (const p of ["../escape.txt", "/etc/passwd", ".git/config", "a/../../b"]) {
  ok((await call(c, "repo_write_files", { branch: "chatgpt/test", message: "bad", files: [{ path: p, content: "x" }] })).err, `path refused: ${p}`);
}
ok((await call(c, "repo_read_file", { branch: "build", path: "../../etc/passwd" })).err, "read outside repo refused");
for (const b of ["--force", "a..b", "x;rm -rf /"]) {
  ok((await call(c, "repo_write_files", { branch: b, message: "bad", files: [{ path: "a.txt", content: "x" }] })).err, `branch refused: ${b}`);
}
// A committed symlink pointing outside the repo must not be written through.
const outside = join(root, "outside");
execFileSync("mkdir", ["-p", outside]);
execFileSync("ln", ["-s", outside, join(seed, "evil-link")]);
sh(["add", "evil-link"], seed);
sh(["commit", "-qm", "symlink"], seed);
sh(["push", "-q", "origin", "build"], seed);
ok((await call(c, "repo_write_files", { branch: "build", message: "bad", files: [{ path: "evil-link/pwned.txt", content: "x" }] })).err, "write through committed symlink refused");
ok((await call(c, "repo_write_files", { branch: "build", message: "bad", files: [{ path: "evil-link", content: "x" }] })).err, "overwriting a symlink refused");

// Remote moved on (someone else pushed): our commit must stack on it, never force.
writeFileSync(join(seed, "other.txt"), "other\n");
sh(["add", "."], seed);
sh(["commit", "-qm", "someone else"], seed);
sh(["push", "-q", "origin", "build"], seed);
w = await call(c, "repo_write_files", { branch: "build", message: "on top", files: [{ path: "x.txt", content: "x\n" }] });
const log = sh(["log", "--format=%s", "build"], origin);
ok(!w.err && /^on top\nsomeone else\n/.test(log), "write stacks on latest remote commit (no force)");

rmSync(root, { recursive: true, force: true });
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
