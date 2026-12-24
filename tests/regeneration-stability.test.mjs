import assert from "node:assert/strict";
import test from "node:test";
import { hasSameEventContent } from "../scripts/collect.mjs";
import { enrichLearnDocuments } from "../scripts/lib/learn-mcp.mjs";

// 2026-12: 関連ドキュメントを足した PR は、2 回目の再生成でキー位置が変わり generatedAt が動くため、
// 毎回「自動修正 → 赤い失敗」になっていた。
test("a key that only moved is not a content change", () => {
  const first = [{ id: "a", url: "u", publishedAt: "p", relatedDocuments: [{ title: "t", url: "d" }] }];
  const second = [{ id: "a", url: "u", relatedDocuments: [{ url: "d", title: "t" }], publishedAt: "p", titleJa: "別訳" }];
  assert.equal(hasSameEventContent(first, second), true);
  assert.equal(hasSameEventContent(first, [{ ...second[0], relatedDocuments: [] }]), false);
});

test("repeated not-found lookups back off from 7 to 30 to 90 days", async () => {
  const event = { id: "e", title: "t", titleEn: "t", summaryEn: "s", url: "https://www.microsoft.com/microsoft-365/roadmap?id=1", publishedAt: "2026-01-01" };
  const cache = {};
  let now = "2026-01-02T00:00:00.000Z";
  const days = [];
  for (let i = 0; i < 4; i += 1) {
    await enrichLearnDocuments([event], cache, { now, findDocuments: async () => [] });
    days.push((Date.parse(cache.e.mcpRetryAfter) - Date.parse(now)) / 86_400_000);
    now = cache.e.mcpRetryAfter;
  }
  assert.deepEqual(days, [7, 30, 90, 90]);
});
