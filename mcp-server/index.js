import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./tools.js";

// Transports:
//   stdio (default)  — Claude Code admin access on the box, all tools.
//   --http           — public, behind nginx at https://interview.coverconnect.co
//     /mcp            Streamable HTTP (ChatGPT browser connectors), OAuth sign-in
//     /sse + /messages legacy SSE (CrewAI), static MCP_TOKEN or OAuth
//   Static MCP_TOKEN  -> all tools. OAuth (ChatGPT) -> all tools, unless MCP_OAUTH_READONLY=1.

async function startHttp() {
  const express = (await import("express")).default;
  const { SSEServerTransport } = await import("@modelcontextprotocol/sdk/server/sse.js");
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } = await import("@modelcontextprotocol/sdk/server/auth/router.js");
  const { requireBearerAuth } = await import("@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js");
  const { createOAuthProvider, OAUTH_SCOPES } = await import("./oauth.js");
  const { createHash, timingSafeEqual } = await import("crypto");

  const port = parseInt(process.env.MCP_PORT, 10) || 3102;
  const staticToken = process.env.MCP_TOKEN;
  const publicUrl = new URL(process.env.MCP_PUBLIC_URL || process.env.PUBLIC_URL || "https://interview.coverconnect.co");
  const issuerUrl = new URL(publicUrl.origin);
  const resourceUrl = new URL("/mcp", issuerUrl);
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);

  const app = express();
  app.set("trust proxy", 1); // nginx in front: real client IP for rate limits

  const { provider, approveRouter } = createOAuthProvider({ adminPassword: process.env.ADMIN_PASSWORD });
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl,
      resourceServerUrl: resourceUrl,
      scopesSupported: OAUTH_SCOPES,
      resourceName: "StartSchool Human Map",
      // SDK default expires client secrets after 30 days, which would break refresh.
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    })
  );
  // Some clients ask for the metadata without the /mcp suffix.
  app.get("/.well-known/oauth-protected-resource", (_req, res) => {
    res.json({
      resource: resourceUrl.href,
      authorization_servers: [issuerUrl.href],
      scopes_supported: OAUTH_SCOPES,
      resource_name: "StartSchool Human Map",
    });
  });
  app.use(approveRouter);

  const oauthReadOnly = process.env.MCP_OAUTH_READONLY === "1";
  const oauthAuth = requireBearerAuth({ verifier: provider, requiredScopes: ["read"], resourceMetadataUrl });
  const hash = (s) => createHash("sha256").update(String(s)).digest();
  // Static token -> full access; anything else goes through OAuth.
  function auth(req, res, next) {
    const h = req.headers.authorization || "";
    if (staticToken && h.startsWith("Bearer ") && timingSafeEqual(hash(h.slice(7)), hash(staticToken))) {
      req.mcpReadOnly = false;
      req.mcpPrincipal = "static";
      return next();
    }
    oauthAuth(req, res, (err) => {
      if (err) return next(err);
      req.mcpReadOnly = oauthReadOnly;
      req.mcpPrincipal = `oauth:${req.auth?.clientId}`;
      next();
    });
  }

  // --- Streamable HTTP, stateless: a fresh server + transport per request ---
  app.post("/mcp", auth, express.json({ limit: "1mb" }), async (req, res) => {
    const server = createServer({ readOnly: req.mcpReadOnly });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      process.stderr.write(`MCP /mcp error: ${err.message}\n`);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });
  const methodNotAllowed = (_req, res) =>
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  app.get("/mcp", auth, methodNotAllowed);
  app.delete("/mcp", auth, methodNotAllowed);

  // --- Legacy SSE: one server per session ---
  // nginx serves this under /mcp/ (prefix stripped) and also routes /messages here.
  const sessions = new Map(); // sessionId -> { transport, principal }
  app.get("/sse", auth, async (req, res) => {
    try {
      const server = createServer({ readOnly: req.mcpReadOnly });
      const transport = new SSEServerTransport("/messages", res);
      sessions.set(transport.sessionId, { transport, principal: req.mcpPrincipal });
      res.on("close", () => {
        sessions.delete(transport.sessionId);
        server.close().catch(() => {});
      });
      await server.connect(transport);
    } catch (err) {
      process.stderr.write(`MCP /sse error: ${err.message}\n`);
      if (!res.headersSent) res.status(500).end();
    }
  });
  app.post("/messages", auth, async (req, res) => {
    try {
      const s = sessions.get(String(req.query.sessionId || ""));
      if (!s) return res.status(404).json({ error: "Unknown or expired session" });
      // Only the credential that opened a session may drive it.
      if (s.principal !== req.mcpPrincipal) return res.status(403).json({ error: "Session belongs to another credential" });
      await s.transport.handlePostMessage(req, res);
    } catch (err) {
      process.stderr.write(`MCP /messages error: ${err.message}\n`);
      if (!res.headersSent) res.status(500).end();
    }
  });

  app.listen(port, "127.0.0.1", () => {
    process.stderr.write(`MCP server (HTTP) on http://127.0.0.1:${port} — public ${resourceUrl.href}\n`);
  });
}

async function main() {
  if (process.argv.includes("--http")) {
    await startHttp();
  } else {
    await createServer().connect(new StdioServerTransport());
  }
}

main().catch((err) => {
  process.stderr.write(`MCP server error: ${err.message}\n`);
  process.exit(1);
});
