# Breaking changes: in-memory snapshot refactor

The API now answers all requests from an in-memory snapshot instead of proxying Omeka queries. Routes are unchanged. The changes below affect response contents.

**Frontend impact:** the current frontend (`china-unofficial-archive`) keeps working without changes. `Archive.svelte` already filters items by `type`, refetches when `view` changes, and loads more pages via `hasNextPage`. The items marked *(visible)* change what users see.

## `/query`

### 1. Items only contain the requested `view`

`view=object` (default) returns objects, `view=creator` returns creators. Before, creators were appended to the objects.

```
GET /query/?theme=4223&view=creator
before: { items: [...objects, ...creators] }
after:  { items: [...creators] }
```

### 2. All results are paginated *(visible)*

Filtered queries, searches and `/query/:id` pages used to return every match in one response (up to 10000). They now return `PAGE_LIMIT` (100) items per page with `hasNextPage`, like the unfiltered archive. The main creator view (`/query/?view=creator`) is paginated too.

Unfiltered pages now always contain 100 objects. Before, each page held fewer, because creators and parts were removed from a page of 100 Omeka items.

### 3. `limit` and invalid params

- `limit` is capped at `PAGE_MAX_LIMIT` (200). Larger values get a `400`.
- Malformed params get a `400`: non-integer `page`/`limit`, non-numeric filter ids, `view` other than `object`/`creator`.
- Unknown params are ignored.

**Check the production `.env`:** if it sets `PAGE_MAX_LIMIT=10000`, remove that line.

### 4. `counts` and new `total`

`counts.objects` and `counts.creators` are always the totals of the full match set. Before, they were the counts of the returned items, or the global totals whenever `hasNextPage` was true (wrong for filtered queries). `total` is new: the number of items in the requested view.

```
GET /query/?objectType=4185
after: { counts: { objects: 80, creators: 7 }, total: 80, hasNextPage: false, ... }
```

### 5. `filters` (facets) cover all matches

- Facet counts are computed over all matching objects and creators, not over the returned page.
- `filters.year` now works. It used to be `{ "undefined": n }`, so year suggestions were missing in filtered views *(visible)*.
- The empty `filters.search` key was removed.

### 6. Search ranks by relevance *(visible)*

**Matching**
- Case-, diacritic- and full-width-insensitive: `cafe` finds `Café` and `ＣＡＦＥ`.
- Script-insensitive: `頭髮` and `头发` find the same items (see 17).
- Also searches the titles of linked creators, types, themes and eras, so searching a creator's name finds their works.
- Terms are still comma-separated, ANDed, and need at least 3 characters or a Chinese character.

**Order:** by score, then newest first. Before, results were alphabetical.

| Field | Weight |
|---|---|
| title / alternative title | 5 |
| number | 4 |
| linked titles | 3 |
| description | 2 |
| other values / extracted text | 1 |

**Snippets** have the same shape (`{ term, snippet }`). `term` is the matched text as written in the original, e.g. `ＣＡＦＥ`. For `zh` / `zh-hk` requests, both may be converted to the requested script (see 17). Without `lang`, snippets from tagged descriptions are language maps.

### 7. Creators on item pages *(visible)*

Creators in a result are the creators matching the query plus the creators of matching objects. This now also applies to `/query/:id` without filters:
- On a creator's page, the creator tab lists their co-creators.
- On a theme page, it lists the creators of the theme's objects.

Before, creators were dropped on these pages, and switching to `view=creator` showed every creator of the archive.

`/query/:id` for an item without linked items still returns `{}`.

## Items

### 8. Linked properties on parts *(visible)*

`creator`, `objectType`, `theme` and `era` now resolve any linked item of the matching type. Before, a linked item was only resolved if a non-part item linked to it too. As a result, issues now carry `objectType: [{ id: 4561, title: "Issue" }]`.

### 9. No `false` placeholders

`/featured` items no longer contain `description: false`, `text: false`, `heroes: false`, `items: false`.

### 10. `/item/:id`

- `items` (ids of linking items) is sorted by id.
- Unknown ids return `404 { "error": "Not found" }`. Before, the Omeka error was forwarded.

### 11. `/item-details/:id`

- Items without media return `{ "media": null, "html": null }` instead of `[]`.
- Unknown ids return `404`.
- All media of an item are requested at once. Before, Omeka's default page size applied.

## Other routes

### 12. `/filters`

Year counts include every distinct year of an item's dates. Before, only the first date counted. This makes them consistent with the `year=` filter.

### 13. Site pages

`/page` content refreshes on full syncs (every 6 h, or immediately via `/flush`). Before, it was cached for 24 h.

### 14. `/flush`

Runs a full sync instead of wiping the cache, and responds with `{ "status": "Synced", "generation": "…" }`. It still requires the `x-flush-secret` header.

### 15. New: `/status`

Returns the snapshot generation, build time, item and page counts, the number of Omeka requests since startup, and heap usage.

### 16. HTTP caching

- Responses carry `Cache-Control: public, max-age=60, stale-while-revalidate=300`.
- Cached routes also carry an `ETag` and answer `If-None-Match` with `304`.
- Changes in Omeka appear after the next sync (≤ 60 s), plus up to 60 s of client caching.

## Chinese scripts

### 17. Missing `zh` / `zh-hk` text is converted *(visible)*

When a value exists in only one Chinese script, the other one is generated with OpenCC:
- `zh` → `zh-hk` with s2hkp (character and Hong Kong phrase conversion)
- `zh-hk` → `zh` with hk2sp

Authored values are never converted, e.g. item 5632 keeps `全球中國` for `zh-hk`.

**When text is converted**
- Item values (titles, descriptions, linked titles, facets): during sync, when the snapshot is built.
- `/item-details` html: once, when it is fetched from Omeka.
- Site pages: on full sync.
- Untagged Chinese strings and search snippets: at request time, for `zh` / `zh-hk` requests only. Extracted texts carry no language tag, so their snippets are always converted to the requested script. Snippets from tagged descriptions are only converted for the other script.

```
GET /item/5715?lang=zh-hk
before: { "title": "从“资产阶级宠物”到“境外势力”：动物保护与中国政治", ... }
after:  { "title": "從“資產階級寵物”到“境外勢力”：動物保護與中國政治", "convertedFrom": "zh", ... }
```

zh-hk title sorting (stroke order) now sorts the converted traditional titles.

### 18. New `convertedFrom`

`/item/:id`, `/item-details/:id` and generated pages carry `convertedFrom: "zh"` (or `"zh-hk"`) when text shown for the requested language was converted:
- for `/item`: the title, alternative title or description
- for `/item-details`: the html

It is absent when nothing was converted, and for `en`. To show the original, request the same route with `lang=zh-cn`, or with `lang=zh-hk` when `convertedFrom` is `"zh-hk"`.

### 19. Site pages for zh-hk

Pages that only exist as `<slug>-zh` are served for `zh-hk` as converted pages, and the reverse. Before, `/page/about?lang=zh-hk` returned 404.

### 20. Language values

Visible only without `lang`:
- A single tagged value is a language map now, e.g. `{ "zh": "…", "zh-hk": "…" }` instead of a bare string.
- Generated keys are included.

Visible in all responses:
- Several untagged values (e.g. two dates) return the first value instead of `{ "undefined": … }`.
- If only some values are tagged, an untagged value counts as `zh` when it contains Chinese characters, otherwise as `en`, unless that language is tagged already. Item 5619's English alternative title is shown for `en` again; before, the response contained `{ "zh": …, "undefined": … }`.

### Known limitation

The frontend highlights `searchTerm` inside snippets. When the query is typed in a different script than the displayed one, the highlight does not match. Highlighting `snippet.term` instead fixes this, since it is converted together with the snippet.

## Stories

### 21. New: `story` on `/item/:id`

Items edited with the Omeka Stories module carry `story: { theme, blocks: [{ type, data }] }`. Other items have `story: null`. Every block is forwarded in its original order, including empty blocks and unknown types, and fields the API doesn't know pass through unchanged.

- **`media` references** (header, media, gallery) resolve to `{ id, item, type, filename, url, thumbnail, thumbnailLarge, title, description, altText }`. Fields without a value are left out. `type` is `"image"`, `"video"`, `"pdf"` or `"other"`; image, video and pdf media can be shown from `url`. External videos (mp4) are `"video"`. YouTube and html media are `"other"`: a YouTube media's `url` is its YouTube page, and html media have no `url`. `filename` is only set for uploaded files. Html media come with their asset thumbnail but not their html, which is already in `html`.
- **`items` references** (linked_resources) resolve to the `/query` item shape plus `description`.
- **References that can't be resolved** (private, deleted or missing) stay `{ id }`.
- **The header `title`** falls back to the item title, per language.
- **Block texts are Markdown** language maps. A missing `zh`/`zh-hk` is converted and counts towards `convertedFrom`.

Referenced items are resolved from the current snapshot, so edits to them show up after the next sync. Referenced media are fetched together with the item's own media and cached until the item or one of the media changes.

### 22. Story texts are searchable

Story texts are weighted like the description and can appear as snippets. Markdown syntax is stripped from both.

### 23. Links in story text

`text` blocks with links get `data.links`, keyed by the href exactly as written in the Markdown, for previews on hover. The Markdown itself is unchanged. Links inside `^[…]` footnotes are not resolved.

- **Resource ids** (`1759`, `/1759`, `./1759`): items and media share one id space. An item becomes `{ kind: "item", … }` in the linked_resources shape. A media becomes `{ kind: "media", … }` in the story media shape, whose `item` is the id of the item it belongs to. Anything else stays `{ id }`.
- **External http(s) links** become `{ kind: "external", url, title, description, siteName, image }`, taken from the page's Open Graph, Twitter and description meta tags and `<title>`. `url` is the address after redirects. Without a preview (page unreachable, not html, no title) it's `{ kind: "external", url }`.
- **Other links** (`mailto:`, `#part`, `/s/…`) are not in `links`.
- Story media now also carry `item` in header, gallery and media blocks.

External pages are fetched on the first `/item` request and wait at most `LINK_PREVIEW_TIMEOUT` (4000 ms). They're cached per url: previews for 7 days, failures for 1 day, and timeouts or 5xx for 10 minutes, without caching the response, so a later request retries. Private and local addresses are never fetched, and every redirect is checked. `LINK_CACHE_MB` (16) bounds the cache.

## Items (continued)

### 24. Creator thumbnails on `/item/:id`

Creators on `/item/:id` carry `thumbnail` and `thumbnailLarge` (left out when the creator has none). Other linked properties, and items in `/query`, keep `{ id, title }`.

### 25. Media thumbnails on `/item/:id`

Entries of `media` on `/item/:id` carry `thumbnail` and `thumbnailLarge` (Omeka's medium and large thumbnails, left out when the media has none). The other fields are unchanged.

## Deployment

- **Redis is no longer used.** The `cua_redis` service is gone, and the next `compose down --remove-orphans` removes its container. The old `redis-data` volume can be deleted by hand. `REDIS_HOST`/`REDIS_PORT` are ignored.
- **New volume:** the snapshot is persisted to the `api-data` volume (`EXPORT_PATH=/app/data/export.json`). The first deploy runs one full sync (~25 requests to Omeka) before the API listens. Later deploys start immediately.
- **Memory:** about 190 MB heap for 2,150 items (of which ~50 MB are the OpenCC dictionaries), about 500 MB at 10k items. Cold snapshot build ~650 ms, rebuild after an edit ~30 ms.
