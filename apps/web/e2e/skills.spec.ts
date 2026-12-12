import { deflateRawSync } from "node:zlib";
import { expect, test } from "./fixtures/isolated";

/**
 * Seite „Skills“ (Entscheidung 0036, Baustein D): Zip hochladen, in der Liste und im Detail sehen, Skripte-Warnung, ungültiges Zip
 * abgelehnt, löschen. Die Git-Quelle verlangt https://; ihren Ablauf (Festlegen auf Commit, Update mit Diff) prüfen die Server-Tests
 * gegen ein lokales Repo, hier gibt es kein Netz.
 */

function crc32(data: Buffer): number {
  let c = ~0;
  for (const b of data) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}

/** Kleines Zip (Methode „deflate“) mit Unix-Rechten, genug für den Upload-Test */
function zip(files: Record<string, { text: string; mode?: number }>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [path, f] of Object.entries(files)) {
    const name = Buffer.from(path);
    const data = Buffer.from(f.text);
    const packed = deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, packed);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE((3 << 8) | 20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(crc32(data), 16);
    cen.writeUInt32LE(packed.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(((0o100000 | (f.mode ?? 0o644)) << 16) >>> 0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += 30 + name.length + packed.length;
  }
  const cenBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cenBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cenBuf, end]);
}

const md = (name: string): string => `---\nname: ${name}\ndescription: Prüft Beispiele\n---\nAnleitung für ${name}\n`;

test("Skill hochladen, ansehen, löschen; ungültige Zips werden abgelehnt", async ({ page }) => {
  await page.goto("/admin/skills");
  await expect(page.getByTestId("skills-board")).toBeVisible();
  await expect(page.getByTestId("skills-empty")).toBeVisible();

  // Ungültig: keine SKILL.md
  await page.getByTestId("skill-file").setInputFiles({ name: "kaputt.zip", mimeType: "application/zip", buffer: zip({ "readme.md": { text: "nichts" } }) });
  await page.getByTestId("skill-upload").click();
  await expect(page.getByTestId("form-error")).toContainText("SKILL.md");

  // Gültig, mit Skript
  await page.getByTestId("skill-file").setInputFiles({ name: "demo.zip", mimeType: "application/zip", buffer: zip({ "SKILL.md": { text: md("demo") }, "run.sh": { text: "#!/bin/sh\necho hi\n", mode: 0o755 } }) });
  await page.getByTestId("skill-upload").click();
  await expect(page.getByTestId("form-ok")).toContainText("demo");
  await expect(page.getByTestId("skill-row-demo")).toBeVisible();
  await expect(page.getByTestId("skill-row-demo").getByTestId("scripts-badge")).toBeVisible();

  await page.getByRole("link", { name: "demo" }).click();
  await expect(page.getByTestId("scripts-warning")).toBeVisible();
  await expect(page.getByTestId("skill-md")).toContainText("Anleitung für demo");
  await expect(page.getByTestId("skill-usage")).toContainText("Kein Agent");

  await page.getByTestId("delete-skill").getByRole("button").click();
  await expect(page).toHaveURL(/\/admin\/skills$/);
  await expect(page.getByTestId("skills-empty")).toBeVisible();
});
