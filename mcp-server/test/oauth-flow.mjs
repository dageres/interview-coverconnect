// End-to-end check of the OAuth sign-in a ChatGPT connector performs, plus
// the static-token path. Run against a live server:
//   CONSENT_PW=<admin password> STATIC_TOKEN=<MCP_TOKEN> node test/oauth-flow.mjs http://localhost:3102
// It registers one throwaway client and revokes the tokens it gets.
import { createHash, randomBytes } from "crypto";

const B = process.argv[2] || "http://localhost:3102";
const STATIC = process.env.STATIC_TOKEN;
const PW = process.env.CONSENT_PW;
if (!PW) { console.error("CONSENT_PW is required"); process.exit(2); }

const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(c ? "PASS" : "FAIL", m); };

let r = await fetch(B + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
ok(r.status === 401 && /resource_metadata/.test(r.headers.get("www-authenticate") || ""), "401 + WWW-Authenticate: " + r.headers.get("www-authenticate"));
const prm = await j(await fetch(B + "/.well-known/oauth-protected-resource/mcp"));
ok(prm.resource && prm.resource.endsWith("/mcp"), "protected resource metadata " + JSON.stringify(prm));
const bare = await j(await fetch(B + "/.well-known/oauth-protected-resource"));
ok(bare.resource === prm.resource, "bare protected resource metadata");
const as = await j(await fetch(B + "/.well-known/oauth-authorization-server"));
ok(as.registration_endpoint && as.code_challenge_methods_supported?.includes("S256"), "AS metadata, authorize at " + as.authorization_endpoint);
// Endpoints in metadata are public URLs; when testing locally, call them on B.
const local = (u) => B + new URL(u).pathname;

const evil = await fetch(local(as.registration_endpoint), {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: ["https://evil.example/cb"], token_endpoint_auth_method: "none" }),
});
ok(evil.status === 400, "registration with a non-ChatGPT redirect is refused");
const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
const reg = await j(await fetch(local(as.registration_endpoint), {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "oauth-flow test", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
}));
ok(reg.client_id, "dynamic client registration");

const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const au = new URL(local(as.authorization_endpoint));
Object.entries({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "st8", scope: "read", resource: prm.resource })
  .forEach(([k, v]) => au.searchParams.set(k, v));
const html = await (await fetch(au, { redirect: "manual" })).text();
const reqId = html.match(/name="request" value="([^"]+)"/)?.[1];
ok(reqId, "consent page shown");

const form = (o) => ({ method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o) });
r = await fetch(B + "/oauth/approve", form({ request: reqId, password: "wrong-password" }));
ok(r.status === 401, "wrong password rejected");
r = await fetch(B + "/oauth/approve", form({ request: reqId, password: PW }));
const loc = new URL(r.headers.get("location"));
ok(r.status === 302 && loc.searchParams.get("state") === "st8" && loc.searchParams.get("code"), "redirected back to " + loc.origin + loc.pathname);
const code = loc.searchParams.get("code");

const tokReq = (o) => fetch(local(as.token_endpoint), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o) });
ok((await tokReq({ grant_type: "authorization_code", code, code_verifier: "x".repeat(43), client_id: reg.client_id, redirect_uri: redirect })).status === 400, "wrong PKCE verifier rejected");
const tok = await j(await tokReq({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect, resource: prm.resource }));
ok(tok.access_token && tok.refresh_token, `token exchange (scope=${tok.scope}, expires_in=${tok.expires_in})`);
ok((await tokReq({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect })).status === 400, "code is single-use");

const rpc = (t, body) => fetch(B + "/mcp", { method: "POST", headers: { authorization: "Bearer " + t, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) }).then((x) => x.text());
const parse = (s) => { const m = s.match(/data: (.*)/); return JSON.parse(m ? m[1] : s); };
const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
ok(parse(await rpc(tok.access_token, init)).result?.serverInfo?.name === "interview-admin", "initialize with OAuth token");
const names = (s) => (parse(s).result?.tools || []).map((t) => t.name);
const ro = names(await rpc(tok.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" }));
const wantRO = process.env.EXPECT_OAUTH_READONLY === "1";
ok(wantRO ? ro.length === 5 && !ro.some((n) => /update|publish|delete/.test(n)) : ro.length === 8, `OAuth tools (${wantRO ? "read-only" : "full"}): ` + ro.join(", "));
const del = parse(await rpc(tok.access_token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "delete_profile", arguments: { profile_id: 999999 } } }));
// profile 999999 does not exist: full access answers "Profile not found", read-only refuses the tool.
ok(!JSON.stringify(del).includes('"success":true') && (wantRO ? (del.error || del.result?.isError) : JSON.stringify(del).includes("Profile not found")), wantRO ? "OAuth cannot call delete_profile" : "OAuth reaches delete_profile (no-op on missing id)");
const stats = await rpc(tok.access_token, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_stats", arguments: {} } });
ok(/total_interviews/.test(stats), "get_stats with OAuth token");
if (STATIC) {
  const full = names(await rpc(STATIC, { jsonrpc: "2.0", id: 2, method: "tools/list" }));
  ok(full.length === 8, "static token sees all tools: " + full.length);
}

const rf = await j(await tokReq({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id }));
ok(rf.access_token && rf.access_token !== tok.access_token, "refresh token works");
ok((await tokReq({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id })).status === 400, "used refresh token is rotated out");
ok((await fetch(B + "/mcp", { method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json" }, body: "{}" })).status === 401, "garbage token -> 401");

const revoke = (t) => fetch(local(as.revocation_endpoint), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: t, client_id: reg.client_id }) });
await revoke(rf.refresh_token);
await revoke(rf.access_token);
await revoke(tok.access_token);
ok((await fetch(B + "/mcp", { method: "POST", headers: { authorization: "Bearer " + rf.access_token, "content-type": "application/json" }, body: "{}" })).status === 401, "revoked token -> 401");

console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
