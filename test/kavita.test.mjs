import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSource } from "../tools/shelf-repo/lib/runner.mjs";
import { validateManifest } from "../tools/shelf-repo/lib/repo.mjs";

// Offline tests against responses shaped like Kavita 0.8's API, written from its OpenAPI
// description rather than saved from a server.

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, "../sources/kavita");
const fixture = (name) => readFile(path.join(here, "fixtures", "kavita", name), "utf8");
const SETTINGS = { url: "kavita.example.org", apiKey: "key-9" };
const BASE = "https://kavita.example.org";

function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", headers: init?.headers ?? {}, body: init?.body });
    for (const route of routes) {
      const [pattern, body, method, status, headers] = route;
      if (pattern.test(url) && (!method || method === (init?.method ?? "GET"))) {
        if (route.once && route.used) continue;
        route.used = true;
        return { status: status ?? 200, url, headers: Object.entries(headers ?? {}), text: async () => body };
      }
    }
    return { status: 404, url, headers: [], text: async () => "" };
  };
  impl.calls = calls;
  return impl;
}

async function routes(...more) {
  return [
    [/\/api\/Plugin\/authenticate\?/, await fixture("auth.json"), "POST"],
    [/\/api\/Library\/libraries$/, await fixture("libraries.json")],
    ...more,
  ];
}

test("the manifest is valid and adds the key to cover links", async () => {
  const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
  assert.deepEqual(validateManifest(manifest, "kavita"), []);
  assert.equal(manifest.server.imageQuery.apiKey, "{apiKey}");
});

test("signs in with the API key once and sends the token", async () => {
  const fetchImpl = fakeFetch(await routes([/\/api\/Search\/search\?/, await fixture("search.json")]));
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  const page = await call("search", "tide", 1, {});
  await call("search", "harbor", 1, {});

  const auth = new URL(fetchImpl.calls[0].url);
  assert.equal(auth.origin, BASE);
  assert.equal(auth.searchParams.get("apiKey"), "key-9");
  assert.equal(auth.searchParams.get("pluginName"), "Shelfbound");
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes("authenticate")).length, 1);
  const search = fetchImpl.calls.find((c) => c.url.includes("/Search/"));
  assert.equal(search.headers.Authorization, "Bearer jwt-1");
  assert.equal(new URL(search.url).searchParams.get("queryString"), "tide");

  assert.deepEqual(page.results.map((r) => r.id), ["11", "12"]);
  assert.equal(page.results[0].coverURL, `${BASE}/api/Image/series-cover?seriesId=11`);
  // Library types decide the reader: a manga library reads right to left, comics left to right.
  assert.deepEqual(page.results.map((r) => r.format), ["manga", "comic"]);
  assert.equal(page.hasMore, false);
});

test("a search narrowed to a library leaves the others out", async () => {
  const fetchImpl = fakeFetch(await routes([/\/api\/Search\/search\?/, await fixture("search.json")]));
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  const page = await call("search", "a", 1, { library: ["2"] });
  assert.deepEqual(page.results.map((r) => r.id), ["12"]);
});

test("signs in again when the token expires", async () => {
  const expired = [/\/api\/Series\/all-v2\?/, "", "POST", 401];
  expired.once = true;
  const fetchImpl = fakeFetch(await routes(expired, [/\/api\/Series\/all-v2\?/, await fixture("all.json"), "POST"]));
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  const page = await call("search", "", 1, {});
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes("authenticate")).length, 2);
  assert.equal(page.results.length, 2);
});

test("browsing sends Kavita's filter and reads paging from the header", async () => {
  const fetchImpl = fakeFetch(await routes([
    /\/api\/Series\/all-v2\?/, await fixture("all.json"), "POST", 200,
    { pagination: JSON.stringify({ currentPage: 1, itemsPerPage: 24, totalItems: 30, totalPages: 2 }) },
  ]));
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  const page = await call("search", "", 1, { library: ["1"], status: ["2"], read: ["reading"], sort: ["2,desc"] });
  const request = fetchImpl.calls.find((c) => c.url.includes("all-v2"));
  const url = new URL(request.url);
  assert.equal(url.searchParams.get("PageNumber"), "1");
  assert.equal(url.searchParams.get("PageSize"), "24");
  const body = JSON.parse(request.body);
  assert.deepEqual(body.statements, [
    { comparison: 5, field: 19, value: "1" },
    { comparison: 5, field: 2, value: "2" },
    { comparison: 1, field: 20, value: "0" },
    { comparison: 3, field: 20, value: "100" },
  ]);
  assert.deepEqual(body.sortOptions, { sortField: 2, isAscending: false });
  assert.equal(page.hasMore, true);
  assert.equal(page.results[1].title, "Puerto de Hierro");
});

test("work details from the series and its metadata", async () => {
  const fetchImpl = fakeFetch(await routes(
    [/\/api\/Series\/11$/, await fixture("series.json")],
    [/\/api\/Series\/metadata\?/, await fixture("metadata.json")],
  ));
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  const work = await call("getWork", "11");
  assert.equal(work.title, "Hollow Tide");
  assert.deepEqual(work.authors, ["R. Vale"]);
  assert.equal(work.summaryHTML, "<p>A lighthouse keeper's daughter.<br>She hears the sea.</p>");
  assert.equal(work.status, "Completed");
  assert.equal(work.chapterCount, "5/5");
  assert.deepEqual(work.tags, ["Drama", "Sea"]);
  assert.equal(work.url, `${BASE}/library/1/series/11`);
  assert.equal(work.format, "manga");
});

test("chapters: volumes in order, then loose chapters, then specials, with progress", async () => {
  const fetchImpl = fakeFetch(await routes([/\/api\/Series\/volumes\?/, await fixture("volumes.json")]));
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  const chapters = await call("getChapters", "11");
  assert.deepEqual(chapters.map((c) => c.id), ["1001", "1002", "1011", "1012", "1099"]);
  assert.deepEqual(chapters.map((c) => c.title), ["Volume 1: Arrival", "Volume 2", "Chapter 11: Storm", "Chapter 12", "Artbook"]);
  // Whole volumes have no chapter number, so no chapter gets one and the order stays.
  assert.ok(chapters.every((c) => c.number === undefined));
  assert.equal(chapters[0].read, true);
  assert.equal(chapters[1].read, false);
  assert.equal(chapters[1].lastPage, 10);
  assert.equal(chapters[1].publishedAt, "2026-02-01T00:00:00");
});

test("page links leave the key out, for the app to add from imageQuery", async () => {
  const fetchImpl = fakeFetch(await routes([/\/api\/Reader\/chapter-info\?/, await fixture("chapter-info.json")]));
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  const content = await call("getChapterContent", "11", "1011");
  assert.equal(content.type, "images");
  assert.equal(content.pages.length, 3);
  const url = new URL(content.pages[2]);
  assert.equal(url.pathname, "/api/Reader/image");
  assert.equal(url.searchParams.get("chapterId"), "1011");
  assert.equal(url.searchParams.get("page"), "2");
  assert.equal(url.searchParams.get("apiKey"), null);
  assert.ok(!JSON.stringify(content).includes("key-9"));
});

test("EPUB series open in Kavita's reader", async () => {
  const epub = JSON.parse(await fixture("chapter-info.json"));
  epub.seriesFormat = 3;
  const fetchImpl = fakeFetch(await routes([/\/api\/Reader\/chapter-info\?/, JSON.stringify(epub)]));
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  assert.deepEqual(await call("getChapterContent", "11", "1011"), { type: "link", url: `${BASE}/library/1/series/11/book/1011` });
});

test("reading progress goes back to the server", async () => {
  const fetchImpl = fakeFetch(await routes(
    [/\/api\/Reader\/chapter-info\?/, await fixture("chapter-info.json")],
    [/\/api\/Reader\/progress$/, "", "POST"],
    [/\/api\/Reader\/mark-multiple-(un)?read$/, "", "POST"],
  ));
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  await call("setReadProgress", "11", "1011", 1, null, false);
  await call("setReadProgress", "11", "1011", 2, null, false);
  await call("setReadProgress", "11", "1011", null, null, true);
  await call("setReadProgress", "11", "1012", null, null, false);

  const progress = fetchImpl.calls.filter((c) => c.url.endsWith("/progress")).map((c) => JSON.parse(c.body));
  assert.deepEqual(progress[0], { volumeId: 100, chapterId: 1011, pageNum: 1, seriesId: 11, libraryId: 1, bookScrollId: null });
  assert.equal(progress[1].pageNum, 2);
  // Chapter info is asked for once.
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes("chapter-info")).length, 1);
  const marks = fetchImpl.calls.filter((c) => c.url.includes("mark-multiple"));
  assert.ok(marks[0].url.endsWith("mark-multiple-read"));
  assert.deepEqual(JSON.parse(marks[0].body), { seriesId: 11, volumeIds: [], chapterIds: [1011] });
  assert.ok(marks[1].url.endsWith("mark-multiple-unread"));
});

test("checking the server names who's signed in and the libraries", async () => {
  const fetchImpl = fakeFetch(await routes());
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  assert.equal(await call("checkServer"), "Connected as reader. 2 libraries.");
});

test("a refused key says so", async () => {
  const fetchImpl = fakeFetch([[/authenticate/, "", "POST", 401]]);
  const { call } = await loadSource(dir, { fetchImpl, settings: SETTINGS });
  await assert.rejects(call("search", "x", 1, {}), /API key/);
});
