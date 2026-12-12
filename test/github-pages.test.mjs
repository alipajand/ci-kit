// The Link-following paginator in src/github.mjs (`listAll`, `followPath`, `nextLink`): every
// page is followed to the one without a `next` link, and an incomplete listing is never a short
// one (R15, #113: "Never interpret an incomplete listing as an empty listing").

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { PAGE_LIMITS, apiPage, followPath, listAll, nextLink } from "../src/github.mjs";

const API = "https://api.github.com";
// The fixtures are api.github.com's: a GITHUB_API_URL the suite inherits must not change them.
let inherited;
before(() => {
  inherited = process.env.GITHUB_API_URL;
  delete process.env.GITHUB_API_URL;
});
after(() => {
  if (inherited === undefined) delete process.env.GITHUB_API_URL;
  else process.env.GITHUB_API_URL = inherited;
});
const R = "/repos/acme/app";

/** A paged endpoint: `pages` maps a requested path to `{ body, next }`. Records what was asked. */
function server(pages) {
  const asked = [];
  return {
    asked,
    get: async (path) => {
      asked.push(path);
      if (!Object.hasOwn(pages, path)) throw Object.assign(new Error("HTTP 404"), { status: 404 });
      const page = pages[path];
      if (page instanceof Error) throw page;
      return page;
    },
  };
}

describe("nextLink", () => {
  it("reads the one rel=next link of a header", () => {
    assert.equal(
      nextLink(`<${API}/repositories/7/activity?per_page=100&after=abc>; rel="next", <${API}/x?page=9>; rel="last"`),
      `${API}/repositories/7/activity?per_page=100&after=abc`
    );
    assert.equal(nextLink(`<${API}/a?page=1>; rel="prev first"`), null);
  });

  it("has none only for a missing header or one whose links aren't next", () => {
    assert.equal(nextLink(null), null);
    assert.equal(nextLink(undefined), null);
    assert.equal(nextLink(""), null);
    assert.equal(nextLink(`<${API}/a?page=1>; rel="prev"`), null);
  });

  it("reads rel as a token, in any case, and after other parameters (RFC 8288)", () => {
    assert.equal(nextLink(`<${API}/a?page=2>; rel=next`), `${API}/a?page=2`);
    assert.equal(nextLink(`<${API}/a?page=2>; type="x"; rel="next"`), `${API}/a?page=2`);
    assert.equal(nextLink(`<${API}/a?page=2>; REL="Next last"`), `${API}/a?page=2`);
  });

  // #113 review: each of these used to read as "no next page", so a partial listing ended complete.
  it("is false, never null, for a header it can't read: oversized, ambiguous or malformed", () => {
    assert.equal(nextLink(`<${API}/a?page=2>; rel="next", <${API}/a?page=3>; rel="next"`), false);
    assert.equal(nextLink(`<${"a".repeat(9000)}>; rel="next"`), false);
    assert.equal(nextLink(`<${API}/a?page=2>; rel="next"; rel="last"`), false);
    assert.equal(nextLink(`${API}/a?page=2; rel="next"`), false);
    assert.equal(nextLink(`<${API}/a?page=2>; rel="next" junk`), false);
    assert.equal(nextLink(42), false);
  });

  it("makes listAll report a listing whose header can't be read as incomplete", async () => {
    for (const header of [
      `<${API}/repos/acme/app/x?per_page=100&page=2>; rel="next", <${API}/repos/acme/app/x?per_page=100&page=3>; rel="next"`,
      `<${"a".repeat(9000)}>; rel="next"`,
      `garbage`,
    ]) {
      const result = await listAll(`${R}/x`, { get: async () => ({ body: [{ id: 1 }], next: nextLink(header) }) });
      assert.deepEqual([result.complete, result.reason], [false, "malformed-page"], header.slice(0, 60));
    }
  });
});

describe("followPath", () => {
  const path = `${R}/activity?ref=refs%2Fheads%2Fmain`;

  it("rebuilds the request's own path with the link's position, by name or by the repository's id", () => {
    assert.equal(
      followPath(path, `${API}/repositories/7/activity?ref=refs%2Fheads%2Fmain&per_page=100&after=Y3Vy%3D%3D`, {
        repositoryId: 7,
      }),
      `${path}&per_page=100&after=Y3Vy%3D%3D`
    );
    assert.equal(
      followPath(`${R}/issues/3/timeline`, `${API}/repos/ACME/App/issues/3/timeline?per_page=100&page=2`),
      `${R}/issues/3/timeline?per_page=100&page=2`
    );
  });

  it("refuses a link to another repository, path, origin or filter", () => {
    const refused = [
      `${API}/repositories/8/activity?ref=refs%2Fheads%2Fmain&per_page=100&after=x`,
      `${API}/repos/acme/other/activity?ref=refs%2Fheads%2Fmain&per_page=100&after=x`,
      `${API}/repos/acme/app/events?ref=refs%2Fheads%2Fmain&per_page=100&after=x`,
      `https://evil.example/repos/acme/app/activity?ref=refs%2Fheads%2Fmain&per_page=100&after=x`,
      `http://api.github.com/repos/acme/app/activity?ref=refs%2Fheads%2Fmain&per_page=100&after=x`,
      `https://user:pw@api.github.com/repos/acme/app/activity?ref=refs%2Fheads%2Fmain&per_page=100&after=x`,
      `${API}/repos/acme/app/activity?ref=refs%2Fheads%2Fother&per_page=100&after=x`,
      `${API}/repos/acme/app/activity?per_page=100&after=x`,
      `${API}/repos/acme/app/activity?ref=refs%2Fheads%2Fmain&actor=x&per_page=100&after=x`,
      `${API}/repos/acme/app/activity?ref=refs%2Fheads%2Fmain&per_page=100&after=x&before=y`,
      `${API}/repos/acme/app/activity?ref=refs%2Fheads%2Fmain&per_page=100&after=x&after=y`,
      `${API}/repos/acme/app/activity?ref=refs%2Fheads%2Fmain&per_page=50&after=x`,
      `${API}/repos/acme/app/activity?ref=refs%2Fheads%2Fmain&after=x`,
      `${API}/repos/acme/app/activity?ref=refs%2Fheads%2Fmain&per_page=100`,
      `${API}/repos/acme/app/activity?ref=refs%2Fheads%2Fmain&per_page=100&page=0`,
      `${API}/repos/acme/app/activity?ref=refs%2Fheads%2Fmain&per_page=100&after=${"x".repeat(PAGE_LIMITS.cursor + 1)}`,
      `${API}/repos/acme/app/activity?ref=refs%2Fheads%2Fmain&per_page=100&after=x#frag`,
      "not a url",
    ];
    for (const next of refused) {
      assert.equal(followPath(path, next, { repositoryId: 7 }), null, next);
    }
    // Without the repository's id, a link by id can't be bound.
    assert.equal(followPath(path, `${API}/repositories/7/activity?ref=refs%2Fheads%2Fmain&per_page=100&after=x`), null);
  });

  it("re-encodes a cursor, so nothing of the link but its value reaches a request", () => {
    const next = followPath(`${R}/activity`, `${API}/repos/acme/app/activity?per_page=100&after=a%2F..%2Fb+c`);
    assert.equal(next, `${R}/activity?per_page=100&after=a%2F..%2Fb%20c`);
  });
});

describe("followPath and listAll: the independent review (#122)", () => {
  it("compares decoded filter pairs, so one filter holding `&` isn't two", () => {
    const path = `${R}/activity?ref=main&actor=1`;
    assert.equal(followPath(path, `${API}/repos/acme/app/activity?actor=1%26ref%3Dmain&per_page=100&after=x`), null);
    // The same filters in another order still pass.
    assert.equal(
      followPath(path, `${API}/repos/acme/app/activity?actor=1&ref=main&per_page=100&after=x`),
      `${path}&per_page=100&after=x`
    );
  });

  it("answers a page longer than the size asked for as malformed, keeping what came before", async () => {
    const { get } = server({
      [`${R}/activity?per_page=100`]: { body: [1], next: `${API}/repos/acme/app/activity?per_page=100&after=c1` },
      [`${R}/activity?per_page=100&after=c1`]: { body: new Array(150_000).fill(null), next: null },
    });
    assert.deepEqual(await listAll(`${R}/activity`, { get }), {
      items: [1],
      complete: false,
      pages: 2,
      reason: "malformed-page",
    });
  });
});

describe("listAll", () => {
  it("follows every next link to the page without one", async () => {
    const { get, asked } = server({
      [`${R}/activity?per_page=100`]: { body: [1, 2], next: `${API}/repositories/7/activity?per_page=100&after=c1` },
      [`${R}/activity?per_page=100&after=c1`]: {
        body: [3],
        next: `${API}/repositories/7/activity?per_page=100&after=c2`,
      },
      [`${R}/activity?per_page=100&after=c2`]: { body: [], next: null },
    });
    assert.deepEqual(await listAll(`${R}/activity`, { get, repositoryId: 7 }), {
      items: [1, 2, 3],
      complete: true,
      pages: 3,
    });
    assert.equal(asked.length, 3);
  });

  it("reads an object answer's list by key", async () => {
    const { get } = server({ [`${R}/x?a=1&per_page=100`]: { body: { total_count: 1, runs: [9] }, next: null } });
    assert.deepEqual(await listAll(`${R}/x?a=1`, { get, key: "runs" }), { items: [9], complete: true, pages: 1 });
  });

  it("is incomplete, never short, at the page cap", async () => {
    const pages = {};
    for (let page = 1; page <= 3; page++) {
      const at = page === 1 ? `${R}/x?per_page=100` : `${R}/x?per_page=100&page=${page}`;
      pages[at] = { body: [page], next: `${API}${R}/x?per_page=100&page=${page + 1}` };
    }
    const result = await listAll(`${R}/x`, { get: server(pages).get, maxPages: 3 });
    assert.deepEqual(result, { items: [1, 2, 3], complete: false, pages: 3, reason: "cap" });
  });

  it("is incomplete on a failed page, keeping its status", async () => {
    const { get } = server({
      [`${R}/x?per_page=100`]: { body: [1], next: `${API}${R}/x?per_page=100&page=2` },
      [`${R}/x?per_page=100&page=2`]: Object.assign(new Error("HTTP 502"), { status: 502 }),
    });
    assert.deepEqual(await listAll(`${R}/x`, { get }), {
      items: [1],
      complete: false,
      pages: 1,
      reason: "read-failed",
      status: 502,
    });
    const network = await listAll(`${R}/x`, { get: async () => Promise.reject(new Error("reset")) });
    assert.deepEqual(network, { items: [], complete: false, pages: 0, reason: "read-failed", status: null });
  });

  it("is incomplete on a malformed page, an unexpected link or a repeated page", async () => {
    const malformed = await listAll(`${R}/x`, { get: async () => ({ body: { not: "a list" }, next: null }) });
    assert.equal(malformed.reason, "malformed-page");
    const badNext = await listAll(`${R}/x`, { get: async () => ({ body: [], next: 42 }) });
    assert.equal(badNext.reason, "malformed-page");
    const elsewhere = await listAll(`${R}/x`, {
      get: async () => ({ body: [1], next: `${API}/repos/acme/other/x?per_page=100&page=2` }),
    });
    assert.deepEqual(elsewhere, { items: [1], complete: false, pages: 1, reason: "unexpected-link" });
    const loop = server({
      [`${R}/x?per_page=100`]: { body: [1], next: `${API}${R}/x?per_page=100&page=2` },
      [`${R}/x?per_page=100&page=2`]: { body: [2], next: `${API}${R}/x?per_page=100&page=2` },
    });
    assert.deepEqual(await listAll(`${R}/x`, { get: loop.get }), {
      items: [1, 2],
      complete: false,
      pages: 2,
      reason: "repeated-page",
    });
  });
});

describe("apiPage", () => {
  it("gives the answer with its next link, through the same path gate as every read", async () => {
    const realFetch = globalThis.fetch;
    const asked = [];
    globalThis.fetch = async (url) => {
      asked.push(String(url));
      return new Response("[1]", {
        status: 200,
        headers: { link: `<${API}/repositories/7/activity?per_page=100&after=c1>; rel="next"` },
      });
    };
    try {
      assert.deepEqual(await apiPage(`${R}/activity?per_page=100`, "t"), {
        body: [1],
        next: `${API}/repositories/7/activity?per_page=100&after=c1`,
      });
      await assert.rejects(apiPage("/repositories/7/activity", "t"), /unexpected API path/);
      assert.deepEqual(asked, [`${API}${R}/activity?per_page=100`]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
