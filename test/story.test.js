import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSnapshot } from "../store/snapshot.js";
import { itemDetails } from "../store/media.js";
import { queryItems } from "../query/items.js";
import { localizeObject } from "../utils/helper.js";
import { normalizeStoryMedia, resolveStory, stripMarkdown } from "../utils/story.js";
import { rawItem } from "./fixture.js";

const STORY_ITEM = 1;
const LINKED = 2;
const MISSING_ITEM = 999;
const OWN_FILE = 10;
const OWN_HTML = 11;
const OTHER_FILE = 12;
const MISSING_MEDIA = 998;
const LINKED_FILE = 13;

const story = {
  theme: "light",
  blocks: [
    { type: "header", data: { layout: "compact", subtitle: { en: "A subtitle" }, media: { "o:id": OWN_FILE } } },
    {
      type: "gallery",
      data: {
        layout: "justified",
        media: [{ "o:id": OWN_HTML }, { "o:id": OTHER_FILE }, { "o:id": MISSING_MEDIA }],
      },
    },
    {
      type: "text",
      data: {
        text: {
          zh: "关于头发的故事",
          en:
            "A *story* about [hair](https://example.org)^[a footnote with [a link](99)]. " +
            "See [the linked item](2), [a photo](./13), [gone](999) and [a part](#part).",
        },
      },
    },
    { type: "linked_resources", data: { layout: "list", items: [{ "o:id": LINKED }, { "o:id": MISSING_ITEM }] } },
    { type: "media", data: { layout: "default", show_title: true } },
    { type: "future_block", data: { anything: [1, 2] } },
  ],
};

const items = [
  rawItem({
    id: STORY_ITEM,
    title: { en: "Story item", zh: "故事" },
    media: [OWN_FILE, OWN_HTML],
    story,
  }),
  rawItem({ id: LINKED, title: "Linked item", description: { en: "Linked description" } }),
];
const snapshot = buildSnapshot(items);
const record = snapshot.records.get(STORY_ITEM);

const rawMedia = [
  {
    "o:id": OWN_FILE,
    "o:renderer": "file",
    "o:media_type": "image/webp",
    "o:source": "photo.webp",
    "o:original_url": "https://files/original/photo.webp",
    "o:alt_text": "",
    thumbnail_display_urls: { medium: "https://files/medium/photo.jpg", large: "https://files/large/photo.jpg" },
    "dcterms:title": [{ "@value": "A photo", "@language": "en" }],
    "dcterms:description": [{ "@value": "Hello", "@language": "en" }],
  },
  {
    "o:id": OWN_HTML,
    "o:renderer": "html",
    "o:media_type": null,
    "o:source": null,
    "o:original_url": null,
    "o:lang": "zh",
    thumbnail_display_urls: { medium: "https://files/asset/a.png", large: "https://files/asset/a.png" },
    data: { html: "&lt;p&gt;头发&lt;/p&gt;" },
    "dcterms:title": [{ "@value": "展览", "@language": "zh" }],
  },
  {
    "o:id": OTHER_FILE,
    "o:renderer": "file",
    "o:media_type": "image/png",
    "o:source": "other.png",
    "o:original_url": "https://files/original/other.png",
    thumbnail_display_urls: { medium: "https://files/medium/other.jpg", large: "https://files/large/other.jpg" },
  },
  {
    "o:id": LINKED_FILE,
    "o:item": { "o:id": 77 },
    "o:renderer": "file",
    "o:media_type": "image/jpeg",
    "o:source": "linked.jpg",
    thumbnail_display_urls: { medium: "https://files/medium/linked.jpg" },
  },
];

// as in the route: linked ids that aren't items may be media
const linkIds = record.storyLinkIds.filter((id) => !snapshot.records.has(id));
const details = itemDetails(rawMedia, record.item.media, [...record.storyMedia, ...linkIds]);
const page = { kind: "external", url: "https://example.org/", title: "Example" };
const resolved = resolveStory(record.story, {
  item: (id) => snapshot.storyItem(id),
  media: (id) => details.storyMedia[id],
  page: (url) => (url === "https://example.org" ? page : null),
  title: record.title,
});
const block = (type) => resolved.blocks.find((b) => b.type === type);

test("items without a story have none", () => {
  assert.equal(snapshot.records.get(LINKED).story, null);
  assert.deepEqual(snapshot.records.get(LINKED).storyMedia, []);
});

test("all blocks are kept in order, including empty and unknown ones", () => {
  assert.equal(resolved.theme, "light");
  assert.deepEqual(
    resolved.blocks.map(({ type }) => type),
    ["header", "gallery", "text", "linked_resources", "media", "future_block"],
  );
  assert.deepEqual(block("media").data, { layout: "default", show_title: true });
  assert.deepEqual(block("future_block").data, { anything: [1, 2] });
});

test("story media ids are collected and fetched with the item's own media", () => {
  assert.deepEqual(record.storyMedia, [OWN_FILE, OWN_HTML, OTHER_FILE, MISSING_MEDIA]);
  // media of other items don't leak into the item's own media or html
  assert.deepEqual(details.media, [
    {
      filename: "photo.webp",
      url: "https://files/original/photo.webp",
      type: "image/webp",
      title: { en: "A photo" },
      thumbnail: "https://files/medium/photo.jpg",
      thumbnailLarge: "https://files/large/photo.jpg",
    },
  ]);
  assert.deepEqual(details.html, { zh: "<p>头发</p>", "zh-hk": "<p>頭髮</p>" });
  assert.deepEqual(Object.keys(details.storyMedia).map(Number), [OWN_FILE, OWN_HTML, OTHER_FILE, LINKED_FILE]);
});

test("media references are resolved, unresolved ones stay { id }", () => {
  assert.deepEqual(block("header").data.media, {
    id: OWN_FILE,
    type: "image",
    filename: "photo.webp",
    url: "https://files/original/photo.webp",
    thumbnail: "https://files/medium/photo.jpg",
    thumbnailLarge: "https://files/large/photo.jpg",
    title: { en: "A photo" },
    description: { en: "Hello" },
  });
  const [html, other, missing] = block("gallery").data.media;
  assert.deepEqual(html, {
    id: OWN_HTML,
    type: "other",
    thumbnail: "https://files/asset/a.png",
    thumbnailLarge: "https://files/asset/a.png",
    title: { zh: "展览", "zh-hk": "展覽" },
  });
  assert.equal(other.filename, "other.png");
  assert.deepEqual(missing, { id: MISSING_MEDIA });
});

test("linked items are cards with descriptions, unresolved ones stay { id }", () => {
  const [linked, missing] = block("linked_resources").data.items;
  assert.equal(linked.id, LINKED);
  assert.equal(linked.title, "Linked item");
  assert.equal(linked.thumbnail, `https://files/${LINKED}.jpg`);
  assert.deepEqual(linked.description, { en: "Linked description" });
  assert.deepEqual(missing, { id: MISSING_ITEM });
});

test("header title falls back to the item title per language", () => {
  assert.deepEqual(block("header").data.title, { en: "Story item", zh: "故事", "zh-hk": "故事" });

  const partial = resolveStory(
    { blocks: [{ type: "header", data: { title: { en: "Own title" } } }] },
    { item: () => undefined, media: () => undefined, title: { en: "Item", zh: "条目" } },
  );
  assert.deepEqual(partial.blocks[0].data.title, { en: "Own title", zh: "条目" });

  // headers without settings have no data, or an empty PHP array
  for (const header of [{ type: "header" }, { type: "header", data: [] }]) {
    const bare = resolveStory(
      { blocks: [header] },
      { item: () => undefined, media: () => undefined, title: { en: "Item" } },
    );
    assert.deepEqual(bare.blocks[0], { type: "header", data: { title: { en: "Item" } } });
  }

  const empty = resolveStory(
    { blocks: [{ type: "header", data: { title: {} } }] },
    { item: () => undefined, media: () => undefined, title: "Item" },
  );
  assert.equal(empty.blocks[0].data.title, "Item");
});

test("story texts get the missing Chinese script and mark convertedFrom", () => {
  assert.equal(block("text").data.text["zh-hk"], "關於頭髮的故事");
  assert.equal(record.convertedFrom["zh-hk"], "zh");
  assert.equal(localizeObject(block("text"), "zh-hk").data.text, "關於頭髮的故事");
});

test("the stored story is not mutated by resolving", () => {
  assert.deepEqual(record.story.blocks[0].data.media, { id: OWN_FILE });
  assert.equal(record.story.blocks[0].data.title, undefined);
});

test("story texts are searchable, snippets have no Markdown", () => {
  const result = queryItems(snapshot, { search: "footnote", lang: "en" });
  assert.deepEqual(result.items.map(({ id }) => id), [STORY_ITEM]);
  // snippets of tagged texts are language maps
  const [{ snippet }] = result.items[0].snippets;
  assert.match(snippet.en, /about hair\s+a footnote/);
  assert.doesNotMatch(snippet.en, /[*[\]^]|https:/);

  assert.deepEqual(
    queryItems(snapshot, { search: "头发" }).items.map(({ id }) => id),
    [STORY_ITEM],
  );
});

test("Markdown links are collected, without footnotes", () => {
  assert.deepEqual(record.storyLinkIds, [LINKED, LINKED_FILE, MISSING_ITEM]);
  assert.deepEqual(record.storyLinkUrls, ["https://example.org"]);
});

test("text blocks get their links resolved by href", () => {
  const { links } = block("text").data;
  // integer-like keys come first in JS objects, so order isn't meaningful
  assert.deepEqual(Object.keys(links).sort(), ["./13", "2", "999", "https://example.org"]);
  assert.deepEqual(links["https://example.org"], page);
  assert.equal(links["2"].kind, "item");
  assert.equal(links["2"].title, "Linked item");
  assert.deepEqual(links["2"].description, { en: "Linked description" });
  assert.deepEqual(links["./13"], {
    kind: "media",
    id: LINKED_FILE,
    item: 77,
    type: "image",
    filename: "linked.jpg",
    thumbnail: "https://files/medium/linked.jpg",
  });
  assert.deepEqual(links["999"], { id: MISSING_ITEM });
  // other blocks get no links
  assert.equal(block("header").data.links, undefined);

  // a failed preview keeps the url
  const failed = resolveStory(record.story, { item: () => undefined, media: () => undefined, page: () => null });
  assert.deepEqual(failed.blocks[2].data.links["https://example.org"], { kind: "external", url: "https://example.org" });
});

test("Markdown is stripped for search", () => {
  assert.equal(
    stripMarkdown("A **bold** [link](https://x.org) and ![img](a.png)^[note] > quote"),
    "A bold link and img note  quote",
  );
  assert.equal(stripMarkdown("a^[note with [link](1)] and \\[kept\\] 5\\*3"), "a note with link and [kept] 5*3");
});

test("story media without a title or thumbnail omit those fields", () => {
  assert.deepEqual(normalizeStoryMedia({ "o:id": 5, "o:renderer": "file", "o:alt_text": "" }), {
    id: 5,
    type: "other",
  });
});

test("story media get a simple type", () => {
  const media = (raw) => normalizeStoryMedia({ "o:id": 1, ...raw });
  assert.equal(media({ "o:renderer": "file", "o:media_type": "image/png" }).type, "image");
  assert.equal(media({ "o:renderer": "file", "o:media_type": "video/mp4" }).type, "video");
  assert.equal(media({ "o:renderer": "file", "o:media_type": "application/pdf" }).type, "pdf");
  assert.equal(media({ "o:renderer": "file", "o:media_type": "audio/mpeg" }).type, "other");
  assert.equal(media({ "o:renderer": "html", "o:media_type": null }).type, "other");

  const video = media({ "o:renderer": "external_video", "o:media_type": "video/mp4", "o:source": "https://x.org/a.mp4" });
  assert.deepEqual(video, { id: 1, type: "video", url: "https://x.org/a.mp4" });
  const youtube = media({ "o:renderer": "youtube", "o:media_type": null, "o:source": "https://www.youtube.com/watch?v=x" });
  assert.deepEqual(youtube, { id: 1, type: "other", url: "https://www.youtube.com/watch?v=x" });
});
