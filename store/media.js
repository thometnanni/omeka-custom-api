import { omekaGet } from "../omeka/client.js";
import { normalizeHtml, normalizeMedia } from "../utils/normalize.js";
import { normalizeStoryMedia } from "../utils/story.js";
import { LRU } from "../utils/lru.js";
import { MEDIA_CACHE_MB } from "../env.js";

// media are not part of the item payload and are fetched on demand
const cache = new LRU(
  MEDIA_CACHE_MB * 1024 * 1024,
  (details) => JSON.stringify(details).length,
);
const inflight = new Map();

// Editing a media doesn't change its item's o:modified, so sync reports media
// edits here: id → o:modified of media edited since the cache was cleared.
let mediaVersions = new Map();
// bumped on every clear, so requests in flight during a clear aren't reused
let epoch = 0;

/**
 * Record edited media, so cached details that include them are refetched.
 * @param {Iterable<[number, string]>} changes - media ids and their o:modified
 */
export function mediaChanged(changes) {
  for (const [id, modified] of changes) mediaVersions.set(id, modified);
}

/**
 * Drop all cached media, e.g. on a full sync.
 */
export function clearMediaCache() {
  cache.clear();
  mediaVersions = new Map();
  epoch++;
}

/**
 * @typedef {Object} ItemDetails
 * @property {Object[]|null} media - the item's own file media
 * @property {*} html - the item's own html media
 * @property {Object.<string, string>} convertedFrom - languages of the html
 *   converted from the other Chinese script
 * @property {Object.<number, Object>} storyMedia - media referenced or linked
 *   by the story, by id; may belong to other items
 */

/** @type {ItemDetails} */
export const NO_DETAILS = Object.freeze({
  media: null,
  html: null,
  convertedFrom: {},
  storyMedia: {},
});

/**
 * Media, html blocks and story media of an item, sent with /item. Only called
 * for items in the snapshot, so only ids the item references reach Omeka.
 * Cached by id, modification date, linked ids and the versions of edited
 * media, so editing an item or one of its media, or a linked item turning
 * private, invalidates its entry.
 * @param {{id:number, modified:string, item:{media?:number[]}, storyMedia?:number[]}} record
 * @param {number[]} [linkIds] - ids linked from the story's Markdown that are
 *   not items in the snapshot, so possibly media; ids of other resources
 *   simply don't come back
 * @returns {Promise<ItemDetails>}
 */
export async function getItemDetails(record, linkIds = []) {
  const own = record.item.media ?? [];
  const story = [...(record.storyMedia ?? []), ...linkIds];
  const ids = [...new Set([...own, ...story])];
  if (ids.length === 0) return NO_DETAILS;

  const versions = ids
    .filter((id) => mediaVersions.has(id))
    .map((id) => `${id}@${mediaVersions.get(id)}`);
  const key = `${epoch}:${record.id}:${record.modified}:${linkIds.join(",")}:${versions.join(",")}`;
  const cached = cache.get(key);
  if (cached) return cached;

  if (!inflight.has(key)) {
    const request = omekaGet(`/media?id=${ids.join(",")}&per_page=${ids.length}`)
      .then(({ data }) => cache.set(key, itemDetails(data, own, story)))
      .finally(() => inflight.delete(key));
    inflight.set(key, request);
  }
  return inflight.get(key);
}

/**
 * Split fetched media into the item's own media and the story media, so media
 * of other items never show up in `media` or `html`.
 * @param {Object[]} data - raw media from the Omeka API
 * @param {number[]} own - ids of the item's own media
 * @param {number[]} story - ids of the media referenced by the story
 * @returns {ItemDetails}
 */
export function itemDetails(data, own, story) {
  const ownIds = new Set(own);
  const storyIds = new Set(story);
  const ownMedia = data.filter((media) => ownIds.has(media["o:id"]));
  return {
    media: normalizeMedia(ownMedia),
    ...normalizeHtml(ownMedia),
    storyMedia: Object.fromEntries(
      data
        .filter((media) => storyIds.has(media["o:id"]))
        .map((media) => [media["o:id"], normalizeStoryMedia(media)]),
    ),
  };
}
