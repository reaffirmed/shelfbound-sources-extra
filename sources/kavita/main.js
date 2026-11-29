// Kavita (kavitareader.com): a manga, comics and books server the person runs themselves.
//
//   sign in    POST /api/Plugin/authenticate?apiKey=…&pluginName=Shelfbound   → { username, token }
//   search     GET  /api/Search/search?queryString=…                           → { series: [...] }
//   browse     POST /api/Series/all-v2?PageNumber=…&PageSize=…  (a FilterV2 body; paging in the Pagination header)
//   lists      POST /api/Series/on-deck, /api/Series/recently-updated-series, /api/Series/recently-added-v2
//   series     GET  /api/Series/<id>, /api/Series/metadata?seriesId=…, /api/Series/volumes?seriesId=…
//   chapter    GET  /api/Reader/chapter-info?chapterId=…; images at /api/Reader/image?chapterId=…&page=… (&apiKey=…)
//   progress   POST /api/Reader/progress { volumeId, chapterId, pageNum, seriesId, libraryId },
//              POST /api/Reader/mark-multiple-read and mark-multiple-unread { seriesId, chapterIds }
//
// A series is a work and each Kavita chapter (or a volume with no chapters of its own, or a
// special) is a chapter. The API key is traded for a token, kept until the server refuses
// it. Covers and pages get the key from the manifest's imageQuery, which the app adds as it
// loads or downloads them, so the key isn't in any link the app saves.
//
// The address and key come from the app's server settings: host.settings.get("url") (with
// its scheme and no trailing slash) and host.settings.get("apiKey").

const PAGE_SIZE = 24;
// Kavita 0.8 files chapters without a volume under this volume number, and specials
// under SPECIAL_VOLUME; a chapter numbered NO_CHAPTER is a whole volume. Kavita 0.7 used 0
// for both.
const LOOSE_VOLUME = -100000;
const SPECIAL_VOLUME = 100000;
const NO_CHAPTER = -100000;
// Kavita's filter fields and comparisons (FilterField, FilterComparison).
const FIELD = { publicationStatus: 2, libraries: 19, readProgress: 20 };
const COMPARE = { equal: 0, greaterThan: 1, lessThan: 3, contains: 5 };
const SORT = { name: 1, added: 2, lastChapterAdded: 4, releaseYear: 6 };
// Library types: 0 manga, 1 comic, 2 book, 3 images, 4 light novel, 5 Comic Vine comics.
const FORMAT_BY_LIBRARY = { 0: "manga", 1: "comic", 3: "manga", 5: "comic" };
const STATUS = { 0: "Ongoing", 1: "On hiatus", 2: "Completed", 3: "Cancelled", 4: "Ended" };
const EPUB = 3;

let token = null;
let username = null;
let libraries = null;
// Filled in from chapter lists and chapter info, for progress updates.
const chapterInfo = {};

function base() {
  const url = host.settings.get("url");
  if (!url) throw new Error("Add your Kavita server's address in this source's server settings.");
  return url;
}

function apiKey() {
  const key = host.settings.get("apiKey");
  if (!key) throw new Error("Add your Kavita API key in this source's server settings.");
  return key;
}

function query(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

function parse(body) {
  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch (_) {
    return body;
  }
}

async function authenticate() {
  const res = await host.fetch({
    url: `${base()}/api/Plugin/authenticate?` + query({ apiKey: apiKey(), pluginName: "Shelfbound" }),
    method: "POST",
    headers: { Accept: "application/json" },
  });
  if (res.status === 401 || res.status === 403 || res.status === 400) {
    throw new Error("Kavita didn't accept the API key. Check it in this source's server settings.");
  }
  if (res.status < 200 || res.status >= 300) throw new Error(`Kavita answered ${res.status} when signing in.`);
  const user = parse(res.body);
  if (!user?.token) throw new Error("Kavita didn't send a sign-in token back.");
  token = user.token;
  username = user.username ?? null;
}

/** A request with the sign-in token. Signs in again once if the token has expired. */
async function call(path, { method = "GET", body } = {}) {
  for (let attempt = 0; ; attempt++) {
    if (!token) await authenticate();
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await host.fetch({ url: base() + path, method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (res.status === 401 && attempt === 0) {
      token = null;
      continue;
    }
    if (res.status === 401 || res.status === 403) throw new Error("Kavita refused the request. Check the API key in this source's server settings.");
    if (res.status === 404) throw new Error("Kavita couldn't find that. It may have been removed from the server.");
    if (res.status < 200 || res.status >= 300) throw new Error(`Kavita answered ${res.status}.`);
    return res;
  }
}

async function api(path, options) {
  return parse((await call(path, options)).body);
}

async function libraryList() {
  if (libraries) return libraries;
  let list;
  try {
    list = await api("/api/Library/libraries");
  } catch (_) {
    list = await api("/api/Library"); // Kavita before 0.8
  }
  libraries = Array.isArray(list) ? list : [];
  return libraries;
}

async function formatFor(libraryID) {
  try {
    const library = (await libraryList()).find((l) => l.id === libraryID);
    return library ? FORMAT_BY_LIBRARY[library.type] : undefined;
  } catch (_) {
    return undefined;
  }
}

const one = (values) => (Array.isArray(values) ? values[0] : values) || undefined;
const cover = (seriesID) => `${base()}/api/Image/series-cover?seriesId=${encodeURIComponent(seriesID)}`;
const names = (list) => (list ?? []).map((x) => x?.name ?? x?.title ?? x).filter((x) => typeof x === "string" && x);

function escapeHTML(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Kavita summaries are plain text, sometimes with a little HTML from ComicInfo. */
function summaryHTML(text) {
  if (!text) return undefined;
  if (/<\/?(p|br|i|b|em|strong)\b/i.test(text)) return String(text);
  return String(text).split(/\n{2,}/).map((p) => `<p>${escapeHTML(p.trim()).replace(/\n/g, "<br>")}</p>`).join("");
}

function seriesSummary(series, format) {
  return {
    id: String(series.id ?? series.seriesId),
    title: series.localizedName || series.name || series.seriesName || series.originalName,
    authors: [],
    coverURL: cover(series.id ?? series.seriesId),
    format,
    updatedAt: series.lastChapterAddedUtc || series.lastChapterAdded || undefined,
  };
}

async function summaries(list) {
  const out = [];
  for (const series of list ?? []) out.push(seriesSummary(series, await formatFor(series.libraryId)));
  return out;
}

function filterBody(filters, extra = []) {
  const statements = [...extra];
  const library = one(filters.library);
  if (library) statements.push({ comparison: COMPARE.contains, field: FIELD.libraries, value: library });
  const status = one(filters.status);
  if (status) statements.push({ comparison: COMPARE.contains, field: FIELD.publicationStatus, value: status });
  switch (one(filters.read)) {
    case "unread": statements.push({ comparison: COMPARE.equal, field: FIELD.readProgress, value: "0" }); break;
    case "reading":
      statements.push({ comparison: COMPARE.greaterThan, field: FIELD.readProgress, value: "0" });
      statements.push({ comparison: COMPARE.lessThan, field: FIELD.readProgress, value: "100" });
      break;
    case "read": statements.push({ comparison: COMPARE.equal, field: FIELD.readProgress, value: "100" }); break;
    default: break;
  }
  const [field, direction] = String(one(filters.sort) || "1,asc").split(",");
  return {
    id: 0, name: null, statements, combination: 1, limitTo: 0,
    sortOptions: { sortField: Number(field) || SORT.name, isAscending: direction !== "desc" },
  };
}

/** Whether the Pagination header says there are more pages. */
function morePages(res, count) {
  const paging = parse(res.headers?.pagination ?? res.headers?.Pagination);
  if (paging && typeof paging === "object" && paging.totalPages !== undefined) return paging.currentPage < paging.totalPages;
  return count >= PAGE_SIZE;
}

async function browse(path, page, body) {
  const res = await call(`${path}?` + query({ PageNumber: Math.max(1, page), PageSize: PAGE_SIZE }), { method: "POST", body });
  const list = parse(res.body) ?? [];
  return { results: await summaries(list), hasMore: morePages(res, list.length) };
}

function numberOf(item) {
  const n = item.minNumber ?? item.number;
  const value = typeof n === "number" ? n : parseFloat(n);
  return Number.isFinite(value) ? value : undefined;
}

function volumeLabel(volume) {
  const n = numberOf(volume);
  return volume.name && !/^-?\d+(\.\d+)?$/.test(volume.name) ? volume.name : String(n ?? volume.name ?? "");
}

/** Volumes in order, then chapters outside any volume, then specials, as Kavita lists them. */
function chaptersFrom(volumes, seriesID) {
  const isLoose = (v) => numberOf(v) === LOOSE_VOLUME || numberOf(v) === 0;
  const isSpecials = (v) => numberOf(v) === SPECIAL_VOLUME;
  const byNumber = (a, b) => (numberOf(a) ?? 0) - (numberOf(b) ?? 0);
  const real = volumes.filter((v) => !isLoose(v) && !isSpecials(v)).sort(byNumber);
  const loose = volumes.filter(isLoose);
  const specials = volumes.filter(isSpecials);

  const out = [];
  let allNumbered = true;
  const add = (chapter, volume, title, number) => {
    chapterInfo[chapter.id] = { seriesID, volumeID: volume.id, pages: chapter.pages };
    if (number === undefined) allNumbered = false;
    const item = {
      id: String(chapter.id),
      title,
      number,
      publishedAt: chapter.releaseDate && !String(chapter.releaseDate).startsWith("0001") ? chapter.releaseDate : chapter.created || undefined,
      read: chapter.pages > 0 && chapter.pagesRead >= chapter.pages,
    };
    if (chapter.pagesRead > 0 && chapter.pagesRead < chapter.pages) item.lastPage = chapter.pagesRead;
    out.push(item);
  };
  const named = (text, chapter) => (chapter.titleName ? `${text}: ${chapter.titleName}` : text);

  for (const volume of real) {
    const label = volumeLabel(volume);
    for (const chapter of [...(volume.chapters ?? [])].sort(byNumber)) {
      const n = numberOf(chapter);
      if (chapter.isSpecial) {
        add(chapter, volume, chapter.titleName || chapter.title || `Volume ${label} special`, undefined);
      } else if (n === NO_CHAPTER || n === undefined || (n === 0 && String(chapter.range ?? chapter.number) === "0")) {
        add(chapter, volume, named(`Volume ${label}`, chapter), undefined);
      } else {
        add(chapter, volume, named(`Vol. ${label} Ch. ${chapter.range ?? n}`, chapter), n);
      }
    }
  }
  for (const volume of loose) {
    for (const chapter of [...(volume.chapters ?? [])].sort(byNumber)) {
      if (chapter.isSpecial) {
        add(chapter, volume, chapter.titleName || chapter.title || "Special", undefined);
      } else {
        add(chapter, volume, named(`Chapter ${chapter.range ?? numberOf(chapter)}`, chapter), numberOf(chapter));
      }
    }
  }
  for (const volume of specials) {
    for (const chapter of volume.chapters ?? []) add(chapter, volume, chapter.titleName || chapter.title || chapter.range || "Special", undefined);
  }
  // Numbers only when every chapter has one, so the app can't sort volumes among chapters.
  if (!allNumbered) for (const item of out) delete item.number;
  return out;
}

async function info(chapterID) {
  const known = chapterInfo[chapterID];
  if (known?.libraryID !== undefined && known.pages !== undefined) return known;
  const found = await api(`/api/Reader/chapter-info?` + query({ chapterId: chapterID }));
  const entry = {
    seriesID: found.seriesId ?? known?.seriesID,
    volumeID: found.volumeId ?? known?.volumeID,
    libraryID: found.libraryId,
    pages: found.pages ?? known?.pages,
    format: found.seriesFormat,
  };
  chapterInfo[chapterID] = entry;
  return entry;
}

globalThis.source = {
  async search(text, page, filters = {}) {
    const q = String(text ?? "").trim();
    if (q) {
      // Kavita's search isn't paged and matches other names too; filters apply to browsing.
      if (page > 1) return { results: [], hasMore: false };
      const found = await api("/api/Search/search?" + query({ queryString: q, includeChapterAndFiles: false }));
      const library = Number(one(filters.library));
      const series = (found?.series ?? []).filter((s) => !library || s.libraryId === library);
      return { results: await summaries(series.map((s) => ({ ...s, id: s.seriesId }))), hasMore: false };
    }
    return browse("/api/Series/all-v2", page, filterBody(filters));
  },

  async getFilters() {
    let list = [];
    try {
      list = await libraryList();
    } catch (_) {
      // Shown without the library filter.
    }
    const filters = [];
    if (list.length > 1) {
      filters.push({
        id: "library", label: "Library", type: "select", default: [""],
        options: [{ id: "", label: "All libraries" }, ...list.map((l) => ({ id: String(l.id), label: l.name }))],
      });
    }
    filters.push(
      {
        id: "read", label: "Reading", type: "select", default: [""],
        options: [{ id: "", label: "Any" }, { id: "unread", label: "Not started" }, { id: "reading", label: "In progress" }, { id: "read", label: "Read" }],
      },
      {
        id: "status", label: "Status", type: "select", default: [""],
        options: [{ id: "", label: "Any" }, ...Object.entries(STATUS).map(([id, label]) => ({ id, label }))],
      },
      {
        id: "sort", label: "Sort", type: "select", default: [""],
        options: [
          { id: "", label: "Name" },
          { id: `${SORT.added},desc`, label: "Recently added" },
          { id: `${SORT.lastChapterAdded},desc`, label: "Latest chapter added" },
          { id: `${SORT.releaseYear},desc`, label: "Release year" },
        ],
      },
    );
    return filters;
  },

  async getListings() {
    return [
      { id: "reading", title: "Keep reading", subtitle: "On deck" },
      { id: "updated", title: "Recently updated" },
      { id: "new", title: "Recently added" },
    ];
  },

  async getListing(id, page) {
    if (id === "reading") {
      const res = await call(`/api/Series/on-deck?` + query({ PageNumber: Math.max(1, page), PageSize: PAGE_SIZE, libraryId: 0 }), { method: "POST" });
      const list = parse(res.body) ?? [];
      return { results: await summaries(list), hasMore: morePages(res, list.length) };
    }
    if (id === "updated") {
      if (page > 1) return { results: [], hasMore: false };
      const items = (await api("/api/Series/recently-updated-series", { method: "POST" })) ?? [];
      const seen = new Set();
      const series = items.filter((item) => !seen.has(item.seriesId) && seen.add(item.seriesId)).map((item) => ({ ...item, id: item.seriesId }));
      return { results: await summaries(series), hasMore: false };
    }
    return browse("/api/Series/recently-added-v2", page, filterBody({ sort: [`${SORT.added},desc`] }));
  },

  async getWork(id) {
    const series = await api(`/api/Series/${encodeURIComponent(id)}`);
    let meta = {};
    try {
      meta = (await api("/api/Series/metadata?" + query({ seriesId: id }))) ?? {};
    } catch (_) {
      // The series page still opens without its metadata.
    }
    const total = meta.totalCount > 0 ? `${meta.maxCount ?? 0}/${meta.totalCount}` : undefined;
    return {
      id: String(series.id),
      title: series.localizedName || series.name,
      authors: names(meta.writers),
      coverURL: cover(series.id),
      summaryHTML: summaryHTML(meta.summary),
      url: `${base()}/library/${series.libraryId}/series/${series.id}`,
      format: await formatFor(series.libraryId),
      tags: [...names(meta.genres), ...names(meta.tags)],
      categories: names(meta.publishers).slice(0, 2),
      language: meta.language || undefined,
      chapterCount: total,
      status: STATUS[meta.publicationStatus],
      publishedAt: meta.releaseYear > 0 ? `${meta.releaseYear}-01-01` : undefined,
      updatedAt: series.lastChapterAddedUtc || series.lastChapterAdded || undefined,
      originalLanguage: undefined,
    };
  },

  async getChapters(id) {
    const volumes = (await api("/api/Series/volumes?" + query({ seriesId: id }))) ?? [];
    return chaptersFrom(volumes, Number(id));
  },

  async getChapterContent(workID, chapterID) {
    const chapter = await info(chapterID);
    if (chapter.format === EPUB) {
      // EPUB chapters have no page images: Kavita's own reader opens them.
      return { type: "link", url: `${base()}/library/${chapter.libraryID}/series/${chapter.seriesID ?? workID}/book/${chapterID}` };
    }
    // No key here: the app adds apiKey to each page from the manifest's imageQuery.
    const pages = [];
    for (let page = 0; page < (chapter.pages ?? 0); page++) {
      pages.push(`${base()}/api/Reader/image?` + query({ chapterId: chapterID, page, extractPdf: true }));
    }
    return { type: "images", pages };
  },

  /** `page` counts from 0, or is null when the whole chapter is marked read or unread. */
  async setReadProgress(workID, chapterID, page, pageCount, read) {
    if (page === null || page === undefined) {
      await api(read ? "/api/Reader/mark-multiple-read" : "/api/Reader/mark-multiple-unread", {
        method: "POST",
        body: { seriesId: Number(workID), volumeIds: [], chapterIds: [Number(chapterID)] },
      });
      return null;
    }
    const chapter = await info(chapterID);
    await api("/api/Reader/progress", {
      method: "POST",
      body: {
        volumeId: chapter.volumeID, chapterId: Number(chapterID), pageNum: read ? chapter.pages ?? page : page,
        seriesId: chapter.seriesID ?? Number(workID), libraryId: chapter.libraryID, bookScrollId: null,
      },
    });
    return null;
  },

  async checkServer() {
    token = null;
    await authenticate();
    libraries = null;
    const list = await libraryList();
    const count = list.length === 1 ? "1 library" : `${list.length} libraries`;
    return `Connected${username ? ` as ${username}` : ""}. ${count}.`;
  },

  async idFromURL(url) {
    const match = /\/series\/(\d+)/.exec(String(url));
    return match ? match[1] : null;
  },
};
