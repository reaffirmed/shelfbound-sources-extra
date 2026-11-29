import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSource } from "../tools/shelf-repo/lib/runner.mjs";
import { validateManifest } from "../tools/shelf-repo/lib/repo.mjs";

// Offline tests against responses shaped like Komga's REST API (v1), written from its
// OpenAPI description rather than saved from a server.

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, "../sources/komga");
const fixture = (name) => readFile(path.join(here, "fixtures", "komga", name), "utf8");
const SETTINGS = { url: "http://nas.local:25600/", apiKey: "k-123" };

function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", headers: init?.headers ?? {}, body: init?.body });
    for (const [pattern, body, method, status] of routes) {
      if (pattern.test(url) && (!method || method === (init?.method ?? "GET"))) {
        return { status: status ?? 200, url, headers: [], text: async () => body };
      }
    }
    return { status: 404, url, headers: [], text: async () => "" };
  };
  impl.calls = calls;
  return impl;
}

test("the manifest is valid and declares a server with an address and key", async () => {
  const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
  assert.deepEqual(validateManifest(manifest, "komga"), []);
  assert.equal(manifest.server.imageHeaders["X-API-Key"], "{apiKey}");
});

test("asks for setup when there's no address", async () => {
  const { call } = await loadSource(dir, { fetchImpl: fakeFetch([]) });
  await assert.rejects(call("search", "", 1, {}), /address/);
});

test("search sends the key, maps series and pages through", async () => {
  const fetchImpl = fakeFetch([[/\/api\/v1\/series\?/, await fixture("series-page.json")]]);
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  const page = await call("search", "tide", 2, { library: ["LIB1"], read: ["IN_PROGRESS"] });

  const url = new URL(fetchImpl.calls[0].url);
  assert.equal(url.origin, "http://nas.local:25600");
  assert.equal(url.searchParams.get("search"), "tide");
  assert.equal(url.searchParams.get("library_id"), "LIB1");
  assert.equal(url.searchParams.get("read_status"), "IN_PROGRESS");
  assert.equal(url.searchParams.get("page"), "1");
  assert.equal(url.searchParams.get("sort"), null);
  assert.equal(fetchImpl.calls[0].headers["X-API-Key"], "k-123");

  assert.equal(page.hasMore, true);
  const [tide, starfall] = page.results;
  assert.equal(tide.title, "Hollow Tide");
  assert.deepEqual(tide.authors, ["R. Vale"]);
  assert.equal(tide.coverURL, "http://nas.local:25600/api/v1/series/0A1B2C3D4E5F6/thumbnail");
  assert.equal(tide.format, "manga");
  assert.equal(tide.chapterCount, "3");
  // No title in the metadata: the folder name. No writer: the artist.
  assert.equal(starfall.title, "Starfall");
  assert.deepEqual(starfall.authors, ["Kim"]);
  assert.equal(starfall.format, "manhwa");
});

test("browsing without a query sorts by title", async () => {
  const fetchImpl = fakeFetch([[/\/api\/v1\/series\?/, await fixture("series-page.json")]]);
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  await call("search", "", 1, {});
  assert.equal(new URL(fetchImpl.calls[0].url).searchParams.get("sort"), "metadata.titleSort,asc");
});

test("a refused key says so", async () => {
  const fetchImpl = fakeFetch([[/series/, "", "GET", 401]]);
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  await assert.rejects(call("search", "", 1, {}), /API key/);
});

test("filters offer libraries when there are several", async () => {
  const fetchImpl = fakeFetch([[/\/api\/v1\/libraries$/, await fixture("libraries.json")]]);
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  const filters = await call("getFilters");
  assert.deepEqual(filters.map((f) => f.id), ["library", "read", "status", "sort"]);
  assert.deepEqual(filters[0].options.map((o) => o.id), ["", "LIB1", "LIB2"]);
});

test("keep reading lists each series once", async () => {
  const fetchImpl = fakeFetch([[/\/api\/v1\/books\?/, await fixture("in-progress.json")]]);
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  const page = await call("getListing", "reading", 1);
  assert.equal(new URL(fetchImpl.calls[0].url).searchParams.get("read_status"), "IN_PROGRESS");
  assert.deepEqual(page.results.map((r) => r.id), ["0A1B2C3D4E5F6", "0A1B2C3D4E5F7"]);
});

test("work details", async () => {
  const series = JSON.parse(await fixture("series-page.json")).content[0];
  const fetchImpl = fakeFetch([[/\/api\/v1\/series\/0A1B2C3D4E5F6$/, JSON.stringify(series)]]);
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  const work = await call("getWork", "0A1B2C3D4E5F6");
  assert.equal(work.title, "Hollow Tide");
  assert.equal(work.summaryHTML, "<p>A lighthouse keeper's daughter.</p><p>She hears the sea.</p>");
  assert.equal(work.status, "Ongoing");
  assert.equal(work.chapterCount, "3/10");
  assert.equal(work.url, "http://nas.local:25600/series/0A1B2C3D4E5F6");
  assert.deepEqual(work.tags, ["Drama", "Mystery", "sea"]);
});

test("chapters carry the server's reading progress, counted from 0", async () => {
  const fetchImpl = fakeFetch([[/\/books\?/, await fixture("books.json")]]);
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  const chapters = await call("getChapters", "0A1B2C3D4E5F6");
  assert.equal(new URL(fetchImpl.calls[0].url).searchParams.get("sort"), "metadata.numberSort,asc");
  assert.deepEqual(chapters.map((c) => c.id), ["B1", "B2", "B3"]);
  assert.equal(chapters[0].read, true);
  assert.equal(chapters[0].lastPage, undefined);
  assert.equal(chapters[1].read, false);
  assert.equal(chapters[1].lastPage, 11);
  assert.equal(chapters[2].title, "Extras");
  assert.equal(chapters[2].number, 2.5);
});

test("page links carry no key, and formats iOS can't draw come as PNG", async () => {
  const fetchImpl = fakeFetch([
    [/\/books\?/, await fixture("books.json")],
    [/\/api\/v1\/books\/B1\/pages$/, await fixture("pages.json")],
  ]);
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  await call("getChapters", "0A1B2C3D4E5F6");
  const content = await call("getChapterContent", "0A1B2C3D4E5F6", "B1");
  assert.equal(content.type, "images");
  // Plain links: the app adds X-API-Key from the manifest's imageHeaders.
  assert.deepEqual(content.pages, [
    "http://nas.local:25600/api/v1/books/B1/pages/1",
    "http://nas.local:25600/api/v1/books/B1/pages/2",
    "http://nas.local:25600/api/v1/books/B1/pages/3?convert=png",
  ]);
  assert.ok(!JSON.stringify(content).includes("k-123"));
  // The chapter list said what kind of book it is: no extra request.
  assert.equal(fetchImpl.calls.length, 2);
});

test("EPUB books open in Komga's reader", async () => {
  const fetchImpl = fakeFetch([[/\/books\?/, await fixture("books.json")]]);
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  await call("getChapters", "0A1B2C3D4E5F6");
  assert.deepEqual(await call("getChapterContent", "0A1B2C3D4E5F6", "B3"), { type: "link", url: "http://nas.local:25600/book/B3" });
});

test("reading progress goes back to the server", async () => {
  const fetchImpl = fakeFetch([[/read-progress$/, ""]]);
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  await call("setReadProgress", "S", "B2", 4, null, false);
  await call("setReadProgress", "S", "B2", null, null, true);
  await call("setReadProgress", "S", "B2", null, null, false);
  assert.deepEqual(fetchImpl.calls.map((c) => [c.method, c.body ? JSON.parse(c.body) : null]), [
    ["PATCH", { page: 5, completed: false }],
    ["PATCH", { completed: true }],
    ["DELETE", null],
  ]);
  assert.equal(fetchImpl.calls[0].headers["Content-Type"], "application/json");
});

test("checking the server names who's signed in and the libraries", async () => {
  const fetchImpl = fakeFetch([
    [/\/api\/v1\/libraries$/, await fixture("libraries.json")],
    [/\/api\/v2\/users\/me$/, JSON.stringify({ id: "U", email: "reader@example.org", roles: ["ADMIN"] })],
  ]);
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  assert.equal(await call("checkServer"), "Connected as reader@example.org. 2 libraries.");
});

test("the source can't reach other hosts", async () => {
  const series = JSON.parse(await fixture("series-page.json"));
  series.content = [];
  const fetchImpl = fakeFetch([[/series/, JSON.stringify(series)]]);
  const { call } = await loadSource(dir, { fetchImpl, settings: { ...SETTINGS, url: "https://elsewhere.example" } });
  await call("search", "", 1, {});
  assert.equal(new URL(fetchImpl.calls[0].url).hostname, "elsewhere.example");
  assert.equal(await call("idFromURL", "https://elsewhere.example/series/0A1B2C3D4E5F6"), "0A1B2C3D4E5F6");
});
