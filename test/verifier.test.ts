import assert from "node:assert/strict";
import test from "node:test";
import {
  preserveLinks,
  sanitizeSearchQuery,
  shouldVerifyReply,
  verifyReply,
} from "../.flue/lib/verifier.js";
import { replaceFinishReply } from "../.flue/lib/sessionStore.js";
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
    remainingMs: 60_000,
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
    remainingMs: 60_000,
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
