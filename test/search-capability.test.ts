import assert from "node:assert/strict";
import test from "node:test";
import { createSearchCapability } from "../.flue/capabilities/search.js";

test("web_search marks stale dates, records evidence, and passes fresh/since", async () => {
  process.env.EXA_API_KEY = "test-key";
  const calls: Record<string, unknown>[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({
      results: [
        {
          url: "https://example.com/old-prices",
          title: "Old prices",
          publishedDate: "2023-01-15T00:00:00Z",
          highlights: ["6-day pass €340"],
        },
      ],
    });
  }) as typeof fetch;

  try {
    const cap = createSearchCapability();
    const search = cap.tools.find((t) => t.name === "web_search")!;
    const out = await search.execute({ query: "lift pass", fresh: true, since: "2026-01-01" });
    assert.match(out, />1y old/);
    assert.equal(calls[0]!.startPublishedDate, "2026-01-01");
    assert.equal((calls[0]!.contents as { maxAgeHours?: number }).maxAgeHours, 24);
    const evidence = cap.getTurnEvidence();
    assert.equal(evidence.searches.length, 1);
    assert.equal(evidence.searches[0]!.query, "lift pass");
    assert.equal(evidence.searches[0]!.pages[0]!.url, "https://example.com/old-prices");
  } finally {
    globalThis.fetch = original;
    delete process.env.EXA_API_KEY;
  }
});
