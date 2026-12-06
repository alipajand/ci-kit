// R15 (#28): records, against the real API, the reads `ci-kit agent authorize` makes: each request's path
// and status, and for GET /user only the field names and the types of `id` and `type`. The App
// mapping reads (GET /apps/{slug}, GET /users/{slug}[bot]) are recorded for GitHub's own public
// `github-actions` App: their status, field names, the types of `id` and the bot's `type`.
const root = new URL("..", import.meta.url).href.replace(/\/$/, "");
const { api, apiApp, apiBotUser, apiUser } = await import(`${root}/src/github.mjs`);
const { apiContextReader, actorOf, appMappingOf, protectionOf, baseOf } = await import(`${root}/src/agent/context.mjs`);
const { apiGrantsReader, loadGrants } = await import(`${root}/src/agent/grants.mjs`);
const token = process.env.GITHUB_TOKEN;
const repository = "alipajand/ci-kit";
const requests = [];
const get = async (path, t) => {
  try {
    const body = await api(path, t);
    requests.push({ method: "GET", path: path.replace(/[0-9a-f]{40}/g, "<commit>"), status: 200 });
    return body;
  } catch (error) {
    requests.push({ method: "GET", path: path.replace(/[0-9a-f]{40}/g, "<commit>"), status: error.status ?? null });
    throw error;
  }
};
let userShape;
const user = async () => {
  try {
    const body = await apiUser(token);
    userShape = {
      status: 200,
      fields: Object.keys(body).sort(),
      id: { type: typeof body.id, safeInteger: Number.isSafeInteger(body.id), positive: body.id > 0 },
      type: body.type,
    };
    requests.push({ method: "GET", path: "/user", status: 200 });
    return body;
  } catch (error) {
    requests.push({ method: "GET", path: "/user", status: error.status ?? null });
    throw error;
  }
};
const shapes = {};
const shaped = (name, path, read) => async (slug) => {
  try {
    const body = await read(slug, token);
    shapes[name] = {
      status: 200,
      fields: Object.keys(body).sort(),
      id: { type: typeof body.id, safeInteger: Number.isSafeInteger(body.id), positive: body.id > 0 },
      ...(name === "botUser" ? { type: body.type } : {}),
    };
    requests.push({ method: "GET", path: path(slug), status: 200 });
    return body;
  } catch (error) {
    requests.push({ method: "GET", path: path(slug), status: error.status ?? null });
    throw error;
  }
};
const reader = apiContextReader({
  token,
  get,
  user,
  app: shaped("app", (slug) => `/apps/${slug}`, apiApp),
  botUser: shaped("botUser", (slug) => `/users/${slug}[bot]`, apiBotUser),
});
const loaded = await loadGrants({
  repository,
  trust: { kind: "default-branch" },
  reader: apiGrantsReader({ token, get }),
});
const actor = await actorOf(reader);
const base = await baseOf(reader, repository, loaded.source?.commit, ".github/ci-kit.json");
// The change's base must be in the history of the tip: the tip itself, its parent, and a commit
// that isn't (the tip, compared against its parent).
const tip = loaded.source?.commit;
const parent = (await get(`/repos/${repository}/commits/${tip}`, token))?.parents?.[0]?.sha;
const ancestry = {
  tip: await reader.ancestor(repository, tip, tip),
  parent: await reader.ancestor(repository, parent, tip),
  descendant: await reader.ancestor(repository, tip, parent),
};
const existing = await protectionOf(reader, repository, "main");
const fresh = await protectionOf(reader, repository, "agent/evidence/never-created");
// GitHub's own App, public: its id and its bot account's, read as an App entry's mapping is.
const app = await reader.app("github-actions");
const bot = await reader.botUser("github-actions");
const mapping = await appMappingOf(reader, {
  appSlug: "github-actions",
  appId: app.id,
  botUserId: bot.id,
});
console.log(
  JSON.stringify(
    {
      recorded: new Date().toISOString().slice(0, 10),
      repository,
      tokenKind: "a user token (gh auth token)",
      grants: { status: loaded.status, via: loaded.source?.via },
      identity: { accepted: actor.actor !== null, actorType: actor.actor?.type ?? null, user: userShape },
      base: base.unknown
        ? { unknown: base.unknown }
        : {
            workflows: base.workflows.length,
            configPath: base.configPath,
            configUnknown: base.configUnknown ?? null,
            config: base.config !== null,
          },
      ancestry,
      protection: { main: existing, newBranch: fresh },
      appMapping: { slug: "github-actions", app: shapes.app, botUser: shapes.botUser, consistent: mapping },
      requests,
    },
    null,
    2
  )
);
