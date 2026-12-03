// Links in story Markdown, following the grammar of the Stories module
// (Stories/src/Markdown.php): "\" escapes, "^[note]" inline footnotes and
// "[label](url)" links with http(s), mailto and relative urls.

const ESCAPABLE = new Set(["\\", "*", "_", "[", "]", "^"]);

// same rule as Markdown::isAllowedUrl(): a ":" only after a "/", "?" or "#"
const ALLOWED_URL = /^(https?:\/\/[^\s/]|mailto:\S|[^:/?#\s]*[/?#]\S*|[^:/?#\s]+$)/i;
// relative links to Omeka resources: "1759", "/1759" or "./1759"
const RESOURCE_ID = /^(?:\.?\/)?(\d+)$/;
const EXTERNAL = /^https?:\/\//i;

/**
 * Hrefs of the links in a Markdown text, in order, without duplicates. Links
 * inside footnotes are left out.
 * @param {string} text
 * @returns {string[]}
 */
export function extractHrefs(text) {
  if (typeof text !== "string") return [];
  const c = [...text];
  const hrefs = new Set();
  let i = 0;
  while (i < c.length) {
    const ch = c[i];
    if (ch === "\\" && ESCAPABLE.has(c[i + 1])) {
      i += 2;
      continue;
    }
    if (ch === "^" && c[i + 1] === "[") {
      const close = bracketEnd(c, i + 1);
      if (close !== -1 && /\S/u.test(c.slice(i + 2, close).join(""))) {
        i = close + 1;
        continue;
      }
    }
    if (ch === "[") {
      const link = parseLink(c, i);
      if (link) {
        hrefs.add(link.url);
        i = link.end;
        continue;
      }
    }
    i++;
  }
  return [...hrefs];
}

/**
 * The Omeka resource id a relative href points to, e.g. "1759" or "./1759".
 * @param {string} href
 * @returns {number|null}
 */
export function resourceId(href) {
  const match = RESOURCE_ID.exec(href);
  return match ? Number(match[1]) : null;
}

/**
 * Whether an href is an external http(s) link.
 * @param {string} href
 * @returns {boolean}
 */
export function isExternal(href) {
  return EXTERNAL.test(href);
}

/**
 * Resource ids and external urls linked from Markdown texts.
 * @param {string[]} texts
 * @returns {{ids: number[], urls: string[]}}
 */
export function extractLinks(texts) {
  const ids = new Set();
  const urls = new Set();
  for (const text of texts) {
    for (const href of extractHrefs(text)) {
      const id = resourceId(href);
      if (id != null) ids.add(id);
      else if (isExternal(href)) urls.add(href);
    }
  }
  return { ids: [...ids], urls: [...urls] };
}

// position of the "]" matching the "[" at open, or -1
function bracketEnd(c, open) {
  let depth = 0;
  for (let j = open + 1; j < c.length; j++) {
    if (c[j] === "\\") {
      j++;
      continue;
    }
    if (c[j] === "[") depth++;
    else if (c[j] === "]") {
      if (depth === 0) return j;
      depth--;
    }
  }
  return -1;
}

// a link "[label](url)" starting at i, or null
function parseLink(c, i) {
  const j = bracketEnd(c, i);
  if (j === -1 || j === i + 1 || c[j + 1] !== "(") return null;
  let depth = 0;
  let k = j + 2;
  for (; k < c.length; k++) {
    const ch = c[k];
    if (/\s/u.test(ch)) return null;
    if (ch === "(") depth++;
    else if (ch === ")") {
      if (depth === 0) break;
      depth--;
    }
  }
  if (k >= c.length) return null;
  const url = c.slice(j + 2, k).join("");
  return ALLOWED_URL.test(url) ? { url, end: k + 1 } : null;
}
