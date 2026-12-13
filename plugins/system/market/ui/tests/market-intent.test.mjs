import assert from "node:assert/strict";
import { test } from "node:test";
import { marketHashFocus, readMarketIntent } from "../src/market-intent.ts";
import { marketFilters, filterMarketItems, marketPin } from "../src/market-model.ts";

const pin = { id: "group-templates/solo-assistant-studio", version: "1.0.0", commit: "fd254a04ec9ed90aac806a6300038544fb2b52ed" };
const focus = { pageId: "market", tab: "market", itemId: pin.id, intentId: "first", intentVersion: pin.version, intentCommit: pin.commit };

test("cold hash and warm focus yield the same one-time key and exact package pin", () => {
  const cold = readMarketIntent(marketHashFocus("#embedded?" + new URLSearchParams(focus)));
  const warm = readMarketIntent(focus);
  assert.deepEqual(cold, { key: "first", pin });
  assert.deepEqual(cold, warm);
  assert.deepEqual(readMarketIntent({ ...focus, intentId: "second" }), { key: "second", pin });
  assert.deepEqual(readMarketIntent({ ...focus, intentId: undefined }), { key: JSON.stringify([pin.id, pin.version, pin.commit]), pin });
  assert.deepEqual(
    readMarketIntent({ ...focus, intentId: "bookmark:identity:1", returnPageId: "plugin-shiko-path-of-ai" }),
    { key: "bookmark:identity:1", pin, returnPageId: "plugin-shiko-path-of-ai" },
  );
});

test("navigation without a pin opens the market, incomplete pins identify the missing parameter", () => {
  assert.deepEqual(readMarketIntent({ tab: "market" }), { key: null });
  assert.equal(readMarketIntent({ ...focus, tab: "identities" }), null);
  assert.equal(readMarketIntent({ ...focus, pageId: "settings" }), null);
  assert.equal(readMarketIntent({ ...focus, pageId: "plugin-shiko-path-of-ai" }), null);
  assert.equal(marketHashFocus("#other?tab=market"), null);
  for (const [field, parameter] of [["itemId","id"], ["intentVersion","version"], ["intentCommit","commit"]]) {
    const intent = readMarketIntent({ ...focus, [field]: "" });
    assert.equal(intent.pin, undefined);
    assert.match(intent.error, new RegExp(parameter));
  }
  assert.match(readMarketIntent({ ...focus, intentCommit: "abcd" }).error, /commit/);
});

test("market filters use registry metadata and preserve actual commit identity", () => {
  const group = { id: pin.id, name: "一人助理工作室", type: "group_template", version: pin.version, commit_sha: pin.commit,
    market_group: "people", source: "official", owner_github: "official", summary: "", tags: ["助理"], categories: ["协作管理", "秘书"] };
  const skill = { ...group, id: "skills/notes", name: "社区笔记", type: "skill", market_group: "gear", source: "community",
    owner_github: "notes-author", categories: ["知识沉淀"], tags: [] };
  const items = [group, skill];
  const filters = marketFilters({ items, taxonomy: { officialCategories: ["秘书", "协作管理", "知识沉淀"] } });
  assert.deepEqual(filters.find(f => f.id === "category").options.map(o => o.value), ["秘书", "协作管理", "知识沉淀"]);
  assert.deepEqual(filterMarketItems(items, { query: "notes-author", values: { source: ["community"], type: ["skill"] } }), [skill]);
  assert.deepEqual(filterMarketItems(items, { query: "助理", values: { group: ["people"], category: ["秘书"] } }), [group]);
  assert.deepEqual(filterMarketItems(items, { query: "", values: { tag: ["助理"], source: ["community"] } }), []);
  assert.deepEqual(marketPin(group), pin);
});
