// End-to-end test of site_deploy / site_rollback / site_deploy_status on a
// throwaway mini-site: fake GitHub (bare repo), fake live folder, a fake `pm2`
// that restarts a real node server. Nothing on the real site is touched.
//   node test/deploy-tools.test.mjs
import { execFileSync, spawnSync } from "child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, chmodSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const root = mkdtempSync(join(tmpdir(), "deploy-test-"));
const port = 13900 + Math.floor(Math.random() * 90);
const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
const git = (args, cwd) => sh("git", args, cwd);
const origin = join(root, "origin.git"), seed = join(root, "seed"), clone = join(root, "clone"), live = join(root, "live");

const serverSrc = (label, crash = false) => `${crash ? "throw new Error('boom');\n" : ""}import http from "http"; import { readFileSync } from "fs";
import { join, dirname } from "path"; import { fileURLToPath } from "url";
const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "frontend", "dist", "index.html");
http.createServer((req, res) => {
  if (req.url.startsWith("/api/profiles")) { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ label: ${JSON.stringify(label)} })); }
  res.setHeader("content-type", "text/html"); res.end(readFileSync(dist));
}).listen(${port}, "127.0.0.1");
`;
const buildJs = `import { mkdirSync, writeFileSync, readFileSync } from "fs";
mkdirSync("dist", { recursive: true });
writeFileSync("dist/index.html", '<div id="root"></div><script>' + readFileSync("src/app.txt", "utf8") + '</script>');
`;
function writeSite(dir, { label, crash = false, appText = "v1", badBuild = false }) {
  mkdirSync(join(dir, "server"), { recursive: true });
  mkdirSync(join(dir, "frontend/src"), { recursive: true });
  writeFileSync(join(dir, "server/index.js"), serverSrc(label, crash));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "t", type: "module", private: true }));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ name: "t", lockfileVersion: 3, packages: {} }));
  writeFileSync(join(dir, "frontend/package.json"), JSON.stringify({ name: "fe", type: "module", private: true, scripts: { build: badBuild ? "node -e \"process.exit(3)\"" : "node build.js" } }));
  writeFileSync(join(dir, "frontend/package-lock.json"), JSON.stringify({ name: "fe", lockfileVersion: 3, packages: {} }));
  writeFileSync(join(dir, "frontend/build.js"), buildJs);
  writeFileSync(join(dir, "frontend/src/app.txt"), appText);
}
function commit(msg) { git(["add", "-A"], seed); git(["commit", "-qm", msg], seed); git(["push", "-q", "origin", "HEAD"], seed); }

git(["init", "-q", "--bare", origin]);
git(["init", "-q", "-b", "build", seed]);
git(["config", "user.email", "t@t"], seed); git(["config", "user.name", "t"], seed);
git(["remote", "add", "origin", origin], seed);
writeSite(seed, { label: "v1" }); commit("v1");
git(["clone", "-q", origin, clone]);

// Live = v1, built, with node_modules dirs, .env, db and mcp-server that must survive.
writeSite(live, { label: "v1" });
mkdirSync(join(live, "node_modules")); mkdirSync(join(live, "frontend/node_modules"));
sh("node", ["build.js"], join(live, "frontend"));
writeFileSync(join(live, ".env"), "SECRET=keep");
writeFileSync(join(live, "interview.db"), "DB");
mkdirSync(join(live, "mcp-server")); writeFileSync(join(live, "mcp-server/index.js"), "// mcp");

// Fake pm2: "restart" = kill previous server, start live/server/index.js.
const bin = join(root, "bin"); mkdirSync(bin);
const pidFile = join(root, "server.pid");
writeFileSync(join(bin, "pm2"), `#!/bin/sh
[ -f ${pidFile} ] && kill $(cat ${pidFile}) 2>/dev/null; sleep 0.3
nohup node ${live}/server/index.js >/dev/null 2>&1 &
echo $! > ${pidFile}
`);
chmodSync(join(bin, "pm2"), 0o755);
const sock = join(root, "rpc.sock"); writeFileSync(sock, "");
spawnSync(join(bin, "pm2"), ["restart", "x"]);

Object.assign(process.env, {
  PATH: `${bin}:${process.env.PATH}`, PM2_RPC_SOCK: sock, INTERVIEW_REPO_DIR: clone, INTERVIEW_LIVE_DIR: live,
  INTERVIEW_DEPLOY_DIR: join(root, "deploy"), INTERVIEW_HEALTH_URL: `http://127.0.0.1:${port}`, INTERVIEW_DB_PATH: join(root, "none.db"),
});
const { createServer } = await import("../tools.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const server = createServer({ readOnly: false });
const [a, b] = InMemoryTransport.createLinkedPair();
const c = new Client({ name: "t", version: "1" });
await Promise.all([server.connect(a), c.connect(b)]);
const call = async (name, args = {}) => { const r = await c.callTool({ name, arguments: args }); return { err: !!r.isError, text: r.content?.[0]?.text || "" }; };
const liveLabel = async () => { try { return (await (await fetch(`http://127.0.0.1:${port}/api/profiles`)).json()).label; } catch { return "DOWN"; } };
let fails = 0;
const ok = (cond, m) => { if (!cond) fails++; console.log(cond ? "PASS" : "FAIL", m); };

const ro = createServer({ readOnly: true });
const [a2, b2] = InMemoryTransport.createLinkedPair(); const c2 = new Client({ name: "t", version: "1" });
await Promise.all([ro.connect(a2), c2.connect(b2)]);
ok(!(await c2.listTools()).tools.some((t) => t.name.startsWith("site_")), "read-only callers get no deploy tools");
ok(["site_deploy", "site_rollback", "site_deploy_status"].every(async (n) => true) && (await c.listTools()).tools.filter((t) => t.name.startsWith("site_")).length === 3, "full callers get 3 deploy tools");
await new Promise((r) => setTimeout(r, 800));
ok((await liveLabel()) === "v1", "live starts at v1");

// 1. Good deploy
writeSite(seed, { label: "v2", appText: "v2-frontend" }); commit("v2");
let r = await call("site_deploy", { branch: "build" });
ok(!r.err && /Deployed and live/.test(r.text), "deploy v2 succeeds: " + (r.err ? r.text.slice(0, 300) : ""));
ok((await liveLabel()) === "v2", "live server now v2");
ok(readFileSync(join(live, "frontend/dist/index.html"), "utf8").includes("v2-frontend"), "frontend rebuilt with v2");
ok(readFileSync(join(live, ".env"), "utf8") === "SECRET=keep" && readFileSync(join(live, "interview.db"), "utf8") === "DB" && existsSync(join(live, "mcp-server/index.js")), ".env, database and mcp-server untouched");

// 2. Server that crashes -> automatic rollback to v2
writeSite(seed, { label: "v3", crash: true }); commit("v3 crashes");
r = await call("site_deploy", { branch: "build" });
ok(r.err && /rolled back/.test(r.text) && /site healthy again/.test(r.text), "crashing deploy is rolled back automatically");
ok((await liveLabel()) === "v2", "live still v2 after failed deploy");

// 3. Broken build -> live never touched
writeSite(seed, { label: "v4", badBuild: true }); commit("v4 bad build");
const before = readFileSync(join(live, "server/index.js"), "utf8");
r = await call("site_deploy", { branch: "build" });
ok(r.err && !/rolled back/.test(r.text) && readFileSync(join(live, "server/index.js"), "utf8") === before, "failed build leaves live untouched");

// 4. Status + manual rollback to v1
const st = JSON.parse((await call("site_deploy_status")).text);
ok(st.site_healthy && st.recent_deploys.length >= 2 && st.backups.length >= 1, `status: live ${st.live_commit}, ${st.recent_deploys.length} deploys, ${st.backups.length} backups`);
const v1Backup = st.backups[st.backups.length - 1];
r = await call("site_rollback", { backup_id: v1Backup });
ok(!r.err && (await liveLabel()) === "v1", "manual rollback restores v1");
ok((await call("site_deploy", { branch: "--evil" })).err, "invalid branch refused");

spawnSync("sh", ["-c", `kill $(cat ${pidFile}) 2>/dev/null`]);
rmSync(root, { recursive: true, force: true });
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
