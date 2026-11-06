/**
 * Memory extension for pi-agent.
 *
 * Provides conservative long-term memory:
 * - SQLite + FTS5 storage under ~/.pi/agent/memory/memory.db
 * - Explicit saves with stable identity and version checks
 * - Deterministic recall and small automatic context injection
 * - Manual commands including scoped, confirmed memory maintenance
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { recordView, saveRecord } from "./records.mjs";
import { registerMaintenance } from "./maintenance.ts";

const StringEnum = <T extends readonly string[]>(
  values: T,
  options: Record<string, unknown> = {},
) => Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });

type MemoryScope = "user" | "project" | "env" | "task";
type MemoryKind = "preference" | "convention" | "fact" | "decision" | "todo";
type MemoryStatus = "active" | "stale" | "superseded";

interface MemoryConfig {
  enabled: boolean;
  extractionEnabled: boolean;
  useCurrentModelIfUnset: boolean;
  minConfidence: number;
  autoInjectEnabled: boolean;
  autoInjectMaxItems: number;
  autoInjectTokenBudget: number;
  extractorModel?: { provider: string; model: string };
  llmRerankEnabled: boolean;
}

interface MemoryRecord {
  id: number;
  scope: MemoryScope;
  project_key: string | null;
  kind: MemoryKind;
  subject: string;
  content: string;
  keywords: string;
  confidence: number;
  pinned: number;
  status: MemoryStatus;
  source_session: string | null;
  source_entry_ids: string;
  evidence_source: ExtractedMemory["evidenceSource"];
  evidence: string;
  created_at: string;
  updated_at: string;
  last_seen_at: string | null;
  last_injected_at: string | null;
  expires_at: string | null;
}

interface ExtractedMemory {
  scope: MemoryScope;
  kind: MemoryKind;
  subject: string;
  content: string;
  keywords?: string[];
  confidence: number;
  ttlDays?: number | null;
  evidenceSource?: "user" | "tool" | "mixed" | "assistant" | "unknown";
  evidence?: string;
}

/** Register memory tools and commands with an isolated store/clock when embedded.
 * @param pi Host registration API.
 * @param options Internal store, clock and environment overrides; never model arguments.
 * @returns Nothing. Registers handlers; opens SQLite lazily or on session_start.
 * @throws On invalid host registration or store access when handlers execute.
 */
export function createMemoryExtension(
  pi: ExtensionAPI,
  options: {
    memoryDir?: string;
    now?: () => number;
    home?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  const home = options.home ?? os.homedir();
  const clock = options.now ?? Date.now;
  const environment = options.env ?? process.env;
  const MEMORY_DIR =
    options.memoryDir ?? path.join(home, ".pi", "agent", "memory");
  const CONFIG_FILE = path.join(MEMORY_DIR, "config.json");
  const DB_FILE = path.join(MEMORY_DIR, "memory.db");
  const CUSTOM_TYPE = "memory";

  // Shared SQLite connection. Opened lazily by openDb() (and warmed at
  // session_start), closed at session_shutdown. Holding one connection for the
  // whole session avoids the per-call open/close overhead from the previous
  // design. node:sqlite DatabaseSync is synchronous and JS is single-threaded, so
  // concurrent tool calls serialize naturally on this one handle.
  let dbInstance: DatabaseSync | null = null;

  const DEFAULT_CONFIG: MemoryConfig = {
    enabled: true,
    extractionEnabled: true,
    useCurrentModelIfUnset: true,
    minConfidence: 0.85,
    autoInjectEnabled: true,
    autoInjectMaxItems: 4,
    autoInjectTokenBudget: 400,
    llmRerankEnabled: false,
  };

  function ensureDir(): void {
    fs.mkdirSync(MEMORY_DIR, { recursive: true });
  }

  function loadConfig(): MemoryConfig {
    ensureDir();
    if (!fs.existsSync(CONFIG_FILE)) return { ...DEFAULT_CONFIG };
    try {
      const parsed = JSON.parse(
        fs.readFileSync(CONFIG_FILE, "utf-8"),
      ) as Partial<MemoryConfig>;
      return { ...DEFAULT_CONFIG, ...parsed };
    } catch {
      return { ...DEFAULT_CONFIG };
    }
  }

  function saveConfig(config: MemoryConfig): void {
    ensureDir();
    fs.writeFileSync(
      CONFIG_FILE,
      JSON.stringify(config, null, 2) + "\n",
      "utf-8",
    );
  }

  function ensureColumn(
    db: DatabaseSync,
    table: string,
    column: string,
    definition: string,
  ): void {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
    }>;
    if (columns.some((item) => item.name === column)) return;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  function openDb(): DatabaseSync {
    if (dbInstance) return dbInstance;

    ensureDir();
    const db = new DatabaseSync(DB_FILE);
    db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      project_key TEXT,
      kind TEXT NOT NULL,
      subject TEXT NOT NULL,
      content TEXT NOT NULL,
      keywords TEXT NOT NULL DEFAULT '',
      confidence REAL NOT NULL DEFAULT 0.5,
      pinned INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      source_session TEXT,
      source_entry_ids TEXT NOT NULL DEFAULT '[]',
      evidence_source TEXT NOT NULL DEFAULT 'unknown',
      evidence TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_seen_at TEXT,
      last_injected_at TEXT,
      expires_at TEXT
    );

    CREATE TABLE IF NOT EXISTS memory_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id INTEGER,
      action TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
      subject,
      content,
      keywords,
      content='memories',
      content_rowid='id'
    );

    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memory_fts(rowid, subject, content, keywords)
      VALUES (new.id, new.subject, new.content, new.keywords);
    END;

    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memory_fts(memory_fts, rowid, subject, content, keywords)
      VALUES ('delete', old.id, old.subject, old.content, old.keywords);
    END;

    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
      INSERT INTO memory_fts(memory_fts, rowid, subject, content, keywords)
      VALUES ('delete', old.id, old.subject, old.content, old.keywords);
      INSERT INTO memory_fts(rowid, subject, content, keywords)
      VALUES (new.id, new.subject, new.content, new.keywords);
    END;
  `);
    ensureColumn(
      db,
      "memories",
      "evidence_source",
      "TEXT NOT NULL DEFAULT 'unknown'",
    );
    ensureColumn(db, "memories", "evidence", "TEXT NOT NULL DEFAULT ''");
    dbInstance = db;
    return db;
  }

  // Close the shared connection. Called from session_shutdown so /reload and
  // session replacement free the handle before the new instance opens its own.
  function closeDb(): void {
    try {
      dbInstance?.close();
    } catch {
      // Ignore double-close or already-closed errors.
    }
    dbInstance = null;
  }

  function nowIso(): string {
    return new Date(clock()).toISOString();
  }

  function toProjectKey(cwd: string): string {
    return cwd === home
      ? "~"
      : cwd.startsWith(home + path.sep)
        ? "~" + cwd.slice(home.length)
        : cwd;
  }

  function tokenize(text: string): string[] {
    return Array.from(
      new Set(
        text
          .toLowerCase()
          .replace(/[^\p{L}\p{N}_./~-]+/gu, " ")
          .split(/\s+/)
          .map((s) => s.trim())
          .filter((s) => s.length >= 2)
          .slice(0, 80),
      ),
    );
  }

  function sanitizeFtsQuery(query: string): string {
    const terms = tokenize(query)
      .filter((term) => !/[:"*]/.test(term))
      .slice(0, 12);
    return terms.length > 0
      ? terms.map((term) => `"${term}"`).join(" OR ")
      : "";
  }

  function extractTextParts(content: unknown): string[] {
    if (typeof content === "string") return [content];
    if (!Array.isArray(content)) return [];

    const parts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const typed = block as {
        type?: string;
        text?: string;
        name?: string;
        arguments?: unknown;
      };
      if (typed.type === "text" && typeof typed.text === "string") {
        parts.push(typed.text);
      } else if (typed.type === "toolCall" && typeof typed.name === "string") {
        parts.push(
          `Tool call: ${typed.name} ${JSON.stringify(typed.arguments ?? {})}`,
        );
      }
    }
    return parts;
  }

  function getLastUserText(ctx: ExtensionContext): string {
    const branch = ctx.sessionManager.getBranch() as Array<{
      type: string;
      message?: { role?: string; content?: unknown };
    }>;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type !== "message" || entry.message?.role !== "user") continue;
      return extractTextParts(entry.message.content).join("\n").trim();
    }
    return "";
  }

  // Combined text helpers used by the safety classifiers below. The two
  // variants cover (a) subject+content, used by the freshness/ephemeral/
  // rejected-topic checks, and (b) subject+content+keywords, used by the
  // evidence and classify checks.
  function memoryText(memory: { subject: string; content: string }): string {
    return `${memory.subject}\n${memory.content}`.toLowerCase();
  }

  function memoryTextWithKeywords(memory: ExtractedMemory): string {
    return `${memory.subject}\n${memory.content}\n${(memory.keywords ?? []).join(" ")}`.toLowerCase();
  }

  function containsSecretLikeText(memory: ExtractedMemory): boolean {
    const text = `${memoryTextWithKeywords(memory)}\n${memory.evidence ?? ""}`;
    const patterns = [
      /\bsk-[a-z0-9][a-z0-9_-]{6,}/i,
      /\b(api[_ -]?key|token|secret|password)\s*[:=]\s*['"]?[a-z0-9._-]{8,}/i,
      /\b(plaintext|contains|stores?|stored|saved).{0,60}\b(api[_ -]?key|token|secret|password|credential)\b/i,
      /\b(auth\.json|\.env).{0,80}\b(api[_ -]?key|token|secret|password|credential)\b/i,
      /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i,
      /\b(auth0\|[A-Za-z0-9_-]+|account[_ -]?id|workspace[_ -]?id|user[_ -]?id)\b/i,
      /\b(gpg|pgp|fingerprint|key id|cv25519).{0,40}\b([A-F0-9]{16}|[A-F0-9]{32,40})\b/i,
    ];
    return patterns.some((pattern) => pattern.test(text));
  }

  function isFreshnessSensitiveMemory(memory: ExtractedMemory): boolean {
    const text = memoryText(memory);
    const timeIndicators = [
      /\b(current|currently|latest|recent|today|yesterday|this week|this month|as of)\b/,
      /当前|最近|最新|今天|昨天|本周|本月|截至/,
    ];
    const topicIndicators = [
      /\b(pricing|price|rate card|policy|terms of use|help center|release note|release notes|docs?|documentation|article)\b/,
      /\b(context window|model limit|availability|quota|service tier|updated around)\b/,
      /价格|资费|条款|政策|帮助中心|发布说明|文档|上下文窗口|可用性/,
    ];
    const hasTime = timeIndicators.some((p) => p.test(text));
    const hasTopic = topicIndicators.some((p) => p.test(text));
    return hasTime && hasTopic;
  }

  function isEphemeralMemory(memory: ExtractedMemory): boolean {
    const text = memoryText(memory);
    const patterns = [
      /\bcurrently contains no\b/,
      /\bno stored memories\b/,
      /\bas of this session\b/,
      /\bfile count\b/,
      /\bneeds to be added\b/,
      /\btemporary\b/,
      /\bone-off\b/,
      /\b(currently|now) logged in\b/,
      /\blogged in via\b/,
      /\blogin status\b/,
      /\bsigned in\b/,
      /\bhelp article\b/,
      /\barticle exists\b/,
      /\bupdated around\b/,
      /\bupdated:?\s*\d+\s*(day|days|hour|hours)\s+ago\b/,
    ];
    return patterns.some((pattern) => pattern.test(text));
  }

  function isRejectedTopicMemory(memory: ExtractedMemory): boolean {
    const text = memoryText(memory);
    const patterns = [
      /\b(login|logged in|signed in|oauth|auth state|session state|account state)\b/,
      /\b(help article|article exists|updated around|suspicious activity alert article|account sharing policy article)\b/,
      /\b(cleanup|todo|checklist|mark as stale|manual cleanup|schema migration|audit trail after write|generic words)\b/,
      /\b(memory plugin|memory extension).{0,80}\b(lacked|missing|issue|problem|overhaul|cleanup|triggered broad|exact scope)\b/,
      /\b(not managed by chezmoi|worth managing|file count|managed files)\b/,
      /登录|已登录|登录状态|授权状态|会话状态|帮助文章|文章存在|更新于|清理|待办|检查清单|schema|迁移|文件数量/,
    ];
    return patterns.some((pattern) => pattern.test(text));
  }

  function isPiAgentMemory(text: string): boolean {
    return /pi-agent|pi agent|~\/\.pi\/agent|\.pi\/agent|memory extension|extension|skill|hook|models\.json|settings\.json|trust\.json|auth\.json/i.test(
      text,
    );
  }

  function normalizeSubject(subject: string, _content: string): string {
    return subject.trim().replace(/\s+/g, "-").toLowerCase().slice(0, 120);
  }

  function requiresExternalEvidence(memory: ExtractedMemory): boolean {
    if (memory.kind === "preference") return false;

    const text = memoryTextWithKeywords(memory);
    const codeOrEnvTarget = [
      isPiAgentMemory,
      /index\.ts|config\.json|settings\.json|models\.json|trust\.json|auth\.json|package\.json/,
      /injectcurrenttime|classifymemory|containssecretliketext|isephemeralmemory|before_agent_start/,
      /chezmoi|home-manager|\.pi\/agent|~\/\.pi\/agent|\.config|\.gnupg/,
      /\b(dependency|library|package|function|config|filesystem|installed)\b/,
    ].some((pattern) =>
      typeof pattern === "function" ? pattern(text) : pattern.test(text),
    );
    if (!codeOrEnvTarget) return false;

    const factualOrChangeClaim = [
      /\b(added|created|removed|deleted|changed|updated|simplified|renamed|moved|installed|configured|tracked|managed)\b/,
      /\b(exists|uses|sets|defines|contains|grants|auto-injects|no longer|is not tracked|is tracked)\b/,
      /新增|创建|删除|移除|修改|更新|简化|安装|配置|管理|跟踪|存在|使用|包含/,
    ].some((pattern) => pattern.test(text));
    return (
      factualOrChangeClaim ||
      memory.kind === "fact" ||
      memory.kind === "decision"
    );
  }

  function hasReliableEvidence(memory: ExtractedMemory): boolean {
    return (
      memory.evidenceSource === "user" ||
      memory.evidenceSource === "tool" ||
      memory.evidenceSource === "mixed"
    );
  }

  function normalizedTtlDays(memory: ExtractedMemory): number | null {
    const raw =
      typeof memory.ttlDays === "number" && Number.isFinite(memory.ttlDays)
        ? Math.max(1, Math.min(30, Math.round(memory.ttlDays)))
        : null;
    if (!isFreshnessSensitiveMemory(memory)) return raw;
    return raw;
  }

  function classifyMemory(
    memory: ExtractedMemory,
    cwd: string,
    preserveIdentity = false,
  ): ExtractedMemory | null {
    if (memory.kind === "todo" || memory.scope === "task") return null;
    if (containsSecretLikeText(memory)) return null;
    if (isEphemeralMemory(memory)) return null;
    if (isRejectedTopicMemory(memory)) return null;
    if (requiresExternalEvidence(memory) && !hasReliableEvidence(memory))
      return null;

    const text = memoryTextWithKeywords(memory);
    const classified: ExtractedMemory = {
      ...memory,
      ttlDays: normalizedTtlDays(memory),
    };

    if (
      isFreshnessSensitiveMemory(classified) &&
      classified.kind === "fact" &&
      classified.ttlDays === null
    )
      return null;
    if (preserveIdentity) return classified;

    const isDotfilesContext =
      /chezmoi|home-manager|\.chezmoiignore|\bdot_[a-z0-9_-]+/i.test(text);
    const isPiAgentContext = isPiAgentMemory(text);
    const isUserPreference =
      /user prefers|user preference|用户偏好|prefers|preference/.test(text);

    if (isDotfilesContext) {
      classified.scope = "project";
    } else if (isPiAgentContext) {
      classified.scope = "env";
    } else if (isUserPreference) {
      classified.scope = "user";
    } else if (classified.kind === "todo" || classified.scope === "task") {
      classified.scope = "task";
    }

    if (
      (classified.scope === "project" || classified.scope === "task") &&
      cwd === home
    ) {
      // Avoid binding broad home-directory memories to "~" unless the model was explicit.
      if (!/project|repo|repository|home-manager|chezmoi|\.config/.test(text)) {
        classified.scope = isPiAgentContext ? "env" : classified.scope;
      }
    }

    classified.subject = normalizeSubject(
      classified.subject,
      classified.content,
    );
    return classified;
  }

  function sourceSession(ctx: ExtensionContext): string | null {
    try {
      return ctx.sessionManager.getSessionFile?.() ?? null;
    } catch {
      return null;
    }
  }

  function parseMemory(params: any): ExtractedMemory {
    if (
      !["user", "project", "env", "task"].includes(params.scope) ||
      !["preference", "convention", "fact", "decision"].includes(params.kind)
    )
      throw new Error("Invalid memory scope or kind.");
    if (
      typeof params.subject !== "string" ||
      typeof params.content !== "string"
    )
      throw new Error("Subject and content must be strings.");
    if (
      params.keywords !== undefined &&
      (!Array.isArray(params.keywords) ||
        params.keywords.length > 40 ||
        params.keywords.some(
          (word: unknown) => typeof word !== "string" || word.length > 80,
        ))
    )
      throw new Error("Invalid keywords.");
    if (
      params.ttlDays != null &&
      (!Number.isFinite(params.ttlDays) ||
        params.ttlDays < 1 ||
        params.ttlDays > 30)
    )
      throw new Error("TTL must be null or 1-30 days.");
    if (
      params.evidenceSource !== undefined &&
      !["user", "tool", "mixed", "assistant", "unknown"].includes(
        params.evidenceSource,
      )
    )
      throw new Error("Invalid evidence source.");
    if (
      params.evidence !== undefined &&
      (typeof params.evidence !== "string" || params.evidence.length > 300)
    )
      throw new Error("Invalid evidence.");
    return {
      scope: params.scope,
      kind: params.kind,
      subject: params.subject.trim(),
      content: params.content.trim(),
      keywords: params.keywords ?? [],
      confidence: params.confidence ?? 0.9,
      ttlDays: params.ttlDays ?? null,
      evidenceSource: params.evidenceSource ?? "unknown",
      evidence: params.evidence ?? "",
    };
  }

  function normalizeForStorage(
    memory: ExtractedMemory,
    cwd: string,
    existing?: MemoryRecord,
  ) {
    const config = loadConfig();
    if (
      !Number.isFinite(memory.confidence) ||
      memory.confidence < config.minConfidence ||
      memory.confidence > 1
    )
      throw new Error("Memory confidence is outside the accepted range.");
    if (
      !memory.subject.trim() ||
      memory.subject.length > 120 ||
      !memory.content.trim() ||
      memory.content.length > 2000
    )
      throw new Error(
        "Memory requires a subject (1-120 characters) and content (1-2000 characters).",
      );
    const classified = classifyMemory(memory, cwd, Boolean(existing));
    if (!classified)
      throw new Error("Memory rejected by safety or evidence filters.");
    const keywords = Array.from(
      new Set([
        ...(classified.keywords ?? []),
        ...tokenize(classified.subject),
        ...tokenize(classified.content),
      ]),
    )
      .slice(0, 40)
      .join(" ");
    return {
      scope: existing?.scope ?? classified.scope,
      project_key: existing
        ? existing.project_key
        : classified.scope === "project"
          ? toProjectKey(cwd)
          : null,
      subject: existing?.subject ?? classified.subject,
      kind: classified.kind,
      content: classified.content.trim(),
      keywords,
      confidence: classified.confidence,
      expires_at: classified.ttlDays
        ? new Date(clock() + classified.ttlDays * 86400000).toISOString()
        : null,
      evidence_source: classified.evidenceSource ?? "unknown",
      evidence: (classified.evidence ?? "").slice(0, 300),
    };
  }

  function scopeAllowed(memory: MemoryRecord, cwd: string): boolean {
    if (memory.status !== "active") return false;
    if (memory.expires_at && new Date(memory.expires_at).getTime() <= clock())
      return false;
    if (memory.scope === "user" || memory.scope === "env") return true;
    return memory.project_key === toProjectKey(cwd);
  }

  function daysSince(iso: string | null): number {
    if (!iso) return 365;
    return Math.max(0, (clock() - new Date(iso).getTime()) / 86400000);
  }

  function scoreMemory(
    memory: MemoryRecord,
    queryTokens: Set<string>,
    ftsScore = 0,
  ): number {
    const haystack =
      `${memory.subject} ${memory.content} ${memory.keywords}`.toLowerCase();
    let overlap = 0;
    for (const token of queryTokens) {
      if (haystack.includes(token)) overlap += 1;
    }
    const textScore = Math.min(1, overlap / Math.max(3, queryTokens.size));
    const recency = Math.max(
      0,
      1 - daysSince(memory.last_seen_at ?? memory.updated_at) / 180,
    );
    const injectedPenalty = daysSince(memory.last_injected_at) < 0.5 ? 0.25 : 0;
    const stalePenalty = memory.status !== "active" ? 0.5 : 0;
    return (
      0.36 * textScore +
      0.2 * Math.max(0, Math.min(1, memory.confidence)) +
      0.14 * recency +
      0.12 * (memory.pinned ? 1 : 0) +
      0.1 * ftsScore +
      0.08 *
        (memory.kind === "preference" || memory.kind === "convention" ? 1 : 0) -
      injectedPenalty -
      stalePenalty
    );
  }

  function recallMemories(
    db: DatabaseSync,
    query: string,
    cwd: string,
    limit: number,
  ): Array<MemoryRecord & { score: number }> {
    const queryTokens = new Set(tokenize(`${query} ${cwd}`));
    const byId = new Map<number, MemoryRecord & { ftsScore?: number }>();
    const ftsQuery = sanitizeFtsQuery(query);

    if (ftsQuery) {
      const rows = db
        .prepare(
          `SELECT m.*, bm25(memory_fts) AS rank
       FROM memory_fts
       JOIN memories m ON m.id = memory_fts.rowid
       WHERE memory_fts MATCH ?
         AND m.status = 'active'
         AND (m.expires_at IS NULL OR m.expires_at > ?)
         AND (m.scope IN ('user','env') OR (m.scope='project' AND m.project_key=?))
       ORDER BY rank
       LIMIT 40`,
        )
        .all(ftsQuery, nowIso(), toProjectKey(cwd)) as Array<
        MemoryRecord & { rank: number }
      >;
      for (const row of rows) {
        byId.set(row.id, {
          ...row,
          ftsScore: Math.max(0, Math.min(1, 1 / (1 + Math.abs(row.rank)))),
        });
      }
    }

    const pinned = db
      .prepare(
        `SELECT * FROM memories
     WHERE status = 'active'
       AND pinned = 1
       AND (expires_at IS NULL OR expires_at > ?)
       AND (scope IN ('user', 'env') OR project_key = ?)
     ORDER BY updated_at DESC
     LIMIT 30`,
      )
      .all(nowIso(), toProjectKey(cwd)) as MemoryRecord[];
    for (const row of pinned)
      byId.set(row.id, { ...row, ftsScore: byId.get(row.id)?.ftsScore ?? 0 });

    const recentProject = db
      .prepare(
        `SELECT * FROM memories
     WHERE status = 'active'
       AND (expires_at IS NULL OR expires_at > ?)
       AND (scope IN ('user', 'env') OR project_key = ?)
     ORDER BY updated_at DESC
     LIMIT 80`,
      )
      .all(nowIso(), toProjectKey(cwd)) as MemoryRecord[];
    for (const row of recentProject)
      byId.set(row.id, { ...row, ftsScore: byId.get(row.id)?.ftsScore ?? 0 });

    const ranked = Array.from(byId.values())
      .filter((memory) => scopeAllowed(memory, cwd))
      .map((memory) => ({
        ...memory,
        score: scoreMemory(memory, queryTokens, memory.ftsScore ?? 0),
      }))
      .filter((memory) => memory.score > 0.12 || memory.pinned)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    let bytes = 0;
    return ranked.filter((memory) => {
      const size =
        Buffer.byteLength(JSON.stringify(recordView(memory))) +
        Buffer.byteLength(formatMemory(memory, true));
      if (bytes + size > 48 * 1024) return false;
      bytes += size;
      return true;
    });
  }

  function formatMemory(
    memory: MemoryRecord & { score?: number },
    includeMeta = false,
  ): string {
    const meta = includeMeta
      ? ` [${memory.id}, ${memory.scope}/${memory.kind}, project=${memory.project_key ?? "global"}, subject=${memory.subject}, version=${recordView(memory).version}, conf ${memory.confidence.toFixed(2)}${memory.pinned ? ", pinned" : ""}]`
      : "";
    return `- ${memory.content}${meta}`;
  }

  function formatSearchResults(
    memories: Array<MemoryRecord & { score?: number }>,
  ): string {
    if (memories.length === 0) return "No matching memories.";
    return memories.map((memory) => formatMemory(memory, true)).join("\n");
  }

  function clampToBudget(lines: string[], tokenBudget: number): string[] {
    const selected: string[] = [];
    let approxTokens = 0;
    for (const line of lines) {
      const lineTokens = Math.ceil(line.length / 4);
      if (approxTokens + lineTokens > tokenBudget) break;
      selected.push(line);
      approxTokens += lineTokens;
    }
    return selected;
  }

  function setMemoryStatus(id: number, status: MemoryStatus): boolean {
    maintenance.assertWritable();
    const db = openDb();
    const result = db
      .prepare("UPDATE memories SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, nowIso(), id);
    if (result.changes > 0) {
      db.prepare(
        "INSERT INTO memory_events(memory_id, action, details, created_at) VALUES (?, ?, ?, ?)",
      ).run(id, status, "{}", nowIso());
    }
    return result.changes > 0;
  }

  function setPinned(id: number, pinned: boolean): boolean {
    maintenance.assertWritable();
    const db = openDb();
    const result = db
      .prepare("UPDATE memories SET pinned = ?, updated_at = ? WHERE id = ?")
      .run(pinned ? 1 : 0, nowIso(), id);
    if (result.changes > 0) {
      db.prepare(
        "INSERT INTO memory_events(memory_id, action, details, created_at) VALUES (?, ?, ?, ?)",
      ).run(id, pinned ? "pinned" : "unpinned", "{}", nowIso());
    }
    return result.changes > 0;
  }

  function sendDisplayMessage(pi: ExtensionAPI, content: string): void {
    pi.sendMessage(
      {
        customType: CUSTOM_TYPE,
        content,
        display: true,
      },
      { triggerTurn: false },
    );
  }

  function registerCommands(pi: ExtensionAPI) {
    pi.registerCommand("memory-status", {
      description: "Show memory extension status",
      handler: async (_args, ctx) => {
        const config = loadConfig();
        const db = openDb();
        const total = db
          .prepare(
            "SELECT count(*) AS count FROM memories WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)",
          )
          .get(nowIso()) as { count: number };
        const model = config.extractorModel
          ? `${config.extractorModel.provider}/${config.extractorModel.model}`
          : config.useCurrentModelIfUnset
            ? "current conversation model"
            : "(unset)";
        sendDisplayMessage(
          pi,
          [
            "Memory status",
            "",
            `- Enabled: ${config.enabled}`,
            `- Active memories: ${total.count}`,
            `- Extractor model: ${model}`,
            `- Auto inject: ${config.autoInjectEnabled} (${config.autoInjectMaxItems} items, ~${config.autoInjectTokenBudget} tokens)`,
            `- Config: ${CONFIG_FILE}`,
            `- Database: ${DB_FILE}`,
          ].join("\n"),
        );
      },
    });

    pi.registerCommand("memory-search", {
      description: "Search long-term memories",
      handler: async (args, ctx) => {
        const query = args.trim();
        if (!query) {
          ctx.ui.notify("Usage: /memory-search <query>", "warning");
          return;
        }
        const db = openDb();
        const results = recallMemories(db, query, ctx.cwd, 12);
        sendDisplayMessage(pi, formatSearchResults(results));
      },
    });

    pi.registerCommand("memory-list", {
      description: "List recent active memories",
      handler: async (_args, ctx) => {
        const db = openDb();
        const rows = db
          .prepare(
            `SELECT * FROM memories
         WHERE status = 'active'
           AND (expires_at IS NULL OR expires_at > ?)
           AND (scope IN ('user', 'env') OR project_key = ?)
         ORDER BY pinned DESC, updated_at DESC
         LIMIT 30`,
          )
          .all(nowIso(), toProjectKey(ctx.cwd)) as MemoryRecord[];
        sendDisplayMessage(pi, formatSearchResults(rows));
      },
    });

    pi.registerCommand("memory-forget", {
      description: "Mark a memory as stale by id",
      handler: async (args, ctx) => {
        const id = Number.parseInt(args.trim(), 10);
        if (!Number.isFinite(id)) {
          ctx.ui.notify("Usage: /memory-forget <id>", "warning");
          return;
        }
        ctx.ui.notify(
          setMemoryStatus(id, "stale")
            ? `Memory ${id} marked stale`
            : `Memory ${id} not found`,
          "info",
        );
      },
    });

    pi.registerCommand("memory-pin", {
      description: "Pin or unpin a memory by id",
      handler: async (args, ctx) => {
        const [idText, valueText] = args.trim().split(/\s+/);
        const id = Number.parseInt(idText, 10);
        if (!Number.isFinite(id)) {
          ctx.ui.notify("Usage: /memory-pin <id> [on|off]", "warning");
          return;
        }
        const pinned = valueText?.toLowerCase() === "off" ? false : true;
        ctx.ui.notify(
          setPinned(id, pinned)
            ? `Memory ${id} ${pinned ? "pinned" : "unpinned"}`
            : `Memory ${id} not found`,
          "info",
        );
      },
    });

    pi.registerCommand("memory-model", {
      description: "Set the small model used for memory extraction",
      handler: async (args, ctx: ExtensionCommandContext) => {
        const config = loadConfig();
        const arg = args.trim();

        if (arg) {
          const [provider, model] = arg.split("/", 2);
          if (!provider || !model) {
            ctx.ui.notify("Usage: /memory-model <provider>/<model>", "warning");
            return;
          }
          ctx.modelRegistry.refresh();
          if (!ctx.modelRegistry.find(provider, model)) {
            ctx.ui.notify(`Model not found: ${provider}/${model}`, "warning");
            return;
          }
          saveConfig({ ...config, extractorModel: { provider, model } });
          ctx.ui.notify(
            `Memory extractor model set to ${provider}/${model}`,
            "info",
          );
          return;
        }

        if (!ctx.hasUI) {
          ctx.ui.notify("Usage: /memory-model <provider>/<model>", "warning");
          return;
        }

        ctx.modelRegistry.refresh();
        const models = ctx.modelRegistry.getAvailable().slice(0, 80);
        if (models.length === 0) {
          ctx.ui.notify("No available models found", "warning");
          return;
        }
        const labels = models.map((model) => `${model.provider}/${model.id}`);
        const choice = await ctx.ui.select("Memory extractor model", labels);
        if (!choice) return;
        const [provider, model] = choice.split("/", 2);
        saveConfig({ ...config, extractorModel: { provider, model } });
        ctx.ui.notify(`Memory extractor model set to ${choice}`, "info");
      },
    });
  }

  const maintenance = registerMaintenance(pi, {
    openDb,
    projectKey: toProjectKey,
    nowIso,
    sourceSession,
    environment,
    validateReason(reason: string) {
      if (
        typeof reason !== "string" ||
        containsSecretLikeText({
          subject: "reason",
          content: reason,
          scope: "user",
          kind: "preference",
          confidence: 1,
        })
      )
        throw new Error("Invalid or sensitive maintenance reason.");
    },
    validatePatch(row: MemoryRecord, patch: any) {
      if (
        !patch ||
        typeof patch !== "object" ||
        Object.keys(patch).some(
          (key) =>
            ![
              "content",
              "kind",
              "keywords",
              "confidence",
              "ttlDays",
              "expiry",
            ].includes(key),
        )
      )
        throw new Error("Invalid maintenance patch fields.");
      if (
        patch.expiry !== undefined &&
        !["preserve", "permanent"].includes(patch.expiry)
      )
        throw new Error("Invalid expiry policy.");
      if (patch.expiry !== undefined && "ttlDays" in patch)
        throw new Error("Use expiry or ttlDays, not both.");
      const memory = parseMemory({
        scope: row.scope,
        kind: row.kind,
        subject: "maintained-record",
        confidence: row.confidence,
        evidenceSource: row.evidence_source,
        evidence: row.evidence,
        ...patch,
      });
      if (
        !memory.content ||
        memory.content.length > 2000 ||
        !Number.isFinite(memory.confidence) ||
        memory.confidence < 0 ||
        memory.confidence > 1 ||
        containsSecretLikeText(memory) ||
        isEphemeralMemory(memory) ||
        isRejectedTopicMemory(memory)
      )
        throw new Error("Invalid or unsafe maintenance content.");
      return {
        scope: row.scope,
        project_key: row.project_key,
        subject: row.subject,
        kind: memory.kind,
        content: memory.content,
        keywords: Array.from(
          new Set([
            ...(memory.keywords ?? []),
            ...tokenize(row.subject),
            ...tokenize(memory.content),
          ]),
        )
          .slice(0, 40)
          .join(" "),
        confidence: memory.confidence,
        expires_at:
          patch.expiry === "permanent"
            ? null
            : "ttlDays" in patch
              ? memory.ttlDays
                ? new Date(clock() + memory.ttlDays * 86400000).toISOString()
                : null
              : row.expires_at,
        evidence_source: row.evidence_source,
        evidence: row.evidence,
      };
    },
  });

  // Lifecycle registrations belong to this extension instance.
  // Warm the shared connection and ensure schema at session start so any
  // init errors surface early. Tools/commands also call openDb() lazily, so
  // this is an optimization, not a requirement.
  pi.on("session_start", () => {
    openDb();
  });

  // Release the shared SQLite handle on shutdown so reload / session
  // replacement can open a fresh connection cleanly.
  pi.on("session_shutdown", () => {
    closeDb();
  });

  registerCommands(pi);

  pi.registerTool({
    name: "memory_search",
    label: "Memory Search",
    description:
      "Search durable user, project, environment, and task memories. Use when current work may depend on previous preferences, project conventions, environment facts, or ongoing task context.",
    promptSnippet:
      "Search long-term memory for relevant user preferences, project conventions, environment facts, or task context.",
    promptGuidelines: [
      "Use memory_search before assuming persistent user preferences or project conventions that may have been discussed in prior sessions.",
      "Do not treat low-confidence memories as absolute truth; verify important project or environment facts when they affect file changes or commands.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Search query for relevant memories" }),
      limit: Type.Optional(
        Type.Number({
          description:
            "Maximum number of memories to return, default 8, max 20",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const query = typeof params.query === "string" ? params.query : "";
      const limit = Math.min(
        Math.max(Number.isFinite(params.limit) ? params.limit : 8, 1),
        20,
      );
      const db = openDb();
      const results = recallMemories(db, query, ctx.cwd, limit);
      return {
        content: [{ type: "text", text: formatSearchResults(results) }],
        details: {
          query,
          results: results.map((memory) => ({
            ...recordView(memory),
            score: memory.score,
            evidenceSource: memory.evidence_source,
          })),
        },
      };
    },
  });

  pi.registerTool({
    name: "memory_save",
    label: "Memory Save",
    executionMode: "sequential",
    description:
      "Save a durable fact, preference, convention, or decision to long-term memory. Use when the user explicitly states a preference, rule, or convention that should persist across sessions, or when you discover important project/environment facts that will be useful later.",
    promptSnippet:
      "Save durable facts, preferences, conventions, or decisions to long-term memory.",
    promptGuidelines: [
      "Use memory_save to update the existing record for the same topic, retaining one current-state statement. Search first; reuse targetId and expectedVersion across renamed topics or kinds. Never add a new memory merely to negate an old one.",
      "If memory_save returns needs_resolution, inspect candidates and update a matching ID, or provide its candidateToken and a concrete distinctReason only for a genuinely different topic. needs_maintenance requires /memory-maintain, not another insertion.",
      "For memory_save factual/environment claims, provide evidenceSource and a concrete evidence reference; omitted provenance is unknown, never assumed to be the user.",
      "Use memory_save when the user explicitly states a preference, convention, rule, or decision that should carry forward to future sessions.",
      "Only save information likely to remain useful across sessions. Do not save temporary state, one-off questions, or transient facts.",
      "Verify important facts from tool output or explicit user statements before saving. Do not save your own assumptions.",
      "For scope: use 'user' for personal preferences, 'project' for project-specific conventions, 'env' for environment/setup facts, 'task' for task-specific context.",
      "For kind: use 'preference' for user likes/dislikes, 'convention' for workflow rules, 'fact' for verified facts, 'decision' for resolved choices.",
    ],
    parameters: Type.Object({
      scope: StringEnum(["user", "project", "env", "task"] as const, {
        description: "Memory scope: 'user', 'project', 'env', or 'task'",
      }),
      kind: StringEnum(
        ["preference", "convention", "fact", "decision"] as const,
        {
          description:
            "Memory kind: 'preference', 'convention', 'fact', or 'decision'",
        },
      ),
      subject: Type.String({
        description:
          "Short stable key for this memory (e.g., 'pi-agent-bash-nix-store')",
      }),
      content: Type.String({ description: "One concise memory sentence" }),
      keywords: Type.Optional(
        Type.Array(Type.String(), {
          description: "Keywords for search indexing",
        }),
      ),
      confidence: Type.Optional(
        Type.Number({ description: "Confidence 0-1, default 0.9" }),
      ),
      ttlDays: Type.Optional(
        Type.Union([Type.Null(), Type.Number({ minimum: 1, maximum: 30 })], {
          description:
            "Only explicitly temporary facts need expiry; omit/null for durable preferences and decisions.",
        }),
      ),
      targetId: Type.Optional(
        Type.Integer({
          minimum: 1,
          description:
            "Existing memory ID to update; keeps its subject and scope.",
        }),
      ),
      expectedVersion: Type.Optional(
        Type.String({
          pattern: "^[a-f0-9]{64}$",
          description: "Required with targetId; from memory_search/inventory.",
        }),
      ),
      candidateToken: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
      distinctReason: Type.Optional(
        Type.String({
          minLength: 8,
          maxLength: 600,
          description:
            "Why a candidate-related new memory is a separate topic.",
        }),
      ),
      evidenceSource: Type.Optional(
        StringEnum(["user", "tool", "mixed", "assistant", "unknown"] as const),
      ),
      evidence: Type.Optional(Type.String({ maxLength: 300 })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      maintenance.assertWritable();
      _signal?.throwIfAborted();
      const memory = parseMemory(params);
      if (
        params.targetId !== undefined &&
        (!Number.isSafeInteger(params.targetId) || params.targetId < 1)
      )
        throw new Error("Invalid memory ID.");
      if (
        params.distinctReason !== undefined &&
        (typeof params.distinctReason !== "string" ||
          params.distinctReason.length > 600 ||
          containsSecretLikeText({ ...memory, content: params.distinctReason }))
      )
        throw new Error("Invalid distinct-topic reason.");
      const db = openDb();
      let existing =
        params.targetId === undefined
          ? undefined
          : (db
              .prepare("SELECT * FROM memories WHERE id=?")
              .get(params.targetId) as MemoryRecord | undefined);
      if (
        params.targetId !== undefined &&
        (!existing ||
          existing.status !== "active" ||
          (existing.scope === "project" &&
            existing.project_key !== toProjectKey(ctx.cwd)) ||
          existing.scope !== memory.scope)
      )
        throw new Error(
          "Update target is missing or outside the requested scope.",
        );
      // Resolve identity before content-based classification can move an update.
      if (!existing) {
        existing = db
          .prepare(
            "SELECT * FROM memories WHERE status='active' AND scope=? AND IFNULL(project_key,'')=IFNULL(?,'') AND lower(subject)=? ORDER BY id LIMIT 1",
          )
          .get(
            memory.scope,
            memory.scope === "project" ? toProjectKey(ctx.cwd) : null,
            normalizeSubject(memory.subject, ""),
          ) as MemoryRecord | undefined;
      }
      const normalized = normalizeForStorage(memory, ctx.cwd, existing);
      const receipt = saveRecord(
        db,
        normalized,
        params,
        nowIso(),
        sourceSession(ctx),
      );
      return {
        content: [{ type: "text", text: JSON.stringify(receipt) }],
        details: receipt,
      };
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const config = loadConfig();
    if (!config.enabled) return undefined;

    const query = getLastUserText(ctx);

    if (!config.autoInjectEnabled || !query.trim()) {
      return undefined;
    }

    const db = openDb();
    const recalled = recallMemories(
      db,
      query,
      ctx.cwd,
      config.autoInjectMaxItems,
    );
    if (recalled.length === 0) {
      return undefined;
    }

    const lines = clampToBudget(
      recalled.map((memory) => formatMemory(memory)),
      config.autoInjectTokenBudget,
    );
    if (lines.length === 0) {
      return undefined;
    }

    const injectedAt = nowIso();
    for (const memory of recalled.slice(0, lines.length)) {
      db.prepare("UPDATE memories SET last_injected_at = ? WHERE id = ?").run(
        injectedAt,
        memory.id,
      );
    }

    const contextLines: string[] = [];
    contextLines.push("Relevant memory:");
    contextLines.push(...lines);

    return {
      message: {
        customType: CUSTOM_TYPE,
        content: contextLines.join("\n").trim(),
        display: false,
        details: {
          memoryIds: recalled.slice(0, lines.length).map((memory) => memory.id),
        },
      },
    };
  });
}

/** Register the production memory extension using the user's local store. */
export default function (pi: ExtensionAPI) {
  createMemoryExtension(pi);
}
