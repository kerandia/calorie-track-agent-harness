/**
 * Post-draft check for fact-heavy replies. Simple turns (meal logs, greetings,
 * short chat) skip this entirely. Research turns get one audit call; if the
 * draft is inconsistent or ungrounded, a few public searches and one revision
 * follow. Any failure returns the original draft.
 *
 * Verification queries go to Exa. They must stay public facts — never a name,
 * a health detail, or anything else personal.
 */

import { FALLBACK_MODEL, FALLBACK_MODEL_ID, MAIN_MODEL, MAIN_MODEL_ID } from "./models.js";
import { FRESH_MAX_AGE_HOURS, exaConfigured, readPage, webSearch } from "./exa.js";
import { recordSpend } from "./metrics.js";
import type { SearchEvidence } from "../capabilities/search.js";

export const VERIFY_MIN_REPLY_CHARS = 220;
export const VERIFY_AUDIT_TIMEOUT_MS = 20_000;
export const VERIFY_SEARCH_TIMEOUT_MS = 15_000;
export const VERIFY_REVISE_TIMEOUT_MS = 25_000;
export const VERIFY_MAX_SEARCHES = 3;
export const VERIFY_MAX_PAGE_READS = 2;

const LOCAL_TOOLS = new Set([
  "log_meal",
  "update_meal",
  "delete_meal",
  "query_meals",
  "get_daily_totals",
  "record_feedback",
  "note_assumption",
  "update_assumption_status",
  "update_profile",
  "get_profile",
  "save_note",
  "read_note",
  "list_notes",
  "forget_note",
  "schedule_message",
  "list_schedules",
  "cancel_schedule",
]);

const SEARCH_TOOLS = new Set(["web_search", "read_page"]);

export type VerifyInput = {
  userText: string;
  reply: string;
  toolsUsed: string[];
  evidence: SearchEvidence;
  dateContext: string;
  model: string;
  privateTerms?: string[];
  remainingMs?: number;
  fetchImpl?: typeof fetch;
  complete?: CompleteFn;
  search?: SearchFn;
  read?: ReadFn;
};

export type VerifyResult = {
  reply: string;
  triggered: boolean;
  issuesFound: number;
  searchesRun: number;
  revised: boolean;
  durationMs: number;
  skipped?: string;
};

export type CompleteFn = (opts: {
  system: string;
  user: string;
  maxTokens: number;
  timeoutMs: number;
  model: string;
  fetchImpl: typeof fetch;
}) => Promise<string>;

type SearchFn = typeof webSearch;
type ReadFn = typeof readPage;

const digitCount = (s: string): number => (s.match(/\d/g) ?? []).length;

const URL_RE = /https?:\/\/[^\s)>\]]+/gi;

export function extractUrls(text: string): string[] {
  return [...new Set((text.match(URL_RE) ?? []).map((u) => u.replace(/[.,;:]+$/, "")))];
}

/** Keep every URL the draft already showed the user. */
export function preserveLinks(original: string, revised: string): string {
  const missing = extractUrls(original).filter((u) => !revised.includes(u));
  if (missing.length === 0) return revised;
  return `${revised.trim()}\n${missing.join("\n")}`;
}

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE_RE = /(?:\+\d[\d\s().-]{8,}\d|\b\d{3}[\s().-]\d[\d\s().-]{6,}\d\b)/g;

/**
 * Strip personal identifiers from a verification query. Returns "" when
 * nothing public is left, so the caller can skip the search.
 */
const HEALTH_RE =
  /\b(allerg\w*|diabet\w*|kcal|calorie\w*|pregnant|medication|diagnos\w*|health|sağlık|saglik|gesundheit|allergie)\b/i;

export function sanitizeSearchQuery(query: string, privateTerms: string[] = []): string {
  for (const term of privateTerms) {
    const t = term.trim();
    if (t.length >= 2 && new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(query)) {
      return "";
    }
  }
  if (HEALTH_RE.test(query)) return "";
  let q = query.replace(EMAIL_RE, " ").replace(PHONE_RE, " ");
  q = q.replace(/\s+/g, " ").trim();
  if (q.length < 8) return "";
  return q.slice(0, 240);
}

export function shouldVerifyReply(input: {
  userText: string;
  reply: string;
  toolsUsed: string[];
}): boolean {
  if ((process.env.REPLY_VERIFY ?? "").toLowerCase() === "off") return false;
  const reply = input.reply.trim();
  if (reply.length < VERIFY_MIN_REPLY_CHARS) return false;

  const tools = input.toolsUsed;
  const usedSearch = tools.some((t) => SEARCH_TOOLS.has(t));
  const onlyLocal = tools.length > 0 && tools.every((t) => LOCAL_TOOLS.has(t));
  const digits = digitCount(reply);

  // Meal / profile / reminder confirmations stay on the fast path.
  if (onlyLocal && reply.length < 500 && digits < 8) return false;

  if (usedSearch && reply.length >= VERIFY_MIN_REPLY_CHARS) return true;
  if (reply.length >= 280 && digits >= 6) return true;
  if (input.userText.trim().length >= 60 && reply.length >= VERIFY_MIN_REPLY_CHARS && digits >= 4) return true;
  return false;
}

const evidenceBlock = (evidence: SearchEvidence): string => {
  const lines: string[] = [];
  for (const s of evidence.searches) {
    lines.push(`search: ${s.query}`);
    for (const p of s.pages.slice(0, 5)) {
      lines.push(`  - ${p.title ?? p.url}${p.published ? ` (${p.published})` : ""} ${p.url}`);
      if (p.snippet) lines.push(`    ${p.snippet}`);
    }
  }
  for (const p of evidence.pages) {
    lines.push(`page: ${p.title ?? p.url}${p.published ? ` (${p.published})` : ""} ${p.url}`);
    if (p.excerpt) lines.push(p.excerpt);
  }
  return lines.join("\n").slice(0, 12_000) || "(no search evidence this turn)";
};

const extractJson = (raw: string): Record<string, unknown> | null => {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const chatEndpoint = (model: string): { url: string; key: string; modelId: string } | null => {
  if (model === FALLBACK_MODEL || model.startsWith("openrouter/")) {
    const key = process.env.OPENROUTER_API_KEY;
    if (!key) return null;
    return { url: "https://openrouter.ai/api/v1/chat/completions", key, modelId: FALLBACK_MODEL_ID };
  }
  const key = process.env.NEBIUS_API_KEY;
  if (!key) return null;
  return {
    url: "https://api.tokenfactory.nebius.com/v1/chat/completions",
    key,
    modelId: model.startsWith("nebius/") ? model.slice("nebius/".length) : MAIN_MODEL_ID,
  };
};

export const completeChat: CompleteFn = async ({ system, user, maxTokens, timeoutMs, model, fetchImpl }) => {
  const ep = chatEndpoint(model || MAIN_MODEL);
  if (!ep) throw new Error("no chat model key");
  const res = await fetchImpl(ep.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${ep.key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: ep.modelId,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_tokens: maxTokens,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`verify model ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
  return (data.choices?.[0]?.message?.content ?? "").trim();
};

const AUDIT_SYSTEM = `You audit a chat reply before it is sent. Reply with JSON only:
{"ok":true|false,"issues":["..."],"queries":["..."]}
ok=false when the draft contradicts the user, its own numbers, or the current date, OR when it states a specific current fact (price, route, timetable, whether a service still runs, live conditions, a policy date) that this turn's evidence does not support.
queries: at most 3 public web searches that would confirm or correct those facts. Never include a person's name, health details, email, phone, or anything personal. Use the current year or season when it matters.
If the draft is fine, ok=true, issues=[], queries=[].`;

const REVISE_SYSTEM = `You rewrite a chat reply so it is factually grounded and internally consistent. Keep the same language, voice, and length. Keep every URL from the draft. Do not mention this audit. Do not invent numbers. If a fact is still unverified, hedge it or drop the specific claim. Return only the reply text.`;

async function runVerificationSearches(
  queries: string[],
  privateTerms: string[],
  fetchImpl: typeof fetch,
  search: SearchFn,
  read: ReadFn,
  timeoutMs: number,
): Promise<{ block: string; searchesRun: number }> {
  const clean = queries
    .map((q) => sanitizeSearchQuery(q, privateTerms))
    .filter(Boolean)
    .slice(0, VERIFY_MAX_SEARCHES);
  if (clean.length === 0 || !exaConfigured()) return { block: "", searchesRun: 0 };

  const started = Date.now();
  const hits = await Promise.all(
    clean.map(async (query) => {
      if (Date.now() - started > timeoutMs) return null;
      try {
        const r = await search({ query, maxAgeHours: FRESH_MAX_AGE_HOURS, numResults: 5 }, fetchImpl);
        if (r.costUsd) await recordSpend("exa", r.costUsd);
        return { query, pages: r.pages };
      } catch {
        return { query, pages: [] as { url: string; title?: string; published?: string; snippet?: string }[] };
      }
    }),
  );

  const lines: string[] = [];
  const toRead: string[] = [];
  let searchesRun = 0;
  for (const hit of hits) {
    if (!hit) continue;
    searchesRun++;
    lines.push(`search: ${hit.query}`);
    for (const p of hit.pages.slice(0, 4)) {
      lines.push(`  - ${p.title ?? p.url}${p.published ? ` (${p.published})` : ""} ${p.url}`);
      if (p.snippet) lines.push(`    ${p.snippet.slice(0, 400)}`);
      if (toRead.length < VERIFY_MAX_PAGE_READS && p.url.startsWith("http")) toRead.push(p.url);
    }
  }

  for (const url of toRead) {
    if (Date.now() - started > timeoutMs) break;
    try {
      const page = await read(url, fetchImpl, { maxAgeHours: FRESH_MAX_AGE_HOURS });
      if (page.costUsd) await recordSpend("exa", page.costUsd);
      lines.push(`page: ${page.title ?? page.url} ${page.url}`);
      if (page.text) lines.push(page.text.slice(0, 1_200));
    } catch {
      /* a failed page read must not fail the turn */
    }
  }

  return { block: lines.join("\n").slice(0, 10_000), searchesRun };
}

/**
 * Audit a draft and, when needed, revise it. Never throws: on any error the
 * original reply is returned.
 */
export async function verifyReply(input: VerifyInput): Promise<VerifyResult> {
  const started = Date.now();
  const original = input.reply;
  const done = (partial: Partial<VerifyResult> & { reply: string }): VerifyResult => ({
    triggered: false,
    issuesFound: 0,
    searchesRun: 0,
    revised: false,
    durationMs: Date.now() - started,
    ...partial,
  });

  try {
    if (!shouldVerifyReply(input)) {
      return done({ reply: original, skipped: "fast_path" });
    }
    if (input.remainingMs !== undefined && input.remainingMs < 25_000) {
      return done({ reply: original, triggered: true, skipped: "budget" });
    }

    const fetchImpl = input.fetchImpl ?? fetch;
    const complete = input.complete ?? completeChat;
    const search = input.search ?? webSearch;
    const read = input.read ?? readPage;
    const remaining = input.remainingMs ?? 60_000;
    const auditTimeout = Math.min(VERIFY_AUDIT_TIMEOUT_MS, Math.max(5_000, remaining - 5_000));

    const auditRaw = await complete({
      system: AUDIT_SYSTEM,
      user: [
        input.dateContext,
        `User message:\n${input.userText.slice(0, 4_000)}`,
        `Draft reply:\n${original.slice(0, 6_000)}`,
        `Tools used: ${input.toolsUsed.join(", ") || "(none)"}`,
        `Evidence from this turn:\n${evidenceBlock(input.evidence)}`,
      ].join("\n\n"),
      maxTokens: 800,
      timeoutMs: auditTimeout,
      model: input.model,
      fetchImpl,
    });

    const audit = extractJson(auditRaw);
    if (!audit) return done({ reply: original, triggered: true, skipped: "audit_parse" });

    const issues = Array.isArray(audit.issues) ? audit.issues.map(String).filter(Boolean) : [];
    const queries = Array.isArray(audit.queries) ? audit.queries.map(String).filter(Boolean) : [];
    const ok = audit.ok === true && issues.length === 0;
    if (ok) {
      return done({ reply: original, triggered: true, issuesFound: 0 });
    }

    const searchBudget = Math.min(
      VERIFY_SEARCH_TIMEOUT_MS,
      Math.max(3_000, remaining - (Date.now() - started) - VERIFY_REVISE_TIMEOUT_MS),
    );
    const extra = await runVerificationSearches(
      queries,
      input.privateTerms ?? [],
      fetchImpl,
      search,
      read,
      searchBudget,
    );

    const reviseTimeout = Math.min(
      VERIFY_REVISE_TIMEOUT_MS,
      Math.max(5_000, remaining - (Date.now() - started) - 1_000),
    );
    const revisedRaw = await complete({
      system: REVISE_SYSTEM,
      user: [
        input.dateContext,
        `User message:\n${input.userText.slice(0, 4_000)}`,
        `Draft reply:\n${original.slice(0, 6_000)}`,
        `Issues:\n${issues.join("\n") || "(ungrounded or inconsistent)"}`,
        `Evidence from this turn:\n${evidenceBlock(input.evidence)}`,
        extra.block ? `Fresh verification:\n${extra.block}` : "Fresh verification: (none)",
      ].join("\n\n"),
      maxTokens: 2_000,
      timeoutMs: reviseTimeout,
      model: input.model,
      fetchImpl,
    });

    const revised = preserveLinks(original, revisedRaw.trim());
    if (!revised) {
      return done({
        reply: original,
        triggered: true,
        issuesFound: issues.length || 1,
        searchesRun: extra.searchesRun,
        skipped: "empty_revision",
      });
    }
    return done({
      reply: revised,
      triggered: true,
      issuesFound: issues.length || 1,
      searchesRun: extra.searchesRun,
      revised: revised !== original,
    });
  } catch (err) {
    console.warn(
      JSON.stringify({
        evt: "reply_verify_error",
        error: String(err).slice(0, 300),
        durationMs: Date.now() - started,
      }),
    );
    return done({ reply: original, triggered: true, skipped: "error" });
  }
}
