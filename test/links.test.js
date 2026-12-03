import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  clearLinkCache,
  fetchPreview,
  getLinkPreviews,
  isPublicAddress,
  parseMeta,
} from "../store/links.js";

// fake web: path → response factory
let pages = {};
let requests = [];
globalThis.fetch = async (url, { signal } = {}) => {
  const { href } = new URL(url);
  requests.push(href);
  const page = pages[href];
  if (!page) return new Response("missing", { status: 404 });
  return page(signal);
};
const html = (body, headers = {}) => () =>
  new Response(body, { headers: { "content-type": "text/html; charset=utf-8", ...headers } });
const redirect = (location) => () => new Response(null, { status: 301, headers: { location } });

const addresses = {
  "example.org": "93.184.215.14",
  "other.org": "93.184.215.15",
  "intranet.example": "10.0.0.5",
};
const lookup = async (host) => {
  if (!(host in addresses)) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
  return [{ address: addresses[host], family: 4 }];
};
const options = { lookup, timeout: 200 };

beforeEach(() => {
  pages = {};
  requests = [];
  clearLinkCache();
});

test("meta tags: Open Graph first, then description and title", () => {
  const meta = parseMeta(
    `<html><head>
      <title>  Page &amp; title </title>
      <meta name="description" content="Plain description">
      <meta property='og:site_name' content='Site'>
      <meta content="/img/a.png" property="og:image" />
    </head><body><meta property="og:title" content="in body"></body></html>`,
    "https://example.org/a/b",
  );
  assert.deepEqual(meta, {
    kind: "external",
    url: "https://example.org/a/b",
    title: "Page & title",
    description: "Plain description",
    siteName: "Site",
    image: "https://example.org/img/a.png",
  });

  const og = parseMeta(
    `<head><title>T</title><meta property="og:title" content="OG"><meta property="og:description" content="${"x".repeat(600)}"></head>`,
    "https://example.org/",
  );
  assert.equal(og.title, "OG");
  assert.equal(og.description.length, 500);
  assert.ok(og.description.endsWith("…"));
});

test("public and private addresses", () => {
  assert.equal(isPublicAddress("93.184.215.14"), true);
  assert.equal(isPublicAddress("2606:2800:220:1::1"), true);
  for (const address of ["127.0.0.1", "10.1.2.3", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "nonsense"]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test("redirects are followed and every hop is checked", async () => {
  pages["https://example.org/old"] = redirect("https://other.org/new");
  pages["https://other.org/new"] = html("<title>New</title>");
  assert.deepEqual(await fetchPreview("https://example.org/old", options), {
    kind: "external",
    url: "https://other.org/new",
    title: "New",
  });

  pages["https://example.org/sneaky"] = redirect("http://intranet.example/admin");
  await assert.rejects(fetchPreview("https://example.org/sneaky", options), /Not a public address/);
  await assert.rejects(fetchPreview("http://127.0.0.1/", options), /Not a public address/);
  assert.equal(requests.includes("http://intranet.example/admin"), false);
});

test("non-UTF-8 pages are decoded", async () => {
  const gbk = new Uint8Array([0x3c, 0x74, 0x69, 0x74, 0x6c, 0x65, 0x3e, 0xd6, 0xd0, 0xce, 0xc4, 0x3c, 0x2f, 0x74, 0x69, 0x74, 0x6c, 0x65, 0x3e]); // <title>中文</title>
  pages["https://example.org/gbk"] = () =>
    new Response(gbk, { headers: { "content-type": "text/html; charset=gbk" } });
  assert.equal((await fetchPreview("https://example.org/gbk", options)).title, "中文");
});

test("previews are cached; failures are complete unless transient", async () => {
  pages["https://example.org/ok"] = html("<title>Ok</title>");
  pages["https://example.org/pdf"] = () =>
    new Response("%PDF", { headers: { "content-type": "application/pdf" } });
  pages["https://example.org/slow"] = (signal) =>
    new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  pages["https://example.org/down"] = () => new Response("", { status: 503 });

  const urls = ["https://example.org/ok", "https://example.org/missing", "https://example.org/pdf"];
  const first = await getLinkPreviews(urls, options);
  assert.equal(first.complete, true);
  assert.equal(first.previews["https://example.org/ok"].title, "Ok");
  assert.equal(first.previews["https://example.org/missing"], null);
  assert.equal(first.previews["https://example.org/pdf"], null);

  // served from the cache, including the failures
  const count = requests.length;
  assert.deepEqual(await getLinkPreviews(urls, options), first);
  assert.equal(requests.length, count);

  for (const url of ["https://example.org/slow", "https://example.org/down", "https://unknown.invalid/"]) {
    const result = await getLinkPreviews([url], options);
    assert.equal(result.previews[url], null, url);
    // unknown hosts are permanent, timeouts and 5xx are not
    assert.equal(result.complete, url === "https://unknown.invalid/", url);
  }
});
