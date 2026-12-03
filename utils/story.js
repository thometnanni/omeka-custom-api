import { SUPPORTED_LANGUAGES } from "./languages.js";
import { omitNullish } from "./helper.js";
import {
  completeLanguages,
  convertedMapLanguages,
  normalizeValue,
  overwriteFileUrl,
} from "./normalize.js";
import { fold } from "../query/search.js";

export const STORY_PROPERTY = "o-module-stories:story";

// block data fields that hold references, and what they reference
const REFERENCES = { media: "media", items: "item" };

/**
 * Normalize the story of a raw item once per sync. Blocks are kept as they
 * are, in order, including empty and unknown ones, except that:
 * - references ({ "o:id": n }) in `media` and `items` become { id: n }
 * - language maps get the missing Chinese script
 * @param {Object} raw - raw item from the Omeka API
 * @returns {{story: Object, mediaIds: number[], convertedFrom: Object.<string, string>,
 *   searchTexts: {text:string, folded:string, lang:string}[]}|null}
 *   null if the item has no story
 */
export function normalizeStory(raw) {
  const source = raw?.[STORY_PROPERTY];
  if (!isPlainObject(source)) return null;

  const mediaIds = new Set();
  const convertedFrom = {};
  const searchTexts = [];

  const normalizeData = (data) =>
    Object.fromEntries(
      Object.entries(data).map(([key, value]) => {
        if (key in REFERENCES) {
          return [key, mapReferences(value, (ref) => {
            if (REFERENCES[key] === "media") mediaIds.add(ref.id);
            return ref;
          })];
        }
        if (isLanguageMap(value)) {
          Object.assign(convertedFrom, convertedMapLanguages(value));
          for (const [lang, text] of Object.entries(value)) {
            const plain = stripMarkdown(text).trim();
            if (plain) searchTexts.push({ text: plain, folded: fold(plain), lang });
          }
          return [key, completeLanguages({ ...value })];
        }
        return [key, value];
      }),
    );

  // references may carry their own settings, e.g. a caption
  const normalizeReference = (value) => {
    if (!isPlainObject(value) || value["o:id"] == null) return value;
    const { "o:id": id, ...settings } = value;
    return { ...normalizeData(settings), id };
  };
  const mapReferences = (value, collect) => {
    const map = (ref) => {
      const normalized = normalizeReference(ref);
      return normalized?.id != null ? collect(normalized) : normalized;
    };
    return Array.isArray(value) ? value.map(map) : map(value);
  };

  const blocks = (Array.isArray(source.blocks) ? source.blocks : []).map((block) =>
    isPlainObject(block?.data) ? { ...block, data: normalizeData(block.data) } : block,
  );

  return {
    story: { ...source, blocks },
    mediaIds: [...mediaIds],
    convertedFrom,
    searchTexts,
  };
}

/**
 * Resolve the references of a normalized story per request. References that
 * can't be resolved (private, deleted or missing) stay { id }. The header
 * title falls back to the item title, per language.
 * @param {Object} story - normalized story, not mutated
 * @param {{item: (id:number) => Object|undefined, media: (id:number) => Object|undefined,
 *   title: *}} resolve
 * @returns {Object}
 */
export function resolveStory(story, { item, media, title }) {
  const lookups = { media, item };
  return {
    ...story,
    blocks: story.blocks.map((block) => {
      if (!isPlainObject(block?.data)) return block;
      const data = { ...block.data };
      for (const [key, kind] of Object.entries(REFERENCES)) {
        if (!(key in data)) continue;
        const resolve = (ref) =>
          isPlainObject(ref) && ref.id != null ? { ...lookups[kind]?.(ref.id), ...ref } : ref;
        data[key] = Array.isArray(data[key]) ? data[key].map(resolve) : resolve(data[key]);
      }
      if (block.type === "header") {
        const value = withFallback(data.title, title);
        if (value != null) data.title = value;
      }
      return { ...block, data };
    }),
  };
}

/**
 * Normalize a raw Omeka media for stories. Html media are shown by their
 * asset thumbnail, so their html is left out.
 * @param {Object} raw - raw media from the Omeka API
 * @returns {Object}
 */
export function normalizeStoryMedia(raw) {
  return omitNullish({
    id: raw["o:id"],
    renderer: raw["o:renderer"],
    type: raw["o:media_type"],
    filename: raw["o:source"],
    url: overwriteFileUrl(raw["o:original_url"]),
    thumbnail: overwriteFileUrl(raw.thumbnail_display_urls?.medium),
    thumbnailLarge: overwriteFileUrl(raw.thumbnail_display_urls?.large),
    title: normalizeValue(raw["dcterms:title"]),
    description: normalizeValue(raw["dcterms:description"]),
    altText: raw["o:alt_text"] || null,
  });
}

/**
 * Plain text of a Markdown string, for search and snippets.
 * @param {string} text
 * @returns {string}
 */
export function stripMarkdown(text) {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1") // links and images
    .replace(/\^\[([^\]]*)\]/g, " $1") // inline footnotes
    .replace(/<[^>]+>/g, "") // inline html
    .replace(/[*_#>`~]/g, "");
}

function withFallback(value, fallback) {
  if (fallback == null) return value;
  if (value == null || (isPlainObject(value) && Object.keys(value).length === 0)) {
    return fallback;
  }
  if (isPlainObject(value) && isPlainObject(fallback)) return { ...fallback, ...value };
  return value;
}

function isLanguageMap(value) {
  if (!isPlainObject(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length > 0 &&
    entries.every(
      ([lang, text]) => SUPPORTED_LANGUAGES.includes(lang.toLowerCase()) && typeof text === "string",
    )
  );
}

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}
