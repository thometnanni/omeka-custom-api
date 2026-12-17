import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { items, rawItem } from "./fixture.js";

// fake Omeka: serves `omeka` sorted and paginated like the real API
let omeka = [];
let omekaMedia = [];
let requests = [];

globalThis.fetch = async (url) => {
  const { pathname, searchParams } = new URL(url);
  requests.push(pathname + "?" + searchParams);
  const perPage = +searchParams.get("per_page");
  const page = +(searchParams.get("page") ?? 1);

  let list = pathname.endsWith("/site_pages")
    ? []
    : pathname.endsWith("/media")
      ? omekaMedia.filter((m) => !searchParams.get("id") || searchParams.get("id").split(",").includes(String(m["o:id"])))
      : [...omeka];
  if (searchParams.get("sort_by") === "modified") {
    list.sort((a, b) => b["o:modified"]["@value"].localeCompare(a["o:modified"]["@value"]));
  } else {
    list.sort((a, b) => a["o:id"] - b["o:id"]);
  }

  return new Response(JSON.stringify(list.slice((page - 1) * perPage, page * perPage)), {
    headers: { "omeka-s-total-results": String(list.length) },
  });
};

let sync;
before(async () => {
  process.env.EXPORT_PATH = join(mkdtempSync(join(tmpdir(), "sync-test-")), "export.json");
  sync = await import("../store/sync.js");
});

test("full sync builds a snapshot and writes the export", async () => {
  omeka = [...items];
  await sync.fullSync();
  assert.equal(sync.getSnapshot().size, items.length);
  const exported = JSON.parse(readFileSync(process.env.EXPORT_PATH, "utf8"));
  assert.equal(exported.length, items.length);
});

test("incremental sync without changes keeps the snapshot", async () => {
  const { generation } = sync.getSnapshot();
  requests = [];
  await sync.incrementalSync();
  assert.equal(sync.getSnapshot().generation, generation);
  assert.equal(requests.filter((r) => r.startsWith("/api/items") && r.includes("sort_by=modified")).length, 1);
});

test("incremental sync picks up edits", async () => {
  omeka = omeka.map((raw) =>
    raw["o:id"] === 40 ? rawItem({ id: 40, title: "Edited", created: 40, modified: 500 }) : raw,
  );
  await sync.incrementalSync();
  assert.equal(sync.getSnapshot().records.get(40).title, "Edited");
});

test("incremental sync pages through large batches", async () => {
  const added = Array.from({ length: 120 }, (_, i) =>
    rawItem({ id: 1000 + i, title: `New ${i}`, created: 600, modified: 600 + i }),
  );
  omeka = [...omeka, ...added];
  requests = [];
  await sync.incrementalSync();

  assert.equal(sync.getSnapshot().size, items.length + 120);
  // 3 pages of modified items, no full sync
  assert.equal(requests.filter((r) => r.startsWith("/api/items") && r.includes("sort_by=modified")).length, 3);
  assert.equal(requests.filter((r) => r.includes("sort_by=id") && r.includes("/items")).length, 0);
});

test("deleted items trigger a full sync", async () => {
  omeka = omeka.filter((raw) => raw["o:id"] !== 41);
  requests = [];
  await sync.incrementalSync();

  assert.equal(sync.getSnapshot().records.has(41), false);
  assert.ok(requests.some((r) => r.includes("/items") && r.includes("sort_by=id")));
});

test("concurrent full syncs are coalesced", async () => {
  requests = [];
  await Promise.all([sync.fullSync(), sync.fullSync(), sync.fullSync()]);
  const fullFetches = requests.filter(
    (r) => r.includes("/items?") && r.includes("sort_by=id") && r.endsWith("&page=1"),
  );
  assert.equal(fullFetches.length, 1);
});

test("media edits invalidate the media cache of their item", async () => {
  const { getItemDetails } = await import("../store/media.js");
  const media = (title, minute) => ({
    "o:id": 900,
    "o:item": { "o:id": 42 },
    "o:renderer": "file",
    "o:media_type": "image/png",
    "o:source": "a.png",
    "o:modified": { "@value": `2025-01-02T00:${String(minute).padStart(2, "0")}:00+00:00` },
    "dcterms:title": [{ "@value": title }],
  });
  omekaMedia = [media("Old title", 1)];
  omeka = omeka.map((raw) => (raw["o:id"] === 42 ? rawItem({ id: 42, title: "With media", modified: 800, media: [900] }) : raw));
  await sync.incrementalSync();

  const title = async () => (await getItemDetails(sync.getSnapshot().records.get(42))).media[0].title;
  assert.equal(await title(), "Old title");
  requests = [];
  assert.equal(await title(), "Old title");
  assert.equal(requests.length, 0, "cached");

  // a sync without changes keeps the snapshot and the cache
  const { generation } = sync.getSnapshot();
  await sync.incrementalSync();
  assert.equal(sync.getSnapshot().generation, generation);

  // editing only the media doesn't touch the item's o:modified
  omekaMedia = [media("New title", 2)];
  await sync.incrementalSync();
  assert.notEqual(sync.getSnapshot().generation, generation);
  assert.equal(await title(), "New title");

  // a full sync drops all cached media
  omekaMedia = [{ ...media("Newer title", 2) }];
  await sync.fullSync();
  assert.equal(await title(), "Newer title");
});
