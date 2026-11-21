import * as fs from "node:fs";

const DEFAULT_JSON_LIMIT = 1024 * 1024;

/**
 * Identify the observed revision of a file from a bigint stat result.
 * @param {import('node:fs').BigIntStats} stat Descriptor or path metadata.
 * @returns {string} The file identity and change metadata used for comparison.
 */
export function statSignature(stat) {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

/**
 * Read bounded JSON from a regular file without following symlinks.
 * @param {string} file Private JSON file to open without blocking on a FIFO.
 * @param {number} cap Maximum byte length.
 * @returns {unknown} Parsed JSON after checking descriptor identity and size.
 * @throws If the file is unsafe, changed during the read, or contains invalid JSON.
 */
export function readRegularJson(file, cap = DEFAULT_JSON_LIMIT) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(cap) || stat.size < 1n) throw new Error("Invalid bounded regular JSON file");
    const size = Number(stat.size);
    const buffer = Buffer.alloc(size + 1);
    let length = 0;
    for (;;) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      length += count;
      if (length > size) throw Object.assign(new Error("JSON file grew during read"), { code: "ERR_JSON_CHANGED" });
      if (!count) break;
    }
    if (length !== size || statSignature(stat) !== statSignature(fs.fstatSync(fd, { bigint: true }))) {
      throw Object.assign(new Error("JSON file changed during read"), { code: "ERR_JSON_CHANGED" });
    }
    try { return JSON.parse(buffer.subarray(0, length).toString("utf8")); }
    catch { throw new SyntaxError("Invalid bounded regular JSON"); }
  } finally { fs.closeSync(fd); }
}
