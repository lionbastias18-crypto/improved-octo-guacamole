import crypto from "node:crypto";
import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  backupProject, createProject, createZip, extractZip, listFiles, listProjects,
  readFileText, readMeta, restoreBackup, searchCode, tempFilePath, writeFileText,
  refreshStats, MAX_UPLOAD_BYTES
} from "./core.js";
import type { EditPreview } from "./types.js";

const previews = new Map<string, EditPreview>();
const downloads = new Map<string, { path: string; expires: number }>();

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}
function fail(error: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }] };
}
function hash(text: string) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export function registerTools(server: McpServer, publicBaseUrl: string) {
  server.tool("create_project", "Create an empty project workspace.", {
    name: z.string().min(1).max(120),
    description: z.string().max(1000).optional()
  }, async args => {
    try { return result(await createProject(args.name, args.description)); } catch (e) { return fail(e); }
  });

  server.tool("list_projects", "List all stored projects and their metadata.", {}, async () => {
    try { return result(await listProjects()); } catch (e) { return fail(e); }
  });

  server.tool("inspect_project", "Inspect project metadata and file statistics.", {
    project_id: z.string()
  }, async args => {
    try {
      const meta = await refreshStats(args.project_id);
      return result({ ...meta, topLevelFiles: (await listFiles(args.project_id)).slice(0, 100) });
    } catch (e) { return fail(e); }
  });

  server.tool("upload_project_zip", "Upload a ZIP as a new project. Supply the ZIP bytes as base64; use the web upload page for large files.", {
    name: z.string().min(1).max(120),
    zip_base64: z.string().min(1),
    description: z.string().max(1000).optional()
  }, async args => {
    let temp = "";
    let projectId = "";
    try {
      const buffer = Buffer.from(args.zip_base64, "base64");
      if (!buffer.length || buffer.length > MAX_UPLOAD_BYTES) throw new Error("ZIP is empty or exceeds upload limit");
      temp = await tempFilePath();
      await fs.promises.writeFile(temp, buffer, { flag: "wx" });
      const project = await createProject(args.name, args.description);
      projectId = project.id;
      await extractZip(temp, projectId);
      return result({ message: "Project imported", project: await readMeta(projectId) });
    } catch (e) {
      if (projectId) await fs.promises.rm((await import("./core.js")).safeProjectDir(projectId), { recursive: true, force: true }).catch(() => {});
      return fail(e);
    } finally {
      if (temp) await fs.promises.rm(temp, { force: true }).catch(() => {});
    }
  });

  server.tool("list_project_files", "List project files and sizes.", {
    project_id: z.string()
  }, async args => {
    try { return result(await listFiles(args.project_id)); } catch (e) { return fail(e); }
  });

  server.tool("read_project_file", "Read a UTF-8 project file (maximum 2 MB).", {
    project_id: z.string(),
    path: z.string().min(1).max(1000)
  }, async args => {
    try { return result({ path: args.path, content: await readFileText(args.project_id, args.path) }); } catch (e) { return fail(e); }
  });

  server.tool("search_project_code", "Search text across project files; returns at most 200 matches.", {
    project_id: z.string(),
    query: z.string().min(1).max(300)
  }, async args => {
    try { return result(await searchCode(args.project_id, args.query)); } catch (e) { return fail(e); }
  });

  server.tool("edit_project_file", "Directly replace a UTF-8 file after creating a full project backup.", {
    project_id: z.string(),
    path: z.string().min(1).max(1000),
    content: z.string().max(2_000_000)
  }, async args => {
    try {
      const backup_id = await backupProject(args.project_id);
      const meta = await writeFileText(args.project_id, args.path, args.content);
      return result({ message: "File updated", path: args.path, backup_id, project: meta });
    } catch (e) { return fail(e); }
  });

  server.tool("preview_project_edit", "Prepare an edit without changing the file. Returns a preview ID and base hash.", {
    project_id: z.string(),
    path: z.string().min(1).max(1000),
    content: z.string().max(2_000_000)
  }, async args => {
    try {
      const current = await readFileText(args.project_id, args.path);
      const preview: EditPreview = {
        id: crypto.randomUUID(), projectId: args.project_id, path: args.path,
        content: args.content, baseHash: hash(current), createdAt: Date.now()
      };
      previews.set(preview.id, preview);
      return result({ preview_id: preview.id, path: preview.path, old_characters: current.length, new_characters: args.content.length, expires_in_minutes: 60 });
    } catch (e) { return fail(e); }
  });

  server.tool("apply_project_edit", "Apply a previously prepared edit if the original file has not changed.", {
    project_id: z.string(),
    preview_id: z.string()
  }, async args => {
    try {
      const preview = previews.get(args.preview_id);
      if (!preview || preview.projectId !== args.project_id) throw new Error("Preview not found or expired");
      if (Date.now() - preview.createdAt > 60 * 60 * 1000) {
        previews.delete(args.preview_id);
        throw new Error("Preview expired");
      }
      const current = await readFileText(args.project_id, preview.path);
      if (hash(current) !== preview.baseHash) throw new Error("File changed after preview; create a new preview");
      const backup_id = await backupProject(args.project_id);
      const project = await writeFileText(args.project_id, preview.path, preview.content);
      previews.delete(args.preview_id);
      return result({ message: "Preview applied", path: preview.path, backup_id, project });
    } catch (e) { return fail(e); }
  });

  server.tool("create_project_backup", "Create a full backup of a project.", {
    project_id: z.string()
  }, async args => {
    try { return result({ backup_id: await backupProject(args.project_id) }); } catch (e) { return fail(e); }
  });

  server.tool("restore_project_backup", "Restore a full project backup. Current files are replaced.", {
    project_id: z.string(),
    backup_id: z.string()
  }, async args => {
    try {
      const safety_backup = await backupProject(args.project_id);
      const project = await restoreBackup(args.project_id, args.backup_id);
      return result({ message: "Backup restored", safety_backup_id: safety_backup, project });
    } catch (e) { return fail(e); }
  });

  server.tool("get_project_history", "List available backup IDs for a project.", {
    project_id: z.string()
  }, async args => {
    try {
      const fs = await import("node:fs");
      const path = await import("node:path");
      const dir = path.join((await import("./core.js")).BACKUPS_DIR, args.project_id);
      const entries = await fs.promises.readdir(dir).catch(() => []);
      return result(entries.sort().reverse());
    } catch (e) { return fail(e); }
  });

  server.tool("export_project_zip", "Create a ZIP export and return a temporary download URL.", {
    project_id: z.string()
  }, async args => {
    try {
      const zipPath = await createZip(args.project_id);
      const token = crypto.randomBytes(32).toString("hex");
      downloads.set(token, { path: zipPath, expires: Date.now() + 30 * 60 * 1000 });
      return result({ download_url: `${publicBaseUrl.replace(/\/$/, "")}/download/${token}`, expires_in_minutes: 30 });
    } catch (e) { return fail(e); }
  });

  return { downloads };
}
