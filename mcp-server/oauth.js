// OAuth 2.1 authorization server for the MCP endpoint, so ChatGPT (browser
// connectors) can sign in. ChatGPT registers itself (dynamic client
// registration), sends the user to /authorize, where the owner types the
// admin password once, then exchanges the code (PKCE) for tokens.
//
// Clients and tokens live in mcp-server/oauth.db. Tokens are stored only as
// SHA-256 hashes. OAuth tokens carry the "read" scope: they reach only the
// all tools (read and write) unless MCP_OAUTH_READONLY=1.

import Database from "better-sqlite3";
import express from "express";
import { randomBytes, randomUUID, createHash, timingSafeEqual } from "crypto";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { InvalidGrantError, InvalidTokenError, InvalidClientMetadataError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const ACCESS_TTL_S = 60 * 60; // 1 hour
const REFRESH_TTL_S = 60 * 60 * 24 * 30; // 30 days
const CODE_TTL_MS = 5 * 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const FAIL_LIMIT_PER_IP = 5;
// High enough that one stranger cannot lock the owner out, low enough to cap guessing.
const FAIL_LIMIT_GLOBAL = 100;
export const OAUTH_SCOPES = ["read"];
// Only these hosts may receive authorization codes (stops consent phishing via
// a self-registered client pointing at an attacker's site).
const REDIRECT_HOSTS = (process.env.MCP_OAUTH_REDIRECT_HOSTS || "chatgpt.com,chat.openai.com")
  .split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const newToken = () => randomBytes(32).toString("hex");
const nowS = () => Math.floor(Date.now() / 1000);

function safeEqual(a, b) {
  const ab = Buffer.from(sha256(String(a)));
  const bb = Buffer.from(sha256(String(b)));
  return timingSafeEqual(ab, bb);
}

const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function openStore(path) {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id TEXT PRIMARY KEY,
      info TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      token_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('access','refresh')),
      client_id TEXT NOT NULL,
      scopes TEXT NOT NULL,
      resource TEXT,
      expires_at INTEGER NOT NULL
    );
  `);
  return db;
}

export function createOAuthProvider({ adminPassword, dbFile = join(__dirname, "oauth.db") }) {
  if (!adminPassword) throw new Error("ADMIN_PASSWORD is required for OAuth sign-in");
  const db = openStore(dbFile);
  const pending = new Map(); // id -> { client, params, expires }
  const codes = new Map(); // code -> { clientId, params, expires }
  const failures = []; // { ip, at }

  function sweep() {
    const t = Date.now();
    for (const [k, v] of pending) if (v.expires < t) pending.delete(k);
    for (const [k, v] of codes) if (v.expires < t) codes.delete(k);
    while (failures.length && failures[0].at < t - FAIL_WINDOW_MS) failures.shift();
    db.prepare("DELETE FROM oauth_tokens WHERE expires_at < ?").run(nowS());
  }
  setInterval(sweep, 60 * 1000).unref();

  function issueTokens(clientId, scopes, resource) {
    const access = newToken();
    const refresh = newToken();
    const ins = db.prepare(
      "INSERT INTO oauth_tokens (token_hash, kind, client_id, scopes, resource, expires_at) VALUES (?,?,?,?,?,?)"
    );
    const res = resource ? String(resource) : null;
    ins.run(sha256(access), "access", clientId, scopes.join(" "), res, nowS() + ACCESS_TTL_S);
    ins.run(sha256(refresh), "refresh", clientId, scopes.join(" "), res, nowS() + REFRESH_TTL_S);
    return {
      access_token: access,
      token_type: "bearer",
      expires_in: ACCESS_TTL_S,
      refresh_token: refresh,
      scope: scopes.join(" "),
    };
  }

  const grantedScopes = (requested) => {
    const s = (requested || []).filter((x) => OAUTH_SCOPES.includes(x));
    return s.length ? s : [...OAUTH_SCOPES];
  };

  const clientsStore = {
    getClient(clientId) {
      const row = db.prepare("SELECT info FROM oauth_clients WHERE client_id = ?").get(clientId);
      return row ? JSON.parse(row.info) : undefined;
    },
    registerClient(client) {
      // The SDK's registration handler fills client_id (and secret if any).
      for (const uri of client.redirect_uris || []) {
        let u;
        try { u = new URL(uri); } catch { throw new InvalidClientMetadataError("Invalid redirect_uri"); }
        if (u.protocol !== "https:" || !REDIRECT_HOSTS.includes(u.hostname.toLowerCase())) {
          throw new InvalidClientMetadataError(`redirect_uri host not allowed: ${u.hostname}`);
        }
      }
      const full = { ...client, client_id: client.client_id || randomUUID() };
      db.prepare("INSERT OR REPLACE INTO oauth_clients (client_id, info, created_at) VALUES (?,?,?)").run(
        full.client_id,
        JSON.stringify(full),
        nowS()
      );
      return full;
    },
  };

  function renderConsent(res, { id, clientName, redirectHost, error }) {
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'");
    res.setHeader("Cache-Control", "no-store");
    res.status(error ? 401 : 200).type("html").send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect to StartSchool Human Map</title>
<style>
body{font-family:system-ui,sans-serif;background:#f6f5f2;color:#1d1d1f;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
main{background:#fff;padding:2rem;border-radius:12px;max-width:380px;width:90%;box-shadow:0 2px 12px rgba(0,0,0,.08)}
h1{font-size:1.2rem;margin:0 0 .75rem}p{line-height:1.45;font-size:.95rem}
input{width:100%;padding:.6rem;font-size:1rem;border:1px solid #ccc;border-radius:8px;box-sizing:border-box}
button{margin-top:1rem;width:100%;padding:.7rem;font-size:1rem;border:0;border-radius:8px;background:#1d1d1f;color:#fff;cursor:pointer}
.err{color:#9a3412}.muted{color:#666;font-size:.85rem}
</style></head><body><main>
<h1>Connect to StartSchool Human Map</h1>
<p><b>${escapeHtml(clientName)}</b> wants <b>full access</b> to interviews and profiles: read, edit, publish and delete.</p>
<p>After approval the access goes to <b>${escapeHtml(redirectHost)}</b>. Only approve if you started this connection there yourself.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/oauth/approve">
<input type="hidden" name="request" value="${escapeHtml(id)}">
<label for="pw">Admin password</label>
<input id="pw" name="password" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Approve</button>
</form></main></body></html>`);
  }

  const provider = {
    get clientsStore() {
      return clientsStore;
    },

    async authorize(client, params, res) {
      const id = randomBytes(16).toString("hex");
      pending.set(id, { client, params, expires: Date.now() + PENDING_TTL_MS });
      renderConsent(res, {
        id,
        clientName: client.client_name || "An MCP client",
        redirectHost: new URL(params.redirectUri).host,
      });
    },

    async challengeForAuthorizationCode(client, code) {
      const c = codes.get(code);
      if (!c || c.clientId !== client.client_id || c.expires < Date.now()) throw new InvalidGrantError("Invalid authorization code");
      return c.params.codeChallenge;
    },

    async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
      const c = codes.get(code);
      codes.delete(code); // single use
      if (!c || c.clientId !== client.client_id || c.expires < Date.now()) throw new InvalidGrantError("Invalid authorization code");
      if (redirectUri && redirectUri !== c.params.redirectUri) throw new InvalidGrantError("redirect_uri mismatch");
      return issueTokens(client.client_id, grantedScopes(c.params.scopes), c.params.resource);
    },

    async exchangeRefreshToken(client, refreshToken, scopes) {
      const h = sha256(refreshToken);
      const row = db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'").get(h);
      if (!row || row.client_id !== client.client_id || row.expires_at < nowS()) throw new InvalidGrantError("Invalid refresh token");
      db.prepare("DELETE FROM oauth_tokens WHERE token_hash = ?").run(h); // rotate
      const had = row.scopes.split(" ");
      const next = scopes?.length ? scopes.filter((s) => had.includes(s)) : had;
      return issueTokens(client.client_id, next.length ? next : had, row.resource);
    },

    async verifyAccessToken(token) {
      const row = db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'").get(sha256(token));
      if (!row || row.expires_at < nowS()) throw new InvalidTokenError("Invalid or expired token");
      return {
        token,
        clientId: row.client_id,
        scopes: row.scopes.split(" "),
        expiresAt: row.expires_at,
        resource: row.resource ? new URL(row.resource) : undefined,
      };
    },

    async revokeToken(client, { token }) {
      db.prepare("DELETE FROM oauth_tokens WHERE token_hash = ? AND client_id = ?").run(sha256(token), client.client_id);
    },
  };

  // POST /oauth/approve: the consent form. Checks the admin password, then
  // redirects back to the client with a one-time code.
  const approveRouter = express.Router();
  approveRouter.post("/oauth/approve", express.urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
    sweep();
    const ip = req.ip || "unknown";
    const p = pending.get(String(req.body?.request || ""));
    if (!p) {
      res.status(400).type("text").send("This sign-in request has expired. Start the connection again from ChatGPT.");
      return;
    }
    const fromIp = failures.filter((f) => f.ip === ip).length;
    if (fromIp >= FAIL_LIMIT_PER_IP || failures.length >= FAIL_LIMIT_GLOBAL) {
      res.status(429).type("text").send("Too many wrong passwords. Try again in 15 minutes.");
      return;
    }
    const { client, params } = p;
    if (!safeEqual(req.body?.password || "", adminPassword)) {
      failures.push({ ip, at: Date.now() });
      renderConsent(res, {
        id: req.body.request,
        clientName: client.client_name || "An MCP client",
        redirectHost: new URL(params.redirectUri).host,
        error: "Wrong password.",
      });
      return;
    }
    pending.delete(req.body.request);
    const code = newToken();
    codes.set(code, { clientId: client.client_id, params, expires: Date.now() + CODE_TTL_MS });
    const target = new URL(params.redirectUri);
    target.searchParams.set("code", code);
    if (params.state !== undefined) target.searchParams.set("state", params.state);
    res.redirect(302, target.href);
  });

  return { provider, approveRouter };
}
