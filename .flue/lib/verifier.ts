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
export const VERIFY_MAX_SEARCHES = 5;
export const VERIFY_MAX_PAGE_READS = 5;
export const VERIFY_AUDIT_MAX_TOKENS = 2_500;
export const VERIFY_REVISE_MAX_TOKENS = 4_000;
export const VERIFY_EVIDENCE_CHARS = 12_000;

const OWN_DATA_TOOLS = new Set([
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
const RESEARCH_TOOLS = new Set([
  "web_search",
  "read_page",
  "place_details",
  "travel_times",
  "outdoor_conditions",
  "get_place_lists",
  "import_google_maps_list",
]);

export type ToolTrace = { name: string; result: string };

export type VerifyInput = {
  userText: string;
  reply: string;
  toolsUsed: string[];
  evidence: SearchEvidence;
  dateContext: string;
  model: string;
  turnContext?: string;
  priorTurns?: string;
  toolTrace?: ToolTrace[];
  pendingApproval?: boolean;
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

const WORD_NUM: Record<string, number> = {
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  zwei: 2,
  drei: 3,
  vier: 4,
  fünf: 5,
  funf: 5,
  iki: 2,
  üç: 3,
  uc: 3,
  dört: 4,
  dort: 4,
  beş: 5,
  bes: 5,
};

const PEOPLE = String.raw`(?:people|persons?|of you|adults|pax|kişi|kisi|personen|leute)`;

const parseCount = (raw: string): number | undefined => {
  const n = WORD_NUM[raw.toLowerCase()] ?? Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 12 ? n : undefined;
};

/** Party size implied by a user message or a draft, when it is explicit enough. */
export function inferPartySize(text: string): number | undefined {
  const t = text.toLowerCase();
  const counted = [
    ...t.matchAll(new RegExp(String.raw`\b(\d+|${Object.keys(WORD_NUM).join("|")})\s+${PEOPLE}\b`, "gi")),
    ...t.matchAll(/\bgroup of (\d+|two|three|four|five|six)\b/gi),
    ...t.matchAll(/\b(\d+|two|three|four|five|six)-person\b/gi),
  ]
    .map((m) => parseCount(m[1] ?? ""))
    .filter((n): n is number => n !== undefined);

  let base = counted[0];
  if (base === undefined) {
    const pair = t.match(new RegExp(String.raw`\b(two|2|zwei|iki)\b.{0,40}\b${PEOPLE}\b`));
    if (pair) base = 2;
  }
  if (base === undefined) return counted[0];

  const extraFriend =
    /\b(?:plus |meeting |with )?(?:a |one |1 )?(?:friend|arkadaş|arkadas|freund(?:in)?)\b/i.test(t) &&
    !counted.includes(base + 1);
  return extraFriend ? base + 1 : base;
}

export function replyPartySizes(text: string): number[] {
  const t = text.toLowerCase();
  const found = [
    ...t.matchAll(new RegExp(String.raw`\b(\d+|${Object.keys(WORD_NUM).join("|")})\s+${PEOPLE}\b`, "gi")),
    ...t.matchAll(/\bgroup of (\d+|two|three|four|five|six)\b/gi),
    ...t.matchAll(/\b(\d+|two|three|four|five|six)-person\b/gi),
  ]
    .map((m) => parseCount(m[1] ?? ""))
    .filter((n): n is number => n !== undefined);
  return [...new Set(found)];
}

type Money = { value: number; raw: string };

const parseMoney = (raw: string): number => Number(raw.replace(/[^\d.]/g, "").replace(/\.(?=.*\.)/g, ""));

export function extractMoney(text: string): Money[] {
  const out: Money[] = [];
  const re =
    /(?:€|eur|\$|£)\s*(\d{2,5}(?:[.,]\d{3})?(?:[.,]\d{1,2})?)|(\d{2,5}(?:[.,]\d{3})?)\s*(?:€|eur|euro)/gi;
  for (const m of text.matchAll(re)) {
    const raw = m[1] ?? m[2] ?? "";
    const value = parseMoney(raw.replace(",", ""));
    if (value >= 20) out.push({ value, raw: m[0] });
  }
  return out;
}

/** Stated total vs the other currency amounts in the same reply. */
export function budgetMismatch(reply: string): string | undefined {
  const amounts = extractMoney(reply);
  if (amounts.length < 3) return undefined;
  const totalHint =
    /(?:total|all-?in|insgesamt|zusammen|toplam|around|about|~)\s*(?:€|eur|\$|£)?\s*(\d{2,5})\s*(?:[-–]|to)\s*(?:€|eur|\$|£)?\s*(\d{2,5})/i.exec(
      reply,
    ) ??
    /(?:total|all-?in|insgesamt|zusammen|toplam)\s*(?:€|eur|\$|£)?\s*(\d{2,5})/i.exec(reply);
  const parts = amounts.map((a) => a.value);
  if (totalHint) {
    const lo = Number(totalHint[1]);
    const hi = Number(totalHint[2] ?? totalHint[1]);
    const lineItems = parts.filter((n) => n < lo || n > hi);
    if (lineItems.length >= 2) {
      const sum = lineItems.reduce((a, b) => a + b, 0);
      if (hi < sum * 0.85 || lo > sum * 1.2) {
        return `budget total ${lo}${hi !== lo ? `–${hi}` : ""} does not match line items summing to ${sum}`;
      }
    }
  }
  const total = Math.max(...parts);
  const rest = parts.filter((n) => n !== total);
  if (rest.length >= 2) {
    const sum = rest.reduce((a, b) => a + b, 0);
    if (total > sum * 1.15 || total < sum * 0.7) {
      return `largest amount ${total} does not match the other amounts summing to ${sum}`;
    }
  }
  return undefined;
}

export function consistencyIssues(userText: string, reply: string, extraContext = ""): string[] {
  const issues: string[] = [];
  const expected = inferPartySize(`${userText}\n${extraContext}`);
  if (expected !== undefined) {
    const stated = replyPartySizes(reply);
    const drift = stated.filter((n) => n !== expected);
    if (drift.length) issues.push(`headcount drifted: user party is ${expected}, reply says ${drift.join(", ")}`);
  }
  const budget = budgetMismatch(reply);
  if (budget) issues.push(budget);
  return issues;
}

const mealLike = (reply: string): boolean =>
  /\b(kcal|protein|macros?|öğün|ogun|kalori)\b/i.test(reply) && extractMoney(reply).length === 0;

export function shouldVerifyReply(input: {
  userText: string;
  reply: string;
  toolsUsed: string[];
  pendingApproval?: boolean;
}): boolean {
  if ((process.env.REPLY_VERIFY ?? "").toLowerCase() === "off") return false;
  if (input.pendingApproval) return false;
  const reply = input.reply.trim();
  if (reply.length < VERIFY_MIN_REPLY_CHARS) return false;

  const tools = input.toolsUsed;
  const usedSearch = tools.some((t) => SEARCH_TOOLS.has(t));
  const usedResearch = tools.some((t) => RESEARCH_TOOLS.has(t));
  const onlyOwnData = tools.length > 0 && tools.every((t) => OWN_DATA_TOOLS.has(t));
  if (onlyOwnData) return false;
  if (!usedResearch && mealLike(reply)) return false;

  const digits = digitCount(reply);
  if (usedSearch && reply.length >= VERIFY_MIN_REPLY_CHARS) return true;
  if (reply.length >= 280 && digits >= 6) return true;
  if (input.userText.trim().length >= 60 && reply.length >= VERIFY_MIN_REPLY_CHARS && digits >= 4) return true;
  return false;
}

export function relevantPassage(text: string, query: string, max = 1_200): string {
  const body = text.trim();
  if (body.length <= max) return body;
  const terms = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 3);
  let best = 0;
  let bestScore = -1;
  for (let i = 0; i < body.length; i += 240) {
    const window = body.slice(i, i + max).toLowerCase();
    const score =
      terms.reduce((s, t) => s + (window.includes(t) ? 2 : 0), 0) + ((window.match(/\d/g) ?? []).length > 4 ? 1 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  return body.slice(best, best + max);
}

export function evidenceBlock(evidence: SearchEvidence): string {
  const pageLines: string[] = [];
  for (const p of evidence.pages) {
    pageLines.push(`page: ${p.title ?? p.url}${p.published ? ` (${p.published})` : ""} ${p.url}`);
    if (p.excerpt) pageLines.push(p.excerpt);
  }
  const searchLines: string[] = [];
  for (const s of evidence.searches) {
    searchLines.push(`search: ${s.query}`);
    for (const place of s.places ?? []) searchLines.push(`  place: ${place}`);
    for (const p of s.pages.slice(0, 5)) {
      searchLines.push(`  - ${p.title ?? p.url}${p.published ? ` (${p.published})` : ""} ${p.url}`);
      if (p.snippet) searchLines.push(`    ${p.snippet}`);
    }
  }
  const pages = pageLines.join("\n");
  const searches = searchLines.join("\n");
  if (!pages && !searches) return "(no search evidence this turn)";
  if (pages.length >= VERIFY_EVIDENCE_CHARS) return pages.slice(0, VERIFY_EVIDENCE_CHARS);
  const room = VERIFY_EVIDENCE_CHARS - pages.length - (pages && searches ? 1 : 0);
  return [pages, searches.slice(0, Math.max(0, room))].filter(Boolean).join("\n");
}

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
  const data = (await res.json()) as {
    choices?: { finish_reason?: string; message?: { content?: string | null } }[];
  };
  const choice = data.choices?.[0];
  if (choice?.finish_reason === "length") throw new Error("verify model truncated (finish_reason=length)");
  return (choice?.message?.content ?? "").trim();
};

const AUDIT_SYSTEM = `You audit a chat reply before it is sent. Reply with JSON only:
{"ok":true|false,"headcount_user":number|null,"headcount_reply":number|null,"budget_ok":true|false|null,"issues":["..."],"claims":[{"fact":"...","query":"..."}]}
Compute headcount from the user message, earlier turns, and context. Compute whether listed amounts add up to any stated total. ok=false on headcount drift, arithmetic mismatch, date nonsense, or a specific current fact (price, route, timetable, whether a service still runs, live conditions, a policy date) that is not supported by this turn's evidence, other tool results, earlier turns, or the context block.
Grounded sources include: web_search/read_page, Exa places, place_details, travel_times, outdoor_conditions, place lists, meal data, run_code output, profile/notes/photo descriptions in context, and earlier turns. Do not flag those as ungrounded.
claims: one public fact per item, most consequential first (whether a service still runs, a quoted price, a route/duration, live status, a policy date). At most 5. Each query checks that one fact. Never include a person's name, health details, email, phone, or anything personal. Use the current year or season when it matters.
If the draft is fine, ok=true, issues=[], claims=[].`;

const REVISE_SYSTEM = `You rewrite a chat reply so it is factually grounded and internally consistent. Keep the same language, voice, and length. Keep every URL from the draft. Do not mention this audit. Do not invent numbers. Facts already supported by tool results, earlier turns, or the context block stay. If a current public fact is still unverified, hedge it or drop the specific claim. Return only the reply text.`;

async function withDeadline<T>(work: Promise<T>, deadline: number): Promise<T | null> {
  const left = deadline - Date.now();
  if (left <= 0) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), left);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runVerificationSearches(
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

  const deadline = Date.now() + timeoutMs;
  const hits = (
    await Promise.all(
      clean.map(async (query) => {
        const r = await withDeadline(
          search({ query, maxAgeHours: FRESH_MAX_AGE_HOURS, numResults: 5 }, fetchImpl).catch(() => null),
          deadline,
        );
        if (!r) return { query, pages: [] as { url: string; title?: string; published?: string; snippet?: string }[] };
        if (r.costUsd) await recordSpend("exa", r.costUsd);
        return { query, pages: r.pages };
      }),
    )
  ).filter(Boolean);

  const lines: string[] = [];
  const toRead: { url: string; query: string }[] = [];
  let searchesRun = 0;
  for (const hit of hits) {
    searchesRun++;
    lines.push(`search: ${hit.query}`);
    for (const p of hit.pages.slice(0, 4)) {
      lines.push(`  - ${p.title ?? p.url}${p.published ? ` (${p.published})` : ""} ${p.url}`);
      if (p.snippet) lines.push(`    ${p.snippet.slice(0, 400)}`);
    }
    const first = hit.pages.find((p) => p.url.startsWith("http"));
    if (first && toRead.length < VERIFY_MAX_PAGE_READS) toRead.push({ url: first.url, query: hit.query });
  }

  const pages = await Promise.all(
    toRead.map(async ({ url, query }) => {
      const page = await withDeadline(
        read(url, fetchImpl, { maxAgeHours: FRESH_MAX_AGE_HOURS }).catch(() => null),
        deadline,
      );
      return page ? { page, query } : null;
    }),
  );
  for (const item of pages) {
    if (!item) continue;
    if (item.page.costUsd) await recordSpend("exa", item.page.costUsd);
    lines.push(`page: ${item.page.title ?? item.page.url} ${item.page.url}`);
    if (item.page.text) lines.push(relevantPassage(item.page.text, item.query));
  }

  return { block: lines.join("\n").slice(0, 10_000), searchesRun };
}

const claimsToQueries = (audit: Record<string, unknown>): string[] => {
  const fromClaims = Array.isArray(audit.claims)
    ? audit.claims
        .map((c) => (c && typeof c === "object" ? String((c as { query?: unknown }).query ?? "") : ""))
        .filter(Boolean)
    : [];
  const fromQueries = Array.isArray(audit.queries) ? audit.queries.map(String).filter(Boolean) : [];
  return [...fromClaims, ...fromQueries];
};

const toolTraceBlock = (trace: ToolTrace[] | undefined): string => {
  if (!trace?.length) return "(no tool results this turn)";
  return trace
    .map((t) => `${t.name}: ${t.result.slice(0, 1_200)}`)
    .join("\n")
    .slice(0, 8_000);
};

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
      return done({
        reply: original,
        skipped: input.pendingApproval ? "pending_approval" : "fast_path",
      });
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
    const deterministic = consistencyIssues(input.userText, original, `${input.priorTurns ?? ""}\n${input.turnContext ?? ""}`);

    const auditRaw = await complete({
      system: AUDIT_SYSTEM,
      user: [
        input.dateContext,
        input.turnContext ? `Turn context:\n${input.turnContext.slice(0, 4_000)}` : "",
        input.priorTurns ? `Earlier turns:\n${input.priorTurns.slice(0, 3_000)}` : "",
        `User message:\n${input.userText.slice(0, 4_000)}`,
        `Draft reply:\n${original.slice(0, 6_000)}`,
        `Tools used: ${input.toolsUsed.join(", ") || "(none)"}`,
        `Tool results:\n${toolTraceBlock(input.toolTrace)}`,
        `Evidence from this turn:\n${evidenceBlock(input.evidence)}`,
        deterministic.length ? `Deterministic checks already failed:\n${deterministic.join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
      maxTokens: VERIFY_AUDIT_MAX_TOKENS,
      timeoutMs: auditTimeout,
      model: input.model,
      fetchImpl,
    });

    const audit = extractJson(auditRaw);
    if (!audit && deterministic.length === 0) {
      return done({ reply: original, triggered: true, skipped: "audit_parse" });
    }

    const modelIssues = audit && Array.isArray(audit.issues) ? audit.issues.map(String).filter(Boolean) : [];
    if (audit?.headcount_user != null && audit?.headcount_reply != null) {
      const a = Number(audit.headcount_user);
      const b = Number(audit.headcount_reply);
      if (Number.isFinite(a) && Number.isFinite(b) && a !== b) {
        modelIssues.push(`headcount drifted: user party is ${a}, reply says ${b}`);
      }
    }
    if (audit?.budget_ok === false) modelIssues.push("budget arithmetic does not add up");
    const issues = [...new Set([...deterministic, ...modelIssues])];
    const queries = audit ? claimsToQueries(audit) : [];
    const ok = issues.length === 0 && (audit?.ok === true || !audit);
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
        input.turnContext ? `Turn context:\n${input.turnContext.slice(0, 4_000)}` : "",
        input.priorTurns ? `Earlier turns:\n${input.priorTurns.slice(0, 3_000)}` : "",
        `User message:\n${input.userText.slice(0, 4_000)}`,
        `Draft reply:\n${original.slice(0, 6_000)}`,
        `Issues:\n${issues.join("\n") || "(ungrounded or inconsistent)"}`,
        `Tool results:\n${toolTraceBlock(input.toolTrace)}`,
        `Evidence from this turn:\n${evidenceBlock(input.evidence)}`,
        extra.block ? `Fresh verification:\n${extra.block}` : "Fresh verification: (none)",
      ]
        .filter(Boolean)
        .join("\n\n"),
      maxTokens: VERIFY_REVISE_MAX_TOKENS,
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
