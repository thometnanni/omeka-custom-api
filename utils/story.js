import { SUPPORTED_LANGUAGES } from "./languages.js";
import { omitNullish } from "./helper.js";
import {
  completeLanguages,
  convertedMapLanguages,
  normalizeValue,
  overwriteFileUrl,
} from "./normalize.js";
import { fold } from "../query/search.js";
import { extractHrefs, extractLinks, isExternal, resourceId } from "./markdown.js";

export const STORY_PROPERTY = "o-module-stories:story";

// block data fields that hold references, and what they reference
const REFERENCES = { media: "media", items: "item" };

/**
 * Normalize the story of a raw item once per sync. Blocks are kept as they
 * are, in order, including empty and unknown ones, except that:
 * - references ({ "o:id": n }) in `media` and `items` become { id: n }
 * - language maps get the missing Chinese script
 * @param {Object} raw - raw item from the Omeka API
 * @returns {{story: Object, mediaIds: number[], linkIds: number[], linkUrls: string[],
 *   convertedFrom: Object.<string, string>,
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

  // resources and external pages linked from Markdown, resolved per request
  const links = extractLinks(blocks.flatMap(markdownTexts));

  return {
    story: { ...source, blocks },
    mediaIds: [...mediaIds],
    linkIds: links.ids,
    linkUrls: links.urls,
    convertedFrom,
    searchTexts,
  };
}

/**
 * Resolve the references of a normalized story per request. References that
 * can't be resolved (private, deleted or missing) stay { id }. The header
 * title falls back to the item title, per language. Text blocks get `links`:
 * their Markdown links to resources and external pages by href, see resolveLink.
 * @param {Object} story - normalized story, not mutated
 * @param {{item: (id:number) => Object|undefined, media: (id:number) => Object|undefined,
 *   page?: (url:string) => Object|null|undefined, title: *}} resolve
 * @returns {Object}
 */
export function resolveStory(story, { item, media, page, title }) {
  const lookups = { media, item };
  return {
    ...story,
    blocks: story.blocks.map((block) => {
      // a header without settings has no data, but still gets the item title
      const isHeader = block?.type === "header";
      if (!isPlainObject(block?.data) && !(isHeader && isEmpty(block.data))) return block;
      const data = { ...block.data };
      for (const [key, kind] of Object.entries(REFERENCES)) {
        if (!(key in data)) continue;
        const resolve = (ref) =>
          isPlainObject(ref) && ref.id != null ? { ...lookups[kind]?.(ref.id), ...ref } : ref;
        data[key] = Array.isArray(data[key]) ? data[key].map(resolve) : resolve(data[key]);
      }
      if (isHeader) {
        const value = withFallback(data.title, title);
        if (value != null) data.title = value;
      }
      const hrefs = [...new Set(markdownTexts(block).flatMap(extractHrefs))];
      const links = Object.fromEntries(
        hrefs
          .map((href) => [href, resolveLink(href, { item, media, page })])
          .filter(([, link]) => link != null),
      );
      if (Object.keys(links).length > 0) data.links = links;
      return { ...block, data };
    }),
  };
}

/**
 * Resolve a Markdown link. Items and media share one id space, so a resource
 * id is an item if the snapshot has one, otherwise a media. Other relative
 * links and mailto are not resolved.
 * @param {string} href
 * @param {{item: Function, media: Function, page?: Function}} lookups
 * @returns {Object|null} { kind: "item"|"media"|"external", ... }, { id } or
 *   { kind: "external", url } if unresolved, null if not resolvable
 */
export function resolveLink(href, { item, media, page }) {
  const id = resourceId(href);
  if (id != null) {
    const found = item?.(id);
    if (found) return { kind: "item", ...found };
    const file = media?.(id);
    if (file) return { kind: "media", ...file };
    return { id };
  }
  if (isExternal(href)) return page?.(href) ?? { kind: "external", url: href };
  return null;
}

/**
 * Simple media type for the frontend: "image", "video" and "pdf" can be shown
 * from `url`. Everything else, including html and YouTube media, is "other".
 * @param {Object} raw - raw media from the Omeka API
 * @returns {"image"|"video"|"pdf"|"other"}
 */
export function storyMediaType(raw) {
  const renderer = raw["o:renderer"];
  const mime = raw["o:media_type"] ?? "";
  if (renderer === "external_video") return "video";
  if (renderer !== "file") return "other";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime === "application/pdf") return "pdf";
  return "other";
}

/**
 * Normalize a raw Omeka media for stories. Html media are shown by their
 * asset thumbnail, so their html is left out.
 * @param {Object} raw - raw media from the Omeka API
 * @returns {Object}
 */
export function normalizeStoryMedia(raw) {
  const isFile = raw["o:renderer"] === "file";
  return omitNullish({
    id: raw["o:id"],
    item: raw["o:item"]?.["o:id"],
    type: storyMediaType(raw),
    filename: isFile ? raw["o:source"] : null,
    // files have an original, external videos and YouTube only their source
    url: isFile ? overwriteFileUrl(raw["o:original_url"]) : raw["o:source"],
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
    .replace(/\\([\\*_[\]^])/g, (_, ch) => `\0${ch.charCodeAt(0)}\0`) // escapes
    .replace(/!?\[([^[\]]*)\]\([^)\s]*\)/g, "$1") // links, innermost first
    .replace(/\^\[([^[\]]*)\]/g, " $1") // inline footnotes, after their links
    .replace(/<[^>]+>/g, "") // inline html
    .replace(/[*_#>`~]/g, "")
    .replace(/\0(\d+)\0/g, (_, code) => String.fromCharCode(code));
}

// Markdown texts of a block: only text blocks hold Markdown
function markdownTexts(block) {
  const text = block?.type === "text" ? block.data?.text : null;
  return isPlainObject(text) ? Object.values(text).filter((t) => typeof t === "string") : [];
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

// missing data, or an empty PHP array
function isEmpty(value) {
  return value == null || (Array.isArray(value) && value.length === 0);
}

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}
