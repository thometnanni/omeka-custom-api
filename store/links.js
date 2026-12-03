import dns from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import he from "he";
import { LRU } from "../utils/lru.js";
import { omitNullish } from "../utils/helper.js";
import { LINK_CACHE_MB, LINK_PREVIEW_TIMEOUT } from "../env.js";

// Previews of external pages linked from stories: title, description, site
// name and image from their meta tags. Fetched on request and cached per url.

const DAY = 24 * 60 * 60 * 1000;
const TTL = { ok: 7 * DAY, permanent: DAY, transient: 10 * 60 * 1000 };
const MAX_REDIRECTS = 5;
const MAX_BYTES = 512 * 1024;
const MAX_TITLE = 300;
const MAX_DESCRIPTION = 500;
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (compatible; LinkPreview/1.0)",
  Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
};

/**
 * A failed preview. Transient failures (timeouts, network errors, 5xx) are
 * retried sooner and keep responses that contain them out of the cache.
 */
export class PreviewError extends Error {
  constructor(message, transient = false) {
    super(message);
    this.transient = transient;
  }
}

// ---
// CACHE
// ---

const cache = new LRU(LINK_CACHE_MB * 1024 * 1024, (entry) => JSON.stringify(entry).length + 64);
const inflight = new Map();

/**
 * Previews of external urls, from the cache or fetched in parallel.
 * @param {string[]} urls
 * @param {{lookup?: Function, timeout?: number}} [options] - see fetchPreview
 * @returns {Promise<{previews: Object.<string, Object|null>, complete: boolean}>}
 *   previews: null for urls without a preview; complete: false if a url
 *   failed for a reason that may go away, so the response should not be cached
 */
export async function getLinkPreviews(urls, options) {
  const entries = await Promise.all(urls.map((url) => getPreview(url, options)));
  return {
    previews: Object.fromEntries(urls.map((url, i) => [url, entries[i].value])),
    complete: entries.every(({ transient }) => !transient),
  };
}

export function clearLinkCache() {
  cache.clear();
}

function getPreview(url, options) {
  const cached = cache.get(url);
  if (cached && cached.expires > Date.now()) return Promise.resolve(cached);

  if (!inflight.has(url)) {
    const request = fetchPreview(url, options)
      .then(
        (value) => store(url, { value, transient: false }, TTL.ok),
        (err) => {
          if (!(err instanceof PreviewError)) console.error(`Link preview of ${url} failed:`, err);
          const transient = !(err instanceof PreviewError) || err.transient;
          return store(url, { value: null, transient }, transient ? TTL.transient : TTL.permanent);
        },
      )
      .finally(() => inflight.delete(url));
    inflight.set(url, request);
  }
  return inflight.get(url);
}

function store(url, entry, ttl) {
  return cache.set(url, { ...entry, expires: Date.now() + ttl });
}

// ---
// FETCH
// ---

/**
 * Fetch the head of an external page and parse its meta tags. Redirects are
 * followed by hand, so every hop is checked against private addresses.
 * @param {string} href - http(s) url
 * @param {{lookup?: (host:string) => Promise<{address:string, family:number}[]>,
 *   timeout?: number}} [options] - lookup: resolves a host name (for tests)
 * @returns {Promise<Object>} see parseMeta
 * @throws {PreviewError}
 */
export async function fetchPreview(
  href,
  { lookup = defaultLookup, timeout = LINK_PREVIEW_TIMEOUT } = {},
) {
  let url;
  try {
    url = new URL(href);
  } catch {
    throw new PreviewError("Invalid url");
  }
  const signal = AbortSignal.timeout(timeout);

  for (let hop = 0; ; hop++) {
    await checkUrl(url, lookup);

    let res;
    try {
      res = await fetch(url, { redirect: "manual", signal, headers: HEADERS });
    } catch (err) {
      throw new PreviewError(`Request failed: ${err.message}`, true);
    }

    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => {});
      if (hop >= MAX_REDIRECTS) throw new PreviewError("Too many redirects");
      url = new URL(location, url);
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new PreviewError(`Status ${res.status}`, res.status >= 500 || res.status === 429);
    }
    const type = res.headers.get("content-type") ?? "";
    if (!/text\/html|application\/xhtml\+xml/i.test(type)) {
      await res.body?.cancel().catch(() => {});
      throw new PreviewError(`Not html: ${type}`);
    }

    let html;
    try {
      html = await readHead(res, type);
    } catch (err) {
      throw new PreviewError(`Reading failed: ${err.message}`, true);
    }
    const meta = parseMeta(html, url.href);
    if (!meta.title) throw new PreviewError("No title");
    return meta;
  }
}

/**
 * Read a response up to the end of its head, at most MAX_BYTES, and decode it
 * with the charset of the Content-Type, a <meta charset> or UTF-8.
 * @param {Response} res
 * @param {string} contentType
 * @returns {Promise<string>}
 */
async function readHead(res, contentType) {
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  // latin1 keeps one character per byte, enough to find ASCII markup
  let ascii = "";
  const latin1 = new TextDecoder("latin1");
  try {
    while (size < MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
      const from = Math.max(0, ascii.length - 6);
      ascii += latin1.decode(value, { stream: true });
      if (/<\/head/i.test(ascii.slice(from))) break;
    }
  } finally {
    reader.cancel().catch(() => {});
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const charset =
    /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(ascii)?.[1] ??
    "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

// ---
// ADDRESSES
// ---

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]) {
  blocked.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
]) {
  blocked.addSubnet(network, prefix, "ipv6");
}

/**
 * Whether an address is on the public internet. IPv4-mapped IPv6 addresses
 * are checked as IPv4.
 * @param {string} address
 * @returns {boolean}
 */
export function isPublicAddress(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return isPublicAddress(mapped);
  const family = isIP(address);
  if (family === 0) return false;
  return !blocked.check(address, family === 4 ? "ipv4" : "ipv6");
}

async function checkUrl(url, lookup) {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PreviewError(`Unsupported scheme: ${url.protocol}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses;
  if (isIP(host)) {
    addresses = [{ address: host }];
  } else {
    try {
      addresses = await lookup(host);
    } catch (err) {
      throw new PreviewError(`Lookup failed: ${err.code ?? err.message}`, err.code !== "ENOTFOUND");
    }
  }
  if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address))) {
    throw new PreviewError(`Not a public address: ${host}`);
  }
}

function defaultLookup(host) {
  return dns.lookup(host, { all: true });
}

// ---
// META TAGS
// ---

/**
 * Title, description, site name and image of an html page, from Open Graph
 * and Twitter meta tags, the description meta tag and <title>.
 * @param {string} html
 * @param {string} url - final url of the page, for relative image urls
 * @returns {{kind:"external", url:string, title?:string, description?:string,
 *   siteName?:string, image?:string}}
 */
export function parseMeta(html, url) {
  const end = html.search(/<\/head/i);
  const head = end === -1 ? html : html.slice(0, end);

  const meta = {};
  for (const [tag] of head.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = {};
    for (const [, name, double, single, bare] of tag.matchAll(
      /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g,
    )) {
      attrs[name.toLowerCase()] = double ?? single ?? bare;
    }
    const key = (attrs.property ?? attrs.name)?.toLowerCase();
    if (key && attrs.content != null && !(key in meta)) meta[key] = clean(attrs.content);
  }
  const titleTag = clean(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1]);

  const first = (...values) => values.find((value) => value);
  return omitNullish({
    kind: "external",
    url,
    title: truncate(first(meta["og:title"], meta["twitter:title"], titleTag), MAX_TITLE),
    description: truncate(
      first(meta["og:description"], meta.description, meta["twitter:description"]),
      MAX_DESCRIPTION,
    ),
    siteName: first(meta["og:site_name"]),
    image: absoluteUrl(first(meta["og:image"], meta["og:image:url"], meta["twitter:image"]), url),
  });
}

function clean(value) {
  if (value == null) return undefined;
  return he.decode(value).replace(/\s+/g, " ").trim() || undefined;
}

function truncate(value, max) {
  if (value == null || value.length <= max) return value;
  return `${value.slice(0, max - 1).trimEnd()}…`;
}

function absoluteUrl(value, base) {
  if (!value) return undefined;
  try {
    const url = new URL(value, base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}
