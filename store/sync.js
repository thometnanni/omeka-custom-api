import { existsSync } from "fs";
import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { dirname } from "path";
import { omekaGet, omekaGetAll } from "../omeka/client.js";
import { buildSnapshot } from "./snapshot.js";
import { clearMediaCache, mediaChanged } from "./media.js";
import {
  EXPORT_PATH,
  FULL_SYNC_INTERVAL,
  OMEKA_SITE,
  SYNC_INTERVAL,
} from "../env.js";

const PER_PAGE = 50;
const PAGES_PATH = EXPORT_PATH.replace(/(\.json)?$/, ".pages.json");

let snapshot = null;
let rawItems = new Map();
let rawPages = [];
const listeners = [];
// media are only fetched on demand, but their edits don't change their item's
// o:modified, so they are tracked separately: the newest o:modified seen, and
// the media at that time, so they aren't reported twice
let mediaWatermark = null;
let mediaAtWatermark = new Map();

/**
 * The current snapshot. Never mutated; replaced on every change.
 * @returns {Object|null} null until the first snapshot is built
 */
export function getSnapshot() {
  return snapshot;
}

/**
 * Register a callback that runs after every snapshot swap.
 * @param {(snapshot: Object) => void} listener
 */
export function onSwap(listener) {
  listeners.push(listener);
}

function swap() {
  const start = performance.now();
  snapshot = buildSnapshot([...rawItems.values()], rawPages);
  console.log(
    `Snapshot ${snapshot.generation}: ${snapshot.size} items, ${snapshot.pages.size} pages (${Math.round(performance.now() - start)} ms)`,
  );
  listeners.forEach((listener) => listener(snapshot));
}

// ---
// EXCLUSIVE EXECUTION
// ---

let queue = Promise.resolve();
let pendingFullSync = null;

function exclusive(task) {
  const run = queue.then(task);
  queue = run.catch((err) => console.error("Sync failed:", err));
  return run;
}

/**
 * Fetch all items and pages and replace the snapshot. Concurrent calls
 * while a full sync is waiting to run share that sync.
 * @returns {Promise<void>}
 */
export function fullSync() {
  pendingFullSync ??= exclusive(async () => {
    pendingFullSync = null;
    await runFullSync();
  });
  return pendingFullSync;
}

/**
 * Fetch items and media modified since the last sync and update the snapshot.
 * Edited media invalidate the cached media of the items that show them.
 * Falls back to a full sync when items were deleted or unpublished.
 * Site pages are only updated by full syncs.
 * @returns {Promise<void>}
 */
export function incrementalSync() {
  return exclusive(runIncrementalSync);
}

async function runFullSync() {
  await resetMedia();
  const items = await omekaGetAll("items");
  const pages = await fetchPages();

  // keep unchanged items as the same objects, so the snapshot build can reuse
  // their prepared data
  rawItems = new Map(
    items.map((item) => {
      const previous = rawItems.get(item["o:id"]);
      const unchanged =
        previous && JSON.stringify(previous) === JSON.stringify(item);
      return [item["o:id"], unchanged ? previous : item];
    }),
  );
  rawPages = pages;
  swap();
  await writeExport();
}

async function runIncrementalSync() {
  const watermark = [...rawItems.values()].reduce(
    (max, item) => (modified(item) > max ? modified(item) : max),
    "",
  );

  const changed = [];
  let total = null;

  for (let page = 1; ; page++) {
    const { data, total: pageTotal } = await omekaGet(
      `/items?sort_by=modified&sort_order=desc&per_page=${PER_PAGE}&page=${page}`,
    );
    total ??= pageTotal;

    const newer = data.filter((item) => modified(item) >= watermark);
    changed.push(
      ...newer.filter(
        (item) => modified(rawItems.get(item["o:id"])) !== modified(item),
      ),
    );
    if (newer.length < data.length || data.length < PER_PAGE) break;
  }

  if (total != null && total !== rawItems.size + newItems(changed)) {
    console.log(
      `Sync: Omeka has ${total} items, snapshot ${rawItems.size}. Running full sync`,
    );
    await runFullSync();
    return;
  }

  const changedMedia = await syncMedia();
  if (changed.length === 0 && changedMedia === 0) return;

  changed.forEach((item) => rawItems.set(item["o:id"], item));
  if (changed.length > 0) console.log(`Sync: ${changed.length} changed items`);
  if (changedMedia > 0) console.log(`Sync: ${changedMedia} changed media`);
  if (changedMedia < 0) console.log("Sync: tracking media edits");
  // a new snapshot also drops cached responses with outdated media
  swap();
  if (changed.length > 0) await writeExport();
}

/**
 * Start tracking media edits from now: remember the newest media and drop
 * everything cached before.
 */
async function resetMedia() {
  const { data } = await omekaGet(
    `/media?sort_by=modified&sort_order=desc&per_page=${PER_PAGE}&page=1`,
  );
  setMediaWatermark(data);
  clearMediaCache();
}

/**
 * Report media modified since the last sync to the media cache. The first
 * call only starts tracking.
 * @returns {Promise<number>} number of changed media; -1 when tracking
 *   started, since cached media were dropped
 */
async function syncMedia() {
  if (mediaWatermark == null) {
    await resetMedia();
    return -1;
  }

  const newer = [];
  for (let page = 1; ; page++) {
    const { data } = await omekaGet(
      `/media?sort_by=modified&sort_order=desc&per_page=${PER_PAGE}&page=${page}`,
    );
    const batch = data.filter((media) => modified(media) >= mediaWatermark);
    newer.push(...batch);
    if (batch.length < data.length || data.length < PER_PAGE) break;
  }

  const changed = newer.filter(
    (media) => mediaAtWatermark.get(media["o:id"]) !== modified(media),
  );
  if (changed.length > 0) setMediaWatermark(newer);
  mediaChanged(changed.map((media) => [media["o:id"], modified(media)]));
  return changed.length;
}

// media sorted newest first
function setMediaWatermark(media) {
  mediaWatermark = modified(media[0]);
  mediaAtWatermark = new Map(
    media
      .filter((m) => modified(m) === mediaWatermark)
      .map((m) => [m["o:id"], mediaWatermark]),
  );
}

/**
 * Site pages, reduced to what /page serves: some pages embed images as
 * base64 and weigh megabytes, so they are only fetched on full syncs.
 * @returns {Promise<Object[]>}
 */
async function fetchPages() {
  const pages = await omekaGetAll("site_pages", { site: OMEKA_SITE });
  return pages.map((page) => ({
    "o:id": page["o:id"],
    "o:slug": page["o:slug"],
    "o:title": page["o:title"],
    "o:block": (page["o:block"] ?? [])
      .filter((block) => block["o:layout"] === "html")
      .slice(0, 1),
  }));
}

function newItems(items) {
  return items.filter((item) => !rawItems.has(item["o:id"])).length;
}

function modified(item) {
  return item?.["o:modified"]?.["@value"] ?? "";
}

// ---
// EXPORT FILE
// ---

/**
 * Build the first snapshot from the export files, if there are any.
 * @returns {Promise<boolean>} whether a snapshot was loaded
 */
export async function loadExport() {
  if (!existsSync(EXPORT_PATH)) return false;
  try {
    const items = JSON.parse(await readFile(EXPORT_PATH, "utf8"));
    rawItems = new Map(items.map((item) => [item["o:id"], item]));
    if (existsSync(PAGES_PATH)) {
      rawPages = JSON.parse(await readFile(PAGES_PATH, "utf8"));
    }
    swap();
    return true;
  } catch (err) {
    console.error("Failed to load export file:", err);
    return false;
  }
}

async function writeExport() {
  try {
    await writeAtomic(EXPORT_PATH, JSON.stringify([...rawItems.values()]));
    await writeAtomic(PAGES_PATH, JSON.stringify(rawPages));
  } catch (err) {
    console.error("Failed to write export file:", err);
  }
}

// write to a temporary file first, so readers never see a partial file
async function writeAtomic(path, data) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, data);
  await rename(`${path}.tmp`, path);
}

// ---
// SCHEDULE
// ---

/**
 * Run incremental syncs every SYNC_INTERVAL and full syncs every
 * FULL_SYNC_INTERVAL seconds.
 */
export function scheduleSync() {
  const loop = (sync, seconds) => {
    setTimeout(async () => {
      await sync().catch(() => {});
      loop(sync, seconds);
    }, seconds * 1000);
  };
  loop(incrementalSync, SYNC_INTERVAL);
  loop(fullSync, FULL_SYNC_INTERVAL);
}
