import { writeZip } from "../src/skill-zip.js";

export const skillMd = (name: string, description = "Macht etwas Nützliches", body = "Anleitung"): string => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

export const zipOf = (files: Record<string, string>, extra: { path: string; data?: Buffer; mode?: number; symlink?: boolean; deflate?: boolean }[] = []): Buffer =>
  writeZip([...Object.entries(files).map(([path, data]) => ({ path, data: Buffer.from(data) })), ...extra.map((e) => ({ path: e.path, data: e.data ?? Buffer.alloc(0), ...(e.mode === undefined ? {} : { mode: e.mode }), ...(e.symlink ? { symlink: true } : {}), ...(e.deflate ? { deflate: true } : {}) }))]);
