// The tables as they were before adoption, read out of the pre-adopt backups
// PocketBase took (adoptTables makes one before it touches anything). repair()
// needs them for the source's own nullability and defaults, which the adopted
// table no longer carries.
//
// The backups come through PocketBase's API rather than off disk, so this works
// when PocketBase runs remotely. Each is a zip; only its data.db is extracted,
// streamed to a temp file, and opened read-only with node:sqlite. On a runtime
// without node:sqlite, or with no pre-adopt backup left, every lookup is null
// and repair() fixes only what needs no source.
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");

module.exports = (() => {
  const PREFIX = "pre-adopt-";

  // Enough of the zip format to find one entry: the end-of-central-directory
  // record, then the central directory, then the entry's local header. No zip64,
  // so an archive over 4 GB is refused rather than misread.
  async function extractEntry(zipPath, name, outPath) {
    const fd = fs.openSync(zipPath, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const tailSize = Math.min(size, 65557);
      const tail = Buffer.alloc(tailSize);
      fs.readSync(fd, tail, 0, tailSize, size - tailSize);
      const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      if (eocd < 0) throw new Error("not a zip");
      const entries = tail.readUInt16LE(eocd + 10);
      const dirSize = tail.readUInt32LE(eocd + 12);
      const dirOffset = tail.readUInt32LE(eocd + 16);
      if (dirOffset === 0xffffffff) throw new Error("zip64 is not supported");

      const dir = Buffer.alloc(dirSize);
      fs.readSync(fd, dir, 0, dirSize, dirOffset);
      let at = 0;
      for (let i = 0; i < entries; i++) {
        const method = dir.readUInt16LE(at + 10);
        const compressed = dir.readUInt32LE(at + 20);
        const nameLength = dir.readUInt16LE(at + 28);
        const extraLength = dir.readUInt16LE(at + 30);
        const commentLength = dir.readUInt16LE(at + 32);
        const localOffset = dir.readUInt32LE(at + 42);
        const entryName = dir.toString("utf8", at + 46, at + 46 + nameLength);
        at += 46 + nameLength + extraLength + commentLength;
        if (entryName !== name) continue;

        const local = Buffer.alloc(30);
        fs.readSync(fd, local, 0, 30, localOffset);
        const start = localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
        const input = fs.createReadStream(zipPath, { start, end: start + compressed - 1 });
        const output = fs.createWriteStream(outPath);
        if (method === 0) await pipeline(input, output);
        else if (method === 8) await pipeline(input, zlib.createInflateRaw(), output);
        else throw new Error(`compression method ${method} is not supported`);
        return true;
      }
      return false;
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Returns { sourceFor(table), close() }. sourceFor gives the oldest backup's
   * pragma_table_info rows for a table that was still a raw table there, else
   * null. close() removes the temp files.
   */
  async function open(pb, logger) {
    const temps = [];
    const dbs = [];
    const none = { sourceFor: async () => null, close: () => {} };

    let DatabaseSync;
    try {
      ({ DatabaseSync } = require("node:sqlite"));
    } catch (_) {
      logger.warn(
        "Adoption repair: this server's Node has no node:sqlite, so only ids are repaired"
      );
      return none;
    }

    const backups = (await pb.backups.getFullList({ requestKey: null }))
      .filter((b) => b.key.startsWith(PREFIX))
      .sort((a, b) => String(a.modified).localeCompare(String(b.modified)));
    if (!backups.length) return none;

    const token = await pb.files.getToken({ requestKey: null });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tdb-repair-"));
    temps.push(dir);
    for (const backup of backups) {
      try {
        const zipPath = path.join(dir, backup.key);
        const res = await fetch(pb.backups.getDownloadURL(token, backup.key));
        if (!res.ok) throw new Error(`download answered ${res.status}`);
        await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(zipPath));
        const dbPath = `${zipPath}.data.db`;
        const found = await extractEntry(zipPath, "data.db", dbPath);
        fs.rmSync(zipPath, { force: true });
        if (found) dbs.push(new DatabaseSync(dbPath, { readOnly: true }));
      } catch (error) {
        logger.warn(`Adoption repair: could not read backup ${backup.key}: ${error.message}`);
      }
    }

    return {
      // A backup in which the table is already PocketBase-shaped (its random
      // TEXT id default) is after adoption, so it is not a source.
      sourceFor: async (table) => {
        for (const db of dbs) {
          const row = db
            .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
            .get(table);
          if (row && !String(row.sql).includes("randomblob")) {
            return db
              .prepare('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)')
              .all(table);
          }
        }
        return null;
      },
      close: () => {
        for (const db of dbs) db.close();
        for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
      },
    };
  }

  return { open, extractEntry };
})();
