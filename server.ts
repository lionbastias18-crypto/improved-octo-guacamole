import "dotenv/config";
import express from "express";
import cors from "cors";
import multer from "multer";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  MAX_UPLOAD_BYTES, createProject, extractZip, initStorage,
  listFiles, listProjects, readFileText, readMeta, writeFileText,
  backupProject, restoreBackup, createZip, refreshStats
} from "./core.js";
import { registerTools } from "./mcp-tools.js";

const app = express();
const PORT = Number(process.env.PORT || 10000);
const TOKEN = process.env.MCP_AUTH_TOKEN || "";
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
const AUTH0_ISSUER = process.env.AUTH0_ISSUER_BASE_URL
  ? `${process.env.AUTH0_ISSUER_BASE_URL.replace(/\/+$/, "")}/`
  : "";
const AUTH0_AUDIENCE = process.env.AUTH0_AUDIENCE || "";
const MCP_RESOURCE_URL = process.env.RESOURCE_SERVER_URL || `${PUBLIC_BASE_URL}/mcp`;
const RESOURCE_METADATA_URL = `${PUBLIC_BASE_URL}/.well-known/oauth-protected-resource`;
const AUTH0_JWKS = AUTH0_ISSUER
  ? createRemoteJWKSet(new URL(".well-known/jwks.json", AUTH0_ISSUER))
  : null;

const upload = multer({ dest: path.join(process.env.TMPDIR || "/tmp", "project-mcp-uploads"), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });

if (!TOKEN || TOKEN.length < 24) {
  console.warn("WARNING: Set MCP_AUTH_TOKEN to a random secret of at least 24 characters.");
}
if (AUTH0_ISSUER && !AUTH0_AUDIENCE) {
  console.warn("WARNING: AUTH0_AUDIENCE is required when AUTH0_ISSUER_BASE_URL is configured.");
}

const allowedOrigins = (process.env.ALLOWED_WEB_ORIGINS || "*").split(",").map(s => s.trim());
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes("*") || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("Origin not allowed"));
  }
}));
app.use(express.json({ limit: "12mb" }));
app.use(express.static("public"));

function matchesStaticToken(req: express.Request) {
  const header = req.header("authorization") || "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(supplied);
  const b = Buffer.from(TOKEN);
  return Boolean(TOKEN && a.length === b.length && crypto.timingSafeEqual(a, b));
}

function auth(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!matchesStaticToken(req)) {
    res.status(401).json({ error: "Unauthorized. Provide a valid Bearer token." });
    return;
  }
  next();
}

async function mcpAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (matchesStaticToken(req)) {
    next();
    return;
  }

  const header = req.header("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (token && AUTH0_ISSUER && AUTH0_AUDIENCE && AUTH0_JWKS) {
    try {
      await jwtVerify(token, AUTH0_JWKS, {
        issuer: AUTH0_ISSUER,
        audience: AUTH0_AUDIENCE
      });
      next();
      return;
    } catch (error) {
      console.warn("Rejected MCP access token:", error instanceof Error ? error.message : "token validation failed");
    }
  }

  res.setHeader("WWW-Authenticate", `Bearer resource_metadata="${RESOURCE_METADATA_URL}"`);
  res.status(401).json({
    error: "Unauthorized",
    error_description: "A valid Auth0 access token is required."
  });
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "project-mcp", version: "1.1.0" }));

app.get("/.well-known/oauth-protected-resource", (_req, res) => {
  if (!AUTH0_ISSUER || !AUTH0_AUDIENCE) {
    res.status(503).json({ error: "OAuth is not configured. Set AUTH0_ISSUER_BASE_URL and AUTH0_AUDIENCE." });
    return;
  }
  res.json({
    resource: MCP_RESOURCE_URL,
    authorization_servers: [AUTH0_ISSUER],
    bearer_methods_supported: ["header"]
  });
});

app.get("/api/limits", (_req, res) => res.json({
  dailyOperationLimit: null,
  dailyQuotaEnabled: false,
  maxUploadBytes: MAX_UPLOAD_BYTES,
  note: "No artificial daily operation quota. Infrastructure and storage limits still apply."
}));

app.get("/api/projects", auth, async (_req, res) => {
  try { res.json(await listProjects()); } catch (e) { res.status(500).json({ error: String(e) }); }
});
app.post("/api/projects", auth, async (req, res) => {
  try {
    const project = await createProject(String(req.body.name || "Untitled project"), String(req.body.description || ""));
    res.status(201).json(project);
  } catch (e) { res.status(400).json({ error: String(e) }); }
});
app.get("/api/projects/:id", auth, async (req, res) => {
  try { res.json(await refreshStats(req.params.id)); } catch (e) { res.status(404).json({ error: String(e) }); }
});
app.post("/api/projects/:id/upload", auth, upload.single("file"), async (req, res) => {
  const file = req.file;
  if (!file) { res.status(400).json({ error: "Upload a ZIP in the 'file' field." }); return; }
  try {
    const meta = await readMeta(req.params.id);
    await extractZip(file.path, meta.id);
    res.json(await readMeta(meta.id));
  } catch (e) {
    await fs.promises.rm(path.join(process.env.DATA_DIR || "./data", "projects", req.params.id), { recursive: true, force: true }).catch(() => {});
    res.status(400).json({ error: String(e) });
  } finally { await fs.promises.rm(file.path, { force: true }).catch(() => {}); }
});
app.get("/api/projects/:id/files", auth, async (req, res) => {
  try { res.json(await listFiles(req.params.id)); } catch (e) { res.status(400).json({ error: String(e) }); }
});
app.get("/api/projects/:id/file", auth, async (req, res) => {
  try { res.json({ path: String(req.query.path || ""), content: await readFileText(req.params.id, String(req.query.path || "")) }); }
  catch (e) { res.status(400).json({ error: String(e) }); }
});
app.put("/api/projects/:id/file", auth, async (req, res) => {
  try {
    const filePath = String(req.body.path || "");
    const content = String(req.body.content ?? "");
    const backup_id = await backupProject(req.params.id);
    const project = await writeFileText(req.params.id, filePath, content);
    res.json({ project, backup_id });
  } catch (e) { res.status(400).json({ error: String(e) }); }
});
app.post("/api/projects/:id/backup", auth, async (req, res) => {
  try { res.json({ backup_id: await backupProject(req.params.id) }); } catch (e) { res.status(400).json({ error: String(e) }); }
});
app.post("/api/projects/:id/restore", auth, async (req, res) => {
  try {
    const safety_backup_id = await backupProject(req.params.id);
    const project = await restoreBackup(req.params.id, String(req.body.backup_id || ""));
    res.json({ project, safety_backup_id });
  } catch (e) { res.status(400).json({ error: String(e) }); }
});
app.get("/api/projects/:id/export", auth, async (req, res) => {
  let zipPath = "";
  try {
    zipPath = await createZip(req.params.id);
    res.download(zipPath, `${req.params.id}.zip`, async () => {
      if (zipPath) await fs.promises.rm(zipPath, { force: true }).catch(() => {});
    });
  } catch (e) { res.status(400).json({ error: String(e) }); }
});
app.delete("/api/projects/:id", auth, async (req, res) => {
  try {
    const projectDir = path.join(process.env.DATA_DIR || "./data", "projects", req.params.id);
    await readMeta(req.params.id);
    await fs.promises.rm(projectDir, { recursive: true, force: true });
    res.json({ deleted: true, project_id: req.params.id });
  } catch (e) { res.status(400).json({ error: String(e) }); }
});

const downloadTokens = new Map<string, { path: string; expires: number }>();
app.get("/download/:token", async (req, res) => {
  const item = downloadTokens.get(req.params.token);
  if (!item || item.expires < Date.now()) {
    downloadTokens.delete(req.params.token);
    res.status(404).send("Download link expired or invalid.");
    return;
  }
  res.download(item.path, "project-export.zip", async () => {
    downloadTokens.delete(req.params.token);
    await fs.promises.rm(item.path, { force: true }).catch(() => {});
  });
});

app.post("/mcp", mcpAuth, async (req, res) => {
  const server = new McpServer({ name: "project-mcp", version: "1.1.0" });
  const registered = registerTools(server, PUBLIC_BASE_URL);
  const originalTool = registered.downloads;
  for (const [key, value] of originalTool) downloadTokens.set(key, value);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });
  res.on("close", () => { void transport.close(); void server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    for (const [key, value] of originalTool) downloadTokens.set(key, value);
  } catch (error) {
    console.error("MCP request failed", error);
    if (!res.headersSent) res.status(500).json({ error: "MCP request failed" });
  }
});

await initStorage();
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Project MCP listening on port ${PORT}`);
});
