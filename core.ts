import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { createWriteStream, createReadStream } from "node:fs";
import unzipper from "unzipper";
import archiver from "archiver";
import type { ProjectMeta } from "./types.js";

export const DATA_DIR = path.resolve(process.env.DATA_DIR || "./data");
export const PROJECTS_DIR = path.join(DATA_DIR, "projects");
export const BACKUPS_DIR = path.join(DATA_DIR, "backups");
export const EXPORTS_DIR = path.join(DATA_DIR, "exports");
export const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB || 100) * 1024 * 1024;
export const MAX_UNPACKED_BYTES = Number(process.env.MAX_UNPACKED_MB || 500) * 1024 * 1024;
export const MAX_FILES = Number(process.env.MAX_FILES_PER_PROJECT || 20000);

export async function initStorage() {
  for (const dir of [PROJECTS_DIR, BACKUPS_DIR, EXPORTS_DIR]) {
    await fs.promises.mkdir(dir, { recursive: true });
  }
}

export function newId() {
  return crypto.randomUUID();
}

export function safeProjectDir(id: string) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error("Invalid project ID");
  return path.join(PROJECTS_DIR, id);
}

export function safeFilePath(projectId: string, relativePath: string) {
  const root = path.resolve(safeProjectDir(projectId), "files");
  const normalized = relativePath.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error("Invalid relative file path");
  }
  const parts = normalized.split("/");
  if (parts.some(p => !p || p === "." || p === "..")) throw new Error("Unsafe file path");
  const target = path.resolve(root, ...parts);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error("Path escapes project");
  return target;
}

export async function readMeta(id: string): Promise<ProjectMeta> {
  const dir = safeProjectDir(id);
  const raw = await fs.promises.readFile(path.join(dir, "project.json"), "utf8");
  return JSON.parse(raw) as ProjectMeta;
}

export async function writeMeta(meta: ProjectMeta) {
  meta.updatedAt = new Date().toISOString();
  await fs.promises.writeFile(
    path.join(safeProjectDir(meta.id), "project.json"),
    JSON.stringify(meta, null, 2)
  );
}

export async function createProject(name: string, description = ""): Promise<ProjectMeta> {
  const id = newId();
  const dir = safeProjectDir(id);
  await fs.promises.mkdir(path.join(dir, "files"), { recursive: true });
  const meta: ProjectMeta = {
    id, name: name.trim().slice(0, 120) || "Untitled project",
    description: description.slice(0, 1000),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    fileCount: 0, totalBytes: 0
  };
  await fs.promises.writeFile(path.join(dir, "project.json"), JSON.stringify(meta, null, 2));
  return meta;
}

export async function listProjects(): Promise<ProjectMeta[]> {
  const entries = await fs.promises.readdir(PROJECTS_DIR, { withFileTypes: true });
  const results: ProjectMeta[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try { results.push(await readMeta(entry.name)); } catch { /* ignore incomplete folders */ }
  }
  return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function listFiles(projectId: string) {
  const root = path.join(safeProjectDir(projectId), "files");
  const output: Array<{ path: string; size: number }> = [];
  async function walk(dir: string) {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        const stat = await fs.promises.stat(full);
        output.push({ path: path.relative(root, full).split(path.sep).join("/"), size: stat.size });
        if (output.length > MAX_FILES) throw new Error("Project file count exceeds configured limit");
      }
    }
  }
  await walk(root);
  return output;
}

export async function refreshStats(id: string) {
  const meta = await readMeta(id);
  const files = await listFiles(id);
  meta.fileCount = files.length;
  meta.totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  await writeMeta(meta);
  return meta;
}

export async function backupProject(id: string) {
  const source = safeProjectDir(id);
  const backupId = `${Date.now()}-${newId()}`;
  const destination = path.join(BACKUPS_DIR, id, backupId);
  await fs.promises.mkdir(path.dirname(destination), { recursive: true });
  await fs.promises.cp(source, destination, { recursive: true, errorOnExist: true });
  return backupId;
}

export async function restoreBackup(id: string, backupId: string) {
  if (!/^[0-9a-zA-Z-]{10,100}$/.test(backupId)) throw new Error("Invalid backup ID");
  const source = path.join(BACKUPS_DIR, id, backupId);
  await fs.promises.access(path.join(source, "project.json"));
  const target = safeProjectDir(id);
  const temp = `${target}.restore-${newId()}`;
  await fs.promises.cp(source, temp, { recursive: true });
  await fs.promises.rm(target, { recursive: true, force: true });
  await fs.promises.rename(temp, target);
  return readMeta(id);
}

export async function extractZip(zipPath: string, projectId: string) {
  const root = path.join(safeProjectDir(projectId), "files");
  let totalBytes = 0;
  let fileCount = 0;
  const parser = createReadStream(zipPath).pipe(unzipper.Parse({ forceStream: true }));
  for await (const entry of parser) {
    const rawName = String(entry.path || "").replace(/\\/g, "/");
    const parts = rawName.split("/");
    const unsafe = !rawName || rawName.startsWith("/") ||
      /^[a-zA-Z]:/.test(rawName) || parts.some(p => p === "..");
    if (unsafe) {
      entry.autodrain();
      throw new Error(`Unsafe ZIP entry: ${rawName}`);
    }
    if (entry.type === "Directory") {
      await fs.promises.mkdir(path.join(root, ...parts.filter(Boolean)), { recursive: true });
      entry.autodrain();
      continue;
    }
    if (entry.type !== "File") {
      entry.autodrain();
      throw new Error(`Unsupported ZIP entry type: ${entry.type}`);
    }
    fileCount += 1;
    if (fileCount > MAX_FILES) {
      entry.autodrain();
      throw new Error("ZIP contains too many files");
    }
    const declaredSize = Number(entry.vars?.uncompressedSize || 0);
    totalBytes += declaredSize;
    if (totalBytes > MAX_UNPACKED_BYTES) {
      entry.autodrain();
      throw new Error("Unpacked ZIP exceeds configured size limit");
    }
    const target = path.resolve(root, ...parts);
    if (!target.startsWith(path.resolve(root) + path.sep)) {
      entry.autodrain();
      throw new Error("ZIP entry escapes project directory");
    }
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await pipeline(entry, createWriteStream(target, { flags: "wx" }));
  }
  return refreshStats(projectId);
}

export async function readFileText(id: string, relativePath: string) {
  const target = safeFilePath(id, relativePath);
  const stat = await fs.promises.stat(target);
  if (!stat.isFile()) throw new Error("Path is not a file");
  if (stat.size > 2 * 1024 * 1024) throw new Error("File exceeds 2 MB read limit");
  return fs.promises.readFile(target, "utf8");
}

export async function writeFileText(id: string, relativePath: string, content: string) {
  const target = safeFilePath(id, relativePath);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-${newId()}`;
  await fs.promises.writeFile(temp, content, "utf8");
  await fs.promises.rename(temp, target);
  return refreshStats(id);
}

export async function searchCode(id: string, query: string) {
  const files = await listFiles(id);
  const matches: Array<{ path: string; line: number; text: string }> = [];
  const needle = query.toLowerCase();
  for (const file of files) {
    if (file.size > 1024 * 1024) continue;
    const full = safeFilePath(id, file.path);
    const content = await fs.promises.readFile(full, "utf8").catch(() => "");
    content.split(/\r?\n/).forEach((line, index) => {
      if (line.toLowerCase().includes(needle) && matches.length < 200) {
        matches.push({ path: file.path, line: index + 1, text: line.slice(0, 500) });
      }
    });
    if (matches.length >= 200) break;
  }
  return matches;
}

export async function createZip(id: string) {
  const outputPath = path.join(EXPORTS_DIR, `${id}-${newId()}.zip`);
  const source = path.join(safeProjectDir(id), "files");
  await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(outputPath);
    const archive = archiver("zip", { zlib: { level: 6 } });
    output.on("close", () => resolve());
    output.on("error", reject);
    archive.on("error", reject);
    archive.pipe(output);
    archive.directory(source, false);
    void archive.finalize();
  });
  return outputPath;
}

export async function tempFilePath() {
  return path.join(os.tmpdir(), `project-mcp-${newId()}.zip`);
}
