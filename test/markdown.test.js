import { test } from "node:test";
import assert from "node:assert/strict";
import { extractHrefs, extractLinks, resourceId } from "../utils/markdown.js";

test("links are found in order, without duplicates", () => {
  assert.deepEqual(
    extractHrefs("See [Spark](1759) and **[Hu Jie](58)**, [again](1759), [site](https://x.org/a_(b))."),
    ["1759", "58", "https://x.org/a_(b)"],
  );
});

test("links in footnotes are skipped", () => {
  assert.deepEqual(
    extractHrefs("Text^[see [a note](https://note.org) and [b](12)] then [c](34)."),
    ["34"],
  );
  // an empty note is not a note, so its brackets are plain text
  assert.deepEqual(extractHrefs("x^[ ][d](56)"), ["56"]);
});

test("escapes, nested label brackets and invalid links", () => {
  assert.deepEqual(extractHrefs("\\[not](1) a link"), []);
  assert.deepEqual(extractHrefs("[label [with] brackets](2)"), ["2"]);
  assert.deepEqual(extractHrefs("[x](javascript:alert(1)) [y](has space) [](3) [z](4"), []);
  assert.deepEqual(extractHrefs("[mail](mailto:a@b.org) [part](#part)"), ["mailto:a@b.org", "#part"]);
});

test("resource ids and external urls are told apart", () => {
  assert.equal(resourceId("1759"), 1759);
  assert.equal(resourceId("/1759"), 1759);
  assert.equal(resourceId("./1759"), 1759);
  assert.equal(resourceId("/s/site/item/5"), null);
  assert.equal(resourceId("#part"), null);

  assert.deepEqual(
    extractLinks([
      "[a](1) [b](https://x.org) [c](#part) [d](mailto:a@b.org)",
      "[a](./1) [e](HTTP://Y.org)",
    ]),
    { ids: [1], urls: ["https://x.org", "HTTP://Y.org"] },
  );
});
