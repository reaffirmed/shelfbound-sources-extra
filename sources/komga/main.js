// Komga (komga.org): a comics and manga server the person runs themselves.
//
//   search     GET   /api/v1/series?search=…&library_id=…&read_status=…&status=…&page=…&size=…&sort=…
//   lists      GET   /api/v1/books?read_status=IN_PROGRESS (keep reading), /api/v1/series/updated, /new
//   series     GET   /api/v1/series/<id>
//   books      GET   /api/v1/series/<id>/books?page=…&size=500&sort=metadata.numberSort,asc
//   pages      GET   /api/v1/books/<id>/pages; images at /api/v1/books/<id>/pages/<n>, counted from 1
//   progress   PATCH /api/v1/books/<id>/read-progress { page, completed }; DELETE marks it unread
//
// A series is a work and each of its books (a volume or a chapter) is a chapter. Every
// request carries the person's API key in X-API-Key (Komga 1.20 and later). The app adds
// the same header to covers and pages as it loads or downloads them, from the manifest's
// imageHeaders, so the key isn't in any link the app saves.
//
// The address and key come from the app's server settings: host.settings.get("url") (with
// its scheme and no trailing slash) and host.settings.get("apiKey").

const PAGE_SIZE = 24;
const BOOKS_PAGE = 500;
// Formats iOS draws itself; anything else is asked for as PNG.
const DRAWABLE = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/heic", "image/heif", "image/jxl", "image/tiff", "image/bmp"];

function base() {
  const url = host.settings.get("url");
  if (!url) throw new Error("Add your Komga server's address in this source's server settings.");
  return url;
}

function apiKey() {
  const key = host.settings.get("apiKey");
  if (!key) throw new Error("Add a Komga API key in this source's server settings.");
  return key;
}

function query(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

async function api(path, { method = "GET", body } = {}) {
  const url = base() + path;
  const headers = { "X-API-Key": apiKey(), Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await host.fetch({ url, method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 401 || res.status === 403) {
    throw new Error("Komga didn't accept the API key. Check it in this source's server settings.");
  }
  if (res.status === 404) throw new Error("Komga couldn't find that. It may have been removed from the server.");
  if (res.status < 200 || res.status >= 300) throw new Error(`Komga answered ${res.status}.`);
  return res.body ? JSON.parse(res.body) : null;
}

const one = (values) => (Array.isArray(values) ? values[0] : values) || undefined;

function formatOf(direction) {
  switch (direction) {
    case "LEFT_TO_RIGHT": return "comic";
    case "VERTICAL":
    case "WEBTOON": return "manhwa";
    case "RIGHT_TO_LEFT": return "manga";
    default: return undefined;
  }
}

function statusText(status) {
  switch (status) {
    case "ENDED": return "Completed";
    case "ONGOING": return "Ongoing";
    case "HIATUS": return "On hiatus";
    case "ABANDONED": return "Cancelled";
    default: return undefined;
  }
}

function unique(list) {
  const seen = new Set();
  return list.filter((x) => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase()));
}

/** Writers first; artists only when no writer is named. */
function authorsOf(series) {
  const people = series.booksMetadata?.authors ?? [];
  const writers = unique(people.filter((a) => ["writer", "author", "story"].includes(String(a.role).toLowerCase())).map((a) => a.name));
  return writers.length ? writers : unique(people.map((a) => a.name)).slice(0, 2);
}

const cover = (seriesID) => `${base()}/api/v1/series/${encodeURIComponent(seriesID)}/thumbnail`;

function escapeHTML(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function paragraphs(text) {
  if (!text) return undefined;
  return String(text).split(/\n{2,}/).map((p) => `<p>${escapeHTML(p.trim()).replace(/\n/g, "<br>")}</p>`).join("");
}

function summary(series) {
  const m = series.metadata ?? {};
  return {
    id: series.id,
    title: m.title || series.name,
    authors: authorsOf(series),
    coverURL: cover(series.id),
    blurb: m.summary || series.booksMetadata?.summary || undefined,
    format: formatOf(m.readingDirection),
    tags: unique([...(m.genres ?? []), ...(m.tags ?? [])]).slice(0, 12),
    chapterCount: series.booksCount === undefined ? undefined : String(series.booksCount),
    updatedAt: series.lastModified || undefined,
  };
}

function seriesPage(data) {
  return { results: (data?.content ?? []).filter((s) => !s.deleted).map(summary), hasMore: data ? !data.last : false };
}

// Book ID → media profile, from the chapter list, so opening a chapter needs no extra request.
const profiles = {};

globalThis.source = {
  async search(text, page, filters = {}) {
    const q = String(text ?? "").trim();
    const data = await api("/api/v1/series?" + query({
      search: q,
      library_id: one(filters.library),
      read_status: one(filters.read),
      status: one(filters.status),
      page: Math.max(0, page - 1),
      size: PAGE_SIZE,
      sort: one(filters.sort) || (q ? undefined : "metadata.titleSort,asc"),
    }));
    return seriesPage(data);
  },

  async getFilters() {
    let libraries = [];
    try {
      libraries = (await api("/api/v1/libraries")) ?? [];
    } catch (_) {
      // Shown without the library filter.
    }
    const filters = [];
    if (libraries.length > 1) {
      filters.push({
        id: "library", label: "Library", type: "select", default: [""],
        options: [{ id: "", label: "All libraries" }, ...libraries.map((l) => ({ id: l.id, label: l.name }))],
      });
    }
    filters.push(
      {
        id: "read", label: "Reading", type: "select", default: [""],
        options: [{ id: "", label: "Any" }, { id: "UNREAD", label: "Not started" }, { id: "IN_PROGRESS", label: "In progress" }, { id: "READ", label: "Read" }],
      },
      {
        id: "status", label: "Status", type: "select", default: [""],
        options: [{ id: "", label: "Any" }, { id: "ONGOING", label: "Ongoing" }, { id: "ENDED", label: "Completed" }, { id: "HIATUS", label: "On hiatus" }, { id: "ABANDONED", label: "Cancelled" }],
      },
      {
        id: "sort", label: "Sort", type: "select", default: [""],
        options: [
          { id: "", label: "Title" },
          { id: "createdDate,desc", label: "Recently added" },
          { id: "lastModifiedDate,desc", label: "Recently updated" },
          { id: "booksMetadata.releaseDate,desc", label: "Release date" },
          { id: "booksCount,desc", label: "Most books" },
        ],
      },
    );
    return filters;
  },

  async getListings() {
    return [
      { id: "reading", title: "Keep reading", subtitle: "Series you're part-way through" },
      { id: "updated", title: "Recently updated" },
      { id: "new", title: "Recently added" },
    ];
  },

  async getListing(id, page) {
    const paging = { page: Math.max(0, page - 1), size: PAGE_SIZE };
    if (id === "reading") {
      // Books in progress, newest read first, as their series.
      const data = await api("/api/v1/books?" + query({ ...paging, read_status: "IN_PROGRESS", sort: "readProgress.readDate,desc" }));
      const seen = new Set();
      const results = [];
      for (const book of data?.content ?? []) {
        if (seen.has(book.seriesId)) continue;
        seen.add(book.seriesId);
        results.push({ id: book.seriesId, title: book.seriesTitle || book.name, authors: [], coverURL: cover(book.seriesId) });
      }
      return { results, hasMore: data ? !data.last : false };
    }
    const path = id === "new" ? "/api/v1/series/new" : "/api/v1/series/updated";
    return seriesPage(await api(path + "?" + query(paging)));
  },

  async getWork(id) {
    const series = await api(`/api/v1/series/${encodeURIComponent(id)}`);
    const m = series.metadata ?? {};
    const bm = series.booksMetadata ?? {};
    const total = m.totalBookCount ? `${series.booksCount}/${m.totalBookCount}` : String(series.booksCount ?? "");
    return {
      id: series.id,
      title: m.title || series.name,
      authors: authorsOf(series),
      coverURL: cover(series.id),
      summaryHTML: paragraphs(m.summary || bm.summary),
      url: `${base()}/series/${series.id}`,
      format: formatOf(m.readingDirection),
      tags: unique([...(m.genres ?? []), ...(m.tags ?? [])]),
      categories: m.publisher ? [m.publisher] : undefined,
      language: m.language || undefined,
      chapterCount: total || undefined,
      status: statusText(m.status),
      publishedAt: bm.releaseDate || undefined,
      updatedAt: series.lastModified || undefined,
    };
  },

  async getChapters(id) {
    const books = [];
    for (let page = 0; page < 40; page++) {
      const data = await api(`/api/v1/series/${encodeURIComponent(id)}/books?` + query({ page, size: BOOKS_PAGE, sort: "metadata.numberSort,asc" }));
      books.push(...(data?.content ?? []));
      if (!data || data.last || !(data.content ?? []).length) break;
    }
    return books.filter((b) => !b.deleted).map((book) => {
      const m = book.metadata ?? {};
      profiles[book.id] = book.media?.mediaProfile;
      const progress = book.readProgress;
      const number = Number(m.numberSort ?? m.number);
      const chapter = {
        id: book.id,
        title: m.title || book.name,
        number: Number.isFinite(number) ? number : undefined,
        publishedAt: m.releaseDate || book.created || undefined,
        read: Boolean(progress?.completed),
      };
      // Komga counts pages from 1; the app from 0.
      if (progress && !progress.completed && progress.page > 1) chapter.lastPage = progress.page - 1;
      return chapter;
    });
  },

  async getChapterContent(workID, chapterID) {
    const id = encodeURIComponent(chapterID);
    let profile = profiles[chapterID];
    if (!profile) {
      const book = await api(`/api/v1/books/${id}`);
      profile = profiles[chapterID] = book.media?.mediaProfile;
    }
    // EPUB books have no page images: Komga's own reader opens them.
    if (profile === "EPUB") return { type: "link", url: `${base()}/book/${id}` };
    const pages = (await api(`/api/v1/books/${id}/pages`)) ?? [];
    // No key here: the app adds it to each page from the manifest's imageHeaders.
    return {
      type: "images",
      pages: pages.map((p) => `${base()}/api/v1/books/${id}/pages/${p.number}` + (DRAWABLE.includes(String(p.mediaType).toLowerCase()) ? "" : "?convert=png")),
    };
  },

  /** `page` counts from 0, or is null when the whole book is marked read or unread. */
  async setReadProgress(workID, chapterID, page, pageCount, read) {
    const path = `/api/v1/books/${encodeURIComponent(chapterID)}/read-progress`;
    if (read) {
      await api(path, { method: "PATCH", body: { completed: true } });
    } else if (page === null || page === undefined) {
      await api(path, { method: "DELETE" });
    } else {
      await api(path, { method: "PATCH", body: { page: page + 1, completed: false } });
    }
    return null;
  },

  async checkServer() {
    const libraries = (await api("/api/v1/libraries")) ?? [];
    let who = "";
    try {
      const me = await api("/api/v2/users/me");
      if (me?.email) who = ` as ${me.email}`;
    } catch (_) {
      // Older servers: the library count is enough.
    }
    const count = libraries.length === 1 ? "1 library" : `${libraries.length} libraries`;
    return `Connected${who}. ${count}.`;
  },

  async idFromURL(url) {
    const match = /\/series\/([A-Za-z0-9]+)/.exec(String(url));
    return match ? match[1] : null;
  },
};
