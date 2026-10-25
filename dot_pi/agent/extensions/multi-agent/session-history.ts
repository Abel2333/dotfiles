import * as fs from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";

/** Supported v3 entry kinds shared by both history profiles; each profile validates its own fields. */
export const SESSION_ENTRY_TYPES = new Set(["message", "model_change", "thinking_level_change", "usage", "compaction", "context_edit", "branch_summary", "custom", "custom_message", "label", "session_info"]);

/** Read stable bounded regular bytes without following links or blocking on special files; strict files require a single link. */
export function readSessionBytes(file: string, profile: "legacy-scout" | "strict", cap = 16 * 1024 * 1024): Buffer {
  const invalid = profile === "strict" ? "Unsupported bounded resume file" : "Invalid source session file";
  if (fs.realpathSync(file) !== file) throw new Error(profile === "strict" ? "Redirected resume file" : "Redirected source session file");
  const initial = fs.lstatSync(file, { bigint: true });
  if (!initial.isFile()) throw new Error(invalid);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const signature = (s: fs.BigIntStats) => [s.dev, s.ino, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join(":");
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || signature(stat) !== signature(initial) || (profile === "strict" && stat.nlink !== 1n) ||
        stat.size < 1n || stat.size > BigInt(cap)) throw new Error(invalid);
    const buffer = Buffer.alloc(Number(stat.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== Number(stat.size) || signature(stat) !== signature(fs.fstatSync(fd, { bigint: true })) ||
        signature(stat) !== signature(fs.lstatSync(file, { bigint: true }))) throw new Error("Source session file changed during read");
    return buffer.subarray(0, length);
  } finally { fs.closeSync(fd); }
}

const object = (value: any) => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: any) => typeof value === "string" && value.length > 0;

/** Validate shared content shapes with explicit legacy tolerance or strict role-specific allowed parts; never transform content. */
export function sessionContent(value: any, profile: "legacy-scout" | "strict", allowed = ["text", "image", "thinking", "toolCall"], stringAllowed = true): boolean {
  const legacy = profile === "legacy-scout";
  return (stringAllowed && typeof value === "string") || (Array.isArray(value) && value.every(part => {
    if (!(legacy ? part && typeof part === "object" : object(part)) || !allowed.includes(part.type)) return false;
    switch (part.type) {
      case "text": return typeof part.text === "string";
      case "image": return legacy ? typeof part.data === "string" && typeof part.mimeType === "string" : text(part.data) && text(part.mimeType);
      case "thinking": return typeof part.thinking === "string" || (!legacy && part.redacted === true && text(part.thinkingSignature));
      case "toolCall": return legacy
        ? typeof part.id === "string" && typeof part.name === "string" && !!part.arguments && typeof part.arguments === "object"
        : text(part.id) && text(part.name) && object(part.arguments);
      default: return false;
    }
  }));
}

/** Project already validated v3 entries using official Pi ancestry/context semantics without opening or writing a session. */
export function projectSession(cwd: string, entries: any[]) {
  const manager = SessionManager.inMemory(cwd, undefined, entries);
  const context = manager.buildSessionContext();
  const branch = manager.getBranch();
  const lastAssistant = [...branch].reverse().find(e => e.type === "message" && e.message.role === "assistant") as any;
  return { context, branch, lastAssistant };
}
