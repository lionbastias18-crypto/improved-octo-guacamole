import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  backupProject, createProject, createZip, extractZip, listFiles, listProjects,
  readFileText, readMeta, restoreBackup, searchCode, tempFilePath, writeFileText,
  refreshStats, MAX_UPLOAD_BYTES, safeFilePath, safeProjectDir, writeMeta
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
      if (projectId) await fs.promises.rm(safeProjectDir(projectId), { recursive: true, force: true }).catch(() => {});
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
      const pathModule = await import("node:path");
      const dir = pathModule.join((await import("./core.js")).BACKUPS_DIR, args.project_id);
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

  // Ten additional project-management tools.

  server.tool("duplicate_project", "Duplicate a project and all its files into a new independent project workspace.", {
    project_id: z.string(),
    name: z.string().min(1).max(120).optional()
  }, async args => {
    let duplicateId = "";
    try {
      const source = await readMeta(args.project_id);
      const duplicate = await createProject(args.name || `${source.name} (copy)`, source.description);
      duplicateId = duplicate.id;
      const sourceFiles = safeProjectDir(args.project_id) + "/files";
      const targetFiles = safeProjectDir(duplicateId) + "/files";
      await fs.promises.cp(sourceFiles, targetFiles, { recursive: true, errorOnExist: true });
      return result({ message: "Project duplicated", project: await refreshStats(duplicateId) });
    } catch (e) {
      if (duplicateId) await fs.promises.rm(safeProjectDir(duplicateId), { recursive: true, force: true }).catch(() => {});
      return fail(e);
    }
  });

  server.tool("rename_project", "Change a project's display name without changing its ID or files.", {
    project_id: z.string(),
    name: z.string().trim().min(1).max(120)
  }, async args => {
    try {
      const meta = await readMeta(args.project_id);
      const previous_name = meta.name;
      meta.name = args.name;
      await writeMeta(meta);
      return result({ message: "Project renamed", previous_name, project: await readMeta(args.project_id) });
    } catch (e) { return fail(e); }
  });

  server.tool("update_project_description", "Update the description stored in a project's metadata.", {
    project_id: z.string(),
    description: z.string().max(1000)
  }, async args => {
    try {
      const meta = await readMeta(args.project_id);
      meta.description = args.description;
      await writeMeta(meta);
      return result({ message: "Project description updated", project: await readMeta(args.project_id) });
    } catch (e) { return fail(e); }
  });

  server.tool("create_project_folder", "Create a folder inside a project. Existing folders are left unchanged.", {
    project_id: z.string(),
    path: z.string().trim().min(1).max(1000)
  }, async args => {
    try {
      const folderPath = args.path.replace(/\\/g, "/").replace(/\/+$/, "");
      if (!folderPath) throw new Error("Folder path is required");
      const markerPath = safeFilePath(args.project_id, `${folderPath}/.mcp-folder-marker`);
      await fs.promises.mkdir(path.dirname(markerPath), { recursive: true });
      return result({ message: "Folder created", path: folderPath });
    } catch (e) { return fail(e); }
  });

  server.tool("create_project_file", "Create a new UTF-8 file. Fails if a file already exists at that path.", {
    project_id: z.string(),
    path: z.string().min(1).max(1000),
    content: z.string().max(2_000_000).optional()
  }, async args => {
    try {
      const target = safeFilePath(args.project_id, args.path);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const backup_id = await backupProject(args.project_id);
      await fs.promises.writeFile(target, args.content ?? "", { encoding: "utf8", flag: "wx" });
      const project = await refreshStats(args.project_id);
      return result({ message: "File created", path: args.path, backup_id, project });
    } catch (e) { return fail(e); }
  });

  server.tool("delete_project_file", "Delete one file after creating a full project backup. Directories are not accepted.", {
    project_id: z.string(),
    path: z.string().min(1).max(1000)
  }, async args => {
    try {
      const target = safeFilePath(args.project_id, args.path);
      const stat = await fs.promises.stat(target);
      if (!stat.isFile()) throw new Error("Path is not a file");
      const backup_id = await backupProject(args.project_id);
      await fs.promises.unlink(target);
      const project = await refreshStats(args.project_id);
      return result({ message: "File deleted", path: args.path, backup_id, project });
    } catch (e) { return fail(e); }
  });

  server.tool("move_project_file", "Move or rename a file within a project. The destination must not already exist; a backup is created first.", {
    project_id: z.string(),
    source_path: z.string().min(1).max(1000),
    destination_path: z.string().min(1).max(1000)
  }, async args => {
    try {
      const source = safeFilePath(args.project_id, args.source_path);
      const destination = safeFilePath(args.project_id, args.destination_path);
      const stat = await fs.promises.stat(source);
      if (!stat.isFile()) throw new Error("Source path is not a file");
      await fs.promises.access(destination).then(() => { throw new Error("Destination already exists"); }).catch(error => {
        if (error instanceof Error && error.message === "Destination already exists") throw error;
      });
      await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      const backup_id = await backupProject(args.project_id);
      await fs.promises.rename(source, destination);
      const project = await refreshStats(args.project_id);
      return result({ message: "File moved", source_path: args.source_path, destination_path: args.destination_path, backup_id, project });
    } catch (e) { return fail(e); }
  });

  server.tool("copy_project_file", "Copy a file within a project. The destination must not already exist; a backup is created first.", {
    project_id: z.string(),
    source_path: z.string().min(1).max(1000),
    destination_path: z.string().min(1).max(1000)
  }, async args => {
    try {
      const source = safeFilePath(args.project_id, args.source_path);
      const destination = safeFilePath(args.project_id, args.destination_path);
      const stat = await fs.promises.stat(source);
      if (!stat.isFile()) throw new Error("Source path is not a file");
      await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      const backup_id = await backupProject(args.project_id);
      await fs.promises.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
      const project = await refreshStats(args.project_id);
      return result({ message: "File copied", source_path: args.source_path, destination_path: args.destination_path, backup_id, project });
    } catch (e) { return fail(e); }
  });

  server.tool("get_project_file_info", "Get metadata for one file without returning its contents.", {
    project_id: z.string(),
    path: z.string().min(1).max(1000)
  }, async args => {
    try {
      const target = safeFilePath(args.project_id, args.path);
      const stat = await fs.promises.stat(target);
      if (!stat.isFile()) throw new Error("Path is not a file");
      return result({
        path: args.path,
        size_bytes: stat.size,
        extension: path.extname(args.path),
        modified_at: stat.mtime.toISOString(),
        created_at: stat.birthtime.toISOString(),
        is_empty: stat.size === 0
      });
    } catch (e) { return fail(e); }
  });

  server.tool("compare_project_files", "Compare two UTF-8 files line by line and return a bounded list of differing line numbers.", {
    project_id: z.string(),
    left_path: z.string().min(1).max(1000),
    right_path: z.string().min(1).max(1000)
  }, async args => {
    try {
      const [left, right] = await Promise.all([
        readFileText(args.project_id, args.left_path),
        readFileText(args.project_id, args.right_path)
      ]);
      const leftLines = left.split(/\r?\n/);
      const rightLines = right.split(/\r?\n/);
      const totalLines = Math.max(leftLines.length, rightLines.length);
      const changes: Array<{ line: number; left: string | null; right: string | null }> = [];
      for (let index = 0; index < totalLines; index++) {
        const a = leftLines[index] ?? null;
        const b = rightLines[index] ?? null;
        if (a !== b && changes.length < 100) changes.push({ line: index + 1, left: a, right: b });
      }
      let totalChanges = 0;
      for (let index = 0; index < totalLines; index++) {
        if ((leftLines[index] ?? null) !== (rightLines[index] ?? null)) totalChanges++;
      }
      return result({
        identical: totalChanges === 0,
        left_path: args.left_path,
        right_path: args.right_path,
        left_lines: leftLines.length,
        right_lines: rightLines.length,
        differing_line_count: totalChanges,
        changes,
        truncated: totalChanges > changes.length,
        note: "Comparison is line-by-line; inserted lines can make later line numbers differ."
      });
    } catch (e) { return fail(e); }
  });

  return { downloads };
}
