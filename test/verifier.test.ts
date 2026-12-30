import assert from "node:assert/strict";
import test from "node:test";
import {
  completeChat,
  evidenceBlock,
  hasCurrency,
  preserveLinks,
  relevantPassage,
  runVerificationSearches,
  sanitizeSearchQuery,
  shouldVerifyReply,
  VERIFY_MIN_REMAINING_MS,
  verifyReply,
} from "../.flue/lib/verifier.js";
import { conversationExcerpt, replaceFinishReply } from "../.flue/lib/sessionStore.js";
import type { SessionData } from "@flue/runtime";

const longPlan = (extra = ""): string =>
  `saalbach works for a mixed group. ${"piste ".repeat(40)} budget €340 + €400 = €740. ${extra}`.trim();

test("shouldVerifyReply skips meal logs, greetings, and short replies", () => {
  assert.equal(
    shouldVerifyReply({ userText: "two eggs", reply: "logged. 180 kcal, you're at 620 today.", toolsUsed: ["log_meal"] }),
    false,
  );
  assert.equal(shouldVerifyReply({ userText: "hey", reply: "hey. what's up?", toolsUsed: [] }), false);
  assert.equal(
    shouldVerifyReply({
      userText: "kaydet: iki yumurta",
      reply: "kaydettim. 180 kcal, bugün 620.",
      toolsUsed: ["log_meal"],
    }),
    false,
  );
});

test("shouldVerifyReply keeps own-data summaries and pending approvals off the audit path", () => {
  const weekly =
    "this week you logged 14 meals and 11,240 kcal, average 1,605 a day. protein sat around 98g. " +
    "tuesday and friday were the heavy days at 2,100 and 1,980. weekend breakfasts were light. " +
    "you're 240 under the 1,850 target on most days. nothing here needs a web lookup. " +
    "keep the same pattern tomorrow and the weekly average should stay near target.";
  assert.ok(weekly.length >= 280);
  assert.equal(
    shouldVerifyReply({ userText: "how did this week go?", reply: weekly, toolsUsed: ["query_meals", "get_daily_totals"] }),
    false,
  );
  assert.equal(
    shouldVerifyReply({
      userText: "logged lunch and remember I live in Berlin",
      reply: weekly,
      toolsUsed: ["log_meal", "save_note"],
    }),
    false,
  );
  assert.equal(
    shouldVerifyReply({
      userText: "plan a ski trip for new year",
      reply: `${"piste ".repeat(50)} draft page ready, confirm to publish.`,
      toolsUsed: ["web_search", "publish_page"],
      pendingApproval: true,
    }),
    false,
  );
});

test("shouldVerifyReply triggers on fact-heavy replies without English keywords", () => {
  const turkish =
    "üç kişi için 6 gece. kişi başı 440 euro kart, 350 konaklama, toplam 900 euro civarı. " +
    "berlin'den aktarmalı tren, paris'ten de aktarma. yılbaşı yarın, erken rezervasyon kalmadı. " +
    "kar durumu bugün kontrol edildi, pistlerin bir kısmı açık.";
  assert.ok(turkish.length >= 220);
  assert.equal(
    shouldVerifyReply({
      userText: "Berlin ve Paris'ten yılbaşı kayak planı, 6 gece, bütçe?",
      reply: turkish,
      toolsUsed: ["web_search", "read_page"],
    }),
    true,
  );

  const german =
    "für drei personen, sechs nächte. skipass 440 euro, unterkunft 380, zusammen etwa 820. " +
    "von berlin mit umstieg, von paris ebenfalls. silvester ist übermorgen, live geöffnet sind 190 km. " +
    "die zahlen stammen von der offiziellen seite dieser saison.";
  assert.equal(
    shouldVerifyReply({
      userText: "Skiurlaub um Silvester von Berlin und Paris, grobes Budget pro Person?",
      reply: german,
      toolsUsed: [],
    }),
    true,
  );
});

test("sanitizeSearchQuery strips names, emails, and phones", () => {
  assert.equal(
    sanitizeSearchQuery("lift pass price alp@example.com +49 152 05292972 season 2026/27", []),
    "lift pass price season 2026/27",
  );
  assert.equal(sanitizeSearchQuery("Alp lift pass price 2026/27", ["Alp"]), "");
  assert.equal(sanitizeSearchQuery("health ski trip budget", []), "");
  assert.equal(sanitizeSearchQuery("hi", []), "");
});

test("preserveLinks keeps URLs the revision dropped", () => {
  const original = "plan here\nhttps://saalbach.example/prices";
  const revised = "corrected plan, 3 people, €440 pass.";
  assert.match(preserveLinks(original, revised), /https:\/\/saalbach.example\/prices/);
});

test("verifyReply revises an inconsistent draft and fails open on errors", async () => {
  process.env.EXA_API_KEY = "test-key";
  const searches: string[] = [];
  const draft = longPlan("group of four. total €900-1,200.");
  let calls = 0;
  const complete = async ({ system }: { system: string }) => {
    calls++;
    if (system.includes("You audit")) {
      return JSON.stringify({
        ok: false,
        issues: ["headcount drifted from 3 to 4", "budget total does not match the line items"],
        queries: ["official 6-day lift pass price 2026/27", "Alp health ski trip"],
      });
    }
    return "three of you. lift pass €440, apartment €400, about €840 before travel. https://example.com/pass";
  };

  const revised = await verifyReply({
    userText: "We're two people in Berlin meeting a friend from Paris for a ski trip around New Year. Budget?",
    reply: `${draft} https://example.com/pass`,
    toolsUsed: ["web_search"],
    evidence: { searches: [], pages: [] },
    dateContext: "Current date: Tue, 2026-12-29.",
    model: "nebius/deepseek-ai/DeepSeek-V4-Pro-0813",
    privateTerms: ["Alp"],
    remainingMs: 150_000,
    complete,
    search: async (opts) => {
      searches.push(opts.query);
      return { places: [], pages: [{ url: "https://example.com/pass", title: "Pass", snippet: "€440" }] };
    },
    read: async (url) => ({ url, text: "6-day adult peak €440", title: "Pass" }),
  });

  assert.equal(revised.triggered, true);
  assert.equal(revised.revised, true);
  assert.match(revised.reply, /three of you/);
  assert.match(revised.reply, /https:\/\/example.com\/pass/);
  assert.deepEqual(searches, ["official 6-day lift pass price 2026/27"]);
  assert.equal(calls, 2);

  const failed = await verifyReply({
    userText: "We're two people in Berlin meeting a friend from Paris for a ski trip around New Year. Budget?",
    reply: draft,
    toolsUsed: ["web_search"],
    evidence: { searches: [], pages: [] },
    dateContext: "Current date: Tue, 2026-12-29.",
    model: "nebius/deepseek-ai/DeepSeek-V4-Pro-0813",
    remainingMs: 150_000,
    complete: async () => {
      throw new Error("timeout");
    },
  });
  assert.equal(failed.reply, draft);
  assert.equal(failed.skipped, "error");

  const skipped = await verifyReply({
    userText: "hey",
    reply: "hey. what's up?",
    toolsUsed: [],
    evidence: { searches: [], pages: [] },
    dateContext: "Current date: Tue, 2026-12-29.",
    model: "nebius/deepseek-ai/DeepSeek-V4-Pro-0813",
    complete: async () => {
      throw new Error("should not run");
    },
  });
  assert.equal(skipped.triggered, false);
  assert.equal(skipped.skipped, "fast_path");
  delete process.env.EXA_API_KEY;
});

test("hasCurrency is only a gate helper and does not judge arithmetic", () => {
  assert.equal(hasCurrency("hotels around €120, €150 or €180"), true);
  assert.equal(hasCurrency("€1.200 for the week"), true);
  assert.equal(hasCurrency("logged. 480 kcal, you're at 1.4k today"), false);
});

test("an incidental note or assumption does not exempt a fact-heavy reply", () => {
  const reply =
    "saalbach works for three of you. lift pass €440, apartment €400, about €840 before travel. " +
    "berlin is a change in munich, paris needs a connection. new year is tomorrow so book what is left. " +
    "piste ".repeat(12);
  assert.equal(
    shouldVerifyReply({
      userText: "ski trip around new year from berlin and paris, rough budget?",
      reply,
      toolsUsed: ["save_note"],
    }),
    true,
  );
  assert.equal(
    shouldVerifyReply({
      userText: "ski trip around new year from berlin and paris, rough budget?",
      reply,
      toolsUsed: ["note_assumption"],
    }),
    true,
  );
});

test("completeChat turns DeepSeek thinking off on Nebius and leaves other models alone", async () => {
  process.env.NEBIUS_API_KEY = "test-key";
  const bodies: Record<string, unknown>[] = [];
  const fake = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] });
  }) as typeof fetch;
  const call = (model: string) =>
    completeChat({ system: "s", user: "u", maxTokens: 100, timeoutMs: 5_000, model, fetchImpl: fake });

  await call("nebius/deepseek-ai/DeepSeek-V4-Pro-0813");
  await call("nebius/zai-org/GLM-5.3-Flash");
  assert.deepEqual(bodies[0]!.chat_template_kwargs, { thinking: false });
  assert.equal("chat_template_kwargs" in bodies[1]!, false);
  delete process.env.NEBIUS_API_KEY;
});

test("completeChat treats finish_reason length as a failure", async () => {
  process.env.NEBIUS_API_KEY = "test-key";
  const fake = (async () =>
    Response.json({
      choices: [{ finish_reason: "length", message: { content: '{"ok":false' } }],
    })) as typeof fetch;
  await assert.rejects(
    () =>
      completeChat({
        system: "You audit",
        user: "draft",
        maxTokens: 800,
        timeoutMs: 5_000,
        model: "nebius/deepseek-ai/DeepSeek-V4-Pro-0813",
        fetchImpl: fake,
      }),
    /truncated/,
  );
  delete process.env.NEBIUS_API_KEY;
});

test("verifyReply trusts the model's structured headcount and budget fields", async () => {
  const draft =
    "two of you plus a paris friend. for 4 people + skis the lift pass is €340, apartment €400, transfers €80, so around €900-1,200. " +
    "piste ".repeat(20);
  let sawContext = false;
  const result = await verifyReply({
    userText: "We're two people in Berlin meeting a friend from Paris. Budget?",
    reply: draft,
    toolsUsed: ["web_search"],
    evidence: { searches: [], pages: [] },
    dateContext: "Current date: Tue, 2026-12-29.",
    turnContext: "Profile: lives in Berlin. Notes: prefers trains.",
    priorTurns: "user: we might go in january",
    toolTrace: [{ name: "travel_times", result: "Berlin to resort: 6h by train" }],
    model: "nebius/deepseek-ai/DeepSeek-V4-Pro-0813",
    remainingMs: 150_000,
    complete: async ({ system, user }) => {
      if (system.includes("You audit")) {
        sawContext = user.includes("lives in Berlin") && user.includes("travel_times") && user.includes("january");
        return JSON.stringify({
          ok: false,
          headcount_user: 3,
          headcount_reply: 4,
          budget_ok: false,
          issues: [],
          claims: [],
        });
      }
      return "three of you. lift pass €440, apartment €400, transfers €80, about €920 before food.";
    },
  });
  assert.equal(sawContext, true);
  assert.equal(result.revised, true);
  assert.match(result.reply, /three of you/);
});

test("verifyReply does not rewrite a correct reply just because several prices appear", async () => {
  const draft =
    "three hotel options near the station: €120, €150, €180 a night. me and my friend, 2 people, €300 per person for the week. " +
    "piste ".repeat(20);
  const result = await verifyReply({
    userText: "hotel ideas for me and my friend, 2 people, near the station",
    reply: draft,
    toolsUsed: ["web_search"],
    evidence: { searches: [], pages: [] },
    dateContext: "Current date: Tue, 2026-12-29.",
    model: "nebius/deepseek-ai/DeepSeek-V4-Pro-0813",
    remainingMs: 150_000,
    complete: async ({ system }) => {
      if (system.includes("You audit")) {
        return JSON.stringify({
          ok: true,
          headcount_user: 2,
          headcount_reply: 2,
          budget_ok: true,
          issues: [],
          claims: [],
        });
      }
      throw new Error("should not revise a correct draft");
    },
  });
  assert.equal(result.revised, false);
  assert.equal(result.reply, draft);
});

test("evidenceBlock keeps read pages when search snippets would overflow the cap", () => {
  const block = evidenceBlock({
    searches: [{ query: "q", pages: [{ url: "https://example.com/a", snippet: "x".repeat(20_000) }] }],
    pages: [{ url: "https://official.example/prices", excerpt: "6-day adult peak €440" }],
  });
  assert.match(block, /€440/);
  assert.ok(block.length <= 12_000);
});

test("relevantPassage prefers the window that matches the query", () => {
  const nav = "Home About Contact ".repeat(80);
  const text = `${nav} Peak season 6-day adult Ski ALPIN CARD costs 440 euro. ${"footer ".repeat(40)}`;
  assert.match(relevantPassage(text, "6-day adult lift pass price", 200), /440/);
});

test("verification reads one page per query, in parallel, and stops at the deadline", async () => {
  process.env.EXA_API_KEY = "test-key";
  const readUrls: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const started = Date.now();
  const result = await runVerificationSearches(
    ["berlin salzburg train duration 2026", "official lift pass price 2026/27"],
    [],
    fetch,
    async (opts) => ({
      places: [],
      pages: [{ url: `https://example.com/${opts.query.includes("train") ? "train" : "pass"}`, title: opts.query }],
    }),
    async (url) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      readUrls.push(url);
      await new Promise((r) => setTimeout(r, 40));
      inFlight--;
      return { url, text: `${"nav ".repeat(50)} useful 440 euro fare`, title: url };
    },
    5_000,
  );
  assert.deepEqual(readUrls.sort(), ["https://example.com/pass", "https://example.com/train"]);
  assert.ok(maxInFlight >= 2);
  assert.match(result.block, /440/);

  const slow = await runVerificationSearches(
    ["slow query about a timetable"],
    [],
    fetch,
    async () => {
      await new Promise((r) => setTimeout(r, 200));
      return { places: [], pages: [{ url: "https://example.com/slow" }] };
    },
    async (url) => ({ url, text: "late" }),
    30,
  );
  assert.ok(Date.now() - started < 2_000);
  assert.doesNotMatch(slow.block, /example.com\/slow/);
  delete process.env.EXA_API_KEY;
});

test("verifyReply skips the check when the turn has too little time left to finish it", async () => {
  const draft = longPlan("group of four. total €900-1,200.");
  const result = await verifyReply({
    userText: "We're two people in Berlin meeting a friend from Paris for a ski trip around New Year. Budget?",
    reply: draft,
    toolsUsed: ["web_search"],
    evidence: { searches: [], pages: [] },
    dateContext: "Current date: Tue, 2026-12-29.",
    model: "nebius/deepseek-ai/DeepSeek-V4-Pro-0813",
    remainingMs: VERIFY_MIN_REMAINING_MS - 1,
    complete: async () => {
      throw new Error("should not run");
    },
  });
  assert.equal(result.reply, draft);
  assert.equal(result.skipped, "budget");
});

test("conversationExcerpt keeps recent user and assistant text", () => {
  const data = {
    version: 3,
    entries: [
      { type: "message", message: { role: "user", content: [{ type: "text", text: "we are three" }] } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
    ],
    leafId: null,
    metadata: {},
    createdAt: "",
    updatedAt: "",
  } as unknown as SessionData;
  assert.match(conversationExcerpt(data), /we are three/);
});

test("conversationExcerpt keeps the user's words past the context block and Sezar's finish replies", () => {
  const context = `[context]\n${"Today: 2026-12-29. Profile and meals. ".repeat(60)}\n[/context]\n\n`;
  const user = (said: string) => ({
    type: "message",
    message: { role: "user", content: [{ type: "text", text: `${context}User says: "${said}"` }] },
  });
  const finish = (reply: string) => ({
    type: "message",
    message: { role: "assistant", content: [{ type: "toolCall", name: "finish", arguments: { reply } }] },
  });
  const data = {
    version: 3,
    entries: [
      user("we are three people, budget 900 euro"),
      finish("Three of you, 300 each works."),
      user("what about trains?"),
      finish("draft being checked"),
    ],
    leafId: null,
    metadata: {},
    createdAt: "",
    updatedAt: "",
  } as unknown as SessionData;

  const all = conversationExcerpt(data);
  assert.match(all, /we are three people, budget 900 euro/);
  assert.match(all, /assistant: Three of you, 300 each works\./);
  assert.doesNotMatch(all, /\[context\]|Profile and meals/);

  const earlier = conversationExcerpt(data, 3_000, true);
  assert.match(earlier, /we are three people/);
  assert.doesNotMatch(earlier, /what about trains|draft being checked/);
});

test("replaceFinishReply updates the last finish payload", () => {
  const data = {
    version: 3,
    entries: [
      {
        type: "message",
        id: "a",
        parentId: null,
        timestamp: "",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", name: "finish", arguments: { reply: "old draft" } }],
        },
      },
    ],
    leafId: "a",
    metadata: {},
    createdAt: "",
    updatedAt: "",
  } as unknown as SessionData;
  assert.equal(replaceFinishReply(data, "old draft", "corrected"), true);
  const entry = data.entries[0] as unknown as { message: { content: { arguments: { reply: string } }[] } };
  assert.equal(entry.message.content[0]!.arguments.reply, "corrected");
});
