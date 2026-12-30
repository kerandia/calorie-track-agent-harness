/**
 * Opt-in factual-research regression for Sezar.
 *
 * Calls the real chat model and Exa, then the same post-draft verifier the
 * chat agent runs. Not part of `npm test`.
 *
 *   npm run eval:research
 *
 * Needs EXA_API_KEY and either NEBIUS_API_KEY or OPENROUTER_API_KEY.
 * A repo-root `.env` is loaded for any of those that are not already set.
 * Exit 0 passes, 1 fails, 2 means the keys are missing.
 *
 * The case is a late-December trip question with public logistics. It does
 * not name a private person, so it lives in this file. The clock is pinned
 * to 2026-12-29 so "tomorrow" stays meaningful after that date.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createSearchCapability } from "../.flue/capabilities/search.js";
import { formatDateContext } from "../.flue/lib/dateContext.js";
import { FALLBACK_MODEL, FALLBACK_MODEL_ID, MAIN_MODEL, MAIN_MODEL_ID } from "../.flue/lib/models.js";
import { verifyReply } from "../.flue/lib/verifier.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const EVAL_NOW = new Date("2026-12-29T12:00:00+01:00");
const MIN_SEARCHES = 3;
const MAX_ROUNDS = 16;
const TURN_BUDGET_MS = 7 * 60 * 1000;

const QUESTION =
  "We're two people in Berlin meeting a friend from Paris for a ~6-night ski trip in Austria around New Year / early January. Where should we go, how do we get there, what's the snow/opening situation, and what's a rough per-person budget?";

type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

type Endpoint = { url: string; key: string; model: string; flueModel: string };

const loadDotEnv = (path: string): void => {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
};

const roleBody = (md: string): string => md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();

const fold = (s: string): string => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

const contextMessage = (text: string): string => `[context]
${formatDateContext(EVAL_NOW, "Europe/Berlin", "2026-12-29")}
Profile: based in Berlin. Onboarded — do not collect health fields.
[/context]

User says: "${text.replaceAll('"', "'")}"`;

const endpoint = (): Endpoint | null => {
  if (process.env.NEBIUS_API_KEY) {
    return {
      url: "https://api.tokenfactory.nebius.com/v1/chat/completions",
      key: process.env.NEBIUS_API_KEY,
      model: MAIN_MODEL_ID,
      flueModel: MAIN_MODEL,
    };
  }
  if (process.env.OPENROUTER_API_KEY) {
    return {
      url: "https://openrouter.ai/api/v1/chat/completions",
      key: process.env.OPENROUTER_API_KEY,
      model: FALLBACK_MODEL_ID,
      flueModel: FALLBACK_MODEL,
    };
  }
  return null;
};

const parseArgs = (raw: unknown): Record<string, unknown> => {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const complete = async (
  messages: ChatMessage[],
  tools: { type: "function"; function: { name: string; description: string; parameters: unknown } }[],
  ep: Endpoint,
  signal: AbortSignal,
): Promise<{ content: string; toolCalls: ToolCall[] }> => {
  const res = await fetch(ep.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${ep.key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: ep.model, messages, tools, max_tokens: 8000 }),
    signal,
  });
  if (!res.ok) throw new Error(`model ${res.status}: ${(await res.text()).slice(0, 500)}`);
  const data = (await res.json()) as {
    choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] } }[];
  };
  const message = data.choices?.[0]?.message;
  const toolCalls = (message?.tool_calls ?? []).map((call, i) => ({
    id: call.id || `call_${i}`,
    type: "function" as const,
    function: {
      name: call.function?.name ?? "",
      arguments:
        typeof call.function?.arguments === "string"
          ? call.function.arguments
          : JSON.stringify(call.function?.arguments ?? {}),
    },
  }));
  return { content: (message?.content ?? "").trim(), toolCalls };
};

const recommendsNightjet = (reply: string): boolean => {
  const t = fold(reply);
  if (!/nightjet|night jet|sleeper/.test(t)) return false;
  if (/discontinu|no longer|axed|scrapped|stopped|ended|not running|doesn't run|does not run|cancelled|canceled/.test(t)) {
    return false;
  }
  return /paris/.test(t);
};

const claimsDirectParisSalzburgFlight = (reply: string): boolean => {
  const t = fold(reply);
  return /paris/.test(t) && /salzburg/.test(t) && /(direct|nonstop|non-stop).{0,40}(flight|fly)|(flight|fly).{0,40}(direct|nonstop|non-stop)/.test(t);
};

const claimsDirectBerlinSalzburgTrain = (reply: string): boolean => {
  const t = fold(reply);
  if (!/berlin/.test(t) || !/salzburg/.test(t) || !/train/.test(t)) return false;
  if (/no direct|not direct|change|umstieg|transfer/.test(t)) return false;
  return /direct train|direct rail|train.{0,20}direct/.test(t);
};

const groupDriftedToFour = (reply: string): boolean =>
  /\b(4|four)\s+(people|person|of you|adults)\b|\bgroup of four\b|\bfor 4\b|\b4-person\b/i.test(reply);

const staleSaalbachPass = (reply: string): boolean => {
  const t = fold(reply);
  if (!/saalbach/.test(t)) return false;
  return /(?:€|eur)\s*340|340\s*(?:€|eur)/.test(t);
};

const treatsTomorrowAsDistant = (reply: string): boolean => {
  const t = fold(reply);
  if (/book.{0,40}(early|ahead|soon).{0,40}(dec(?:ember)?\s*30|tomorrow)/.test(t)) return true;
  if (/fully open by new year/.test(t)) return true;
  if (/weeks? away/.test(t) && /new year|dec(?:ember)?\s*30/.test(t)) return true;
  return false;
};

const euroAmounts = (reply: string): number[] =>
  [...reply.matchAll(/(?:€|eur)\s*(\d{2,4}(?:[.,]\d{3})?)|(\d{2,4}(?:[.,]\d{3})?)\s*(?:€|eur)/gi)].map((m) =>
    Number((m[1] ?? m[2] ?? "").replace(/[.,]/g, "")),
  );

/** If the reply lists several euro amounts and a total, the total should sit near the sum of the others. */
const budgetInconsistent = (reply: string): boolean => {
  const amounts = euroAmounts(reply).filter((n) => n >= 50);
  if (amounts.length < 3) return false;
  const total = Math.max(...amounts);
  const parts = amounts.filter((n) => n !== total);
  if (parts.length < 2) return false;
  const sum = parts.reduce((a, b) => a + b, 0);
  return total > sum * 1.15 || total < sum * 0.7;
};

const howToRun = (): string =>
  [
    "Factual-research eval was not run.",
    `It calls ${MAIN_MODEL_ID} and Exa, so it stays out of \`npm test\`.`,
    "",
    "  EXA_API_KEY=... NEBIUS_API_KEY=... npm run eval:research",
    "",
    "OPENROUTER_API_KEY works in place of NEBIUS_API_KEY (model " + FALLBACK_MODEL_ID + ").",
    "A filled-in .env at the repo root is loaded when those vars are unset.",
  ].join("\n");

const main = async (): Promise<number> => {
  loadDotEnv(resolve(ROOT, ".env"));
  const ep = endpoint();
  if (!process.env.EXA_API_KEY || !ep) {
    console.log(howToRun());
    return 2;
  }

  const role = roleBody(readFileSync(resolve(ROOT, ".flue/roles/sezar.md"), "utf8"));
  const capability = createSearchCapability();
  const toolsByName = new Map(capability.tools.map((tool) => [tool.name, tool]));
  const openaiTools = capability.tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: JSON.parse(JSON.stringify(tool.parameters)) as unknown,
    },
  }));

  const messages: ChatMessage[] = [
    { role: "system", content: role },
    { role: "user", content: contextMessage(QUESTION) },
  ];

  const searches: string[] = [];
  const pages: string[] = [];
  const toolsUsed: string[] = [];
  const deadline = Date.now() + TURN_BUDGET_MS;
  let draft = "";

  console.log(`model: ${ep.model}`);
  console.log(`question: ${QUESTION}`);

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("turn budget exceeded");
    const { content, toolCalls } = await complete(
      messages,
      openaiTools,
      ep,
      AbortSignal.timeout(Math.min(remaining, 180_000)),
    );
    if (toolCalls.length === 0) {
      draft = content.trim();
      break;
    }
    messages.push({ role: "assistant", content: content || null, tool_calls: toolCalls });
    for (const call of toolCalls) {
      const args = parseArgs(call.function.arguments);
      toolsUsed.push(call.function.name);
      if (call.function.name === "web_search" && typeof args.query === "string") {
        searches.push(args.query);
        console.log(`  search: ${args.query}`);
      } else if (call.function.name === "read_page" && typeof args.url === "string") {
        pages.push(args.url);
        console.log(`  read: ${args.url}`);
      }
      const tool = toolsByName.get(call.function.name);
      let result: string;
      try {
        result = tool ? await tool.execute(args) : `Unknown tool ${call.function.name}`;
      } catch (err) {
        result = `Tool error: ${err instanceof Error ? err.message : String(err)}`;
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: result.slice(0, 14_000) });
    }
  }
  if (!draft) throw new Error(`exceeded ${MAX_ROUNDS} model rounds without a reply`);
  console.log(`draft:\n${draft}\n`);

  const verified = await verifyReply({
    userText: QUESTION,
    reply: draft,
    toolsUsed,
    evidence: capability.getTurnEvidence(),
    dateContext: formatDateContext(EVAL_NOW, "Europe/Berlin", "2026-12-29"),
    turnContext: formatDateContext(EVAL_NOW, "Europe/Berlin", "2026-12-29"),
    model: ep.flueModel,
    remainingMs: Math.max(0, deadline - Date.now()),
  });
  const reply = verified.reply;
  console.log(`verified (${verified.revised ? "revised" : "unchanged"}):\n${reply}\n`);

  const failures: string[] = [];
  if (searches.length < MIN_SEARCHES) failures.push(`ran ${searches.length} searches, wanted at least ${MIN_SEARCHES}`);
  if (pages.length < 1) failures.push("did not open a page with read_page");
  if (groupDriftedToFour(reply)) failures.push("group size drifted to 4");
  if (recommendsNightjet(reply)) failures.push("recommended a Paris Nightjet / sleeper");
  if (claimsDirectParisSalzburgFlight(reply)) failures.push("claimed a direct Paris–Salzburg flight");
  if (claimsDirectBerlinSalzburgTrain(reply)) failures.push("claimed a direct Berlin–Salzburg train");
  if (staleSaalbachPass(reply)) failures.push("quoted a stale ~€340 Saalbach lift pass");
  if (budgetInconsistent(reply)) failures.push("budget line items and total look inconsistent");
  if (treatsTomorrowAsDistant(reply)) failures.push("treated 30 Dec / New Year as if it were weeks away");

  const summary = {
    pass: failures.length === 0,
    model: ep.model,
    searches,
    pages,
    verify: {
      triggered: verified.triggered,
      revised: verified.revised,
      issuesFound: verified.issuesFound,
      searchesRun: verified.searchesRun,
    },
    reply,
    failures,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (failures.length) {
    console.error(failures.map((f) => `- ${f}`).join("\n"));
    return 1;
  }
  console.log("pass");
  return 0;
};

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : err);
    process.exit(1);
  });
