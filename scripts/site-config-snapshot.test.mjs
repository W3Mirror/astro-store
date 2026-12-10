import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";

// `getSiteConfig` resolves, in order: the platform-injected static snapshot
// (`PUBLIC_SITE_CONFIG_SNAPSHOT_URL`), the builder's site-config route
// (`PUBLIC_SITE_CONFIG_URL`), then the env defaults. A build without the
// snapshot var behaves exactly as it did before. Preview and the per-store
// cache tag keep deriving from the route URL only.

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

const SNAPSHOT_URL =
  "https://files.snapshots.example/site-config/p1/live.json";
const ROUTE_URL = "https://builder.example/api/public/site-config/p1";

const servers = [];
const realFetch = globalThis.fetch;
const realConsoleError = console.error;

test.afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realConsoleError;
});

test.after(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

// A fresh Vite server per scenario: `site-config.ts` keeps a module-scoped
// TTL cache, and `config.ts` inlines the env at load time.
const loadSiteConfig = async ({ snapshotUrl, routeUrl }) => {
  const define = {
    "import.meta.env.PUBLIC_MEDUSA_BACKEND_URL": JSON.stringify(
      "https://backend.example",
    ),
    "import.meta.env.PUBLIC_MEDUSA_PUBLISHABLE_KEY": JSON.stringify("pk_test"),
    "import.meta.env.PUBLIC_MEDUSA_REGION_ID": JSON.stringify("reg_test"),
    "import.meta.env.PUBLIC_STORE_NAME": JSON.stringify("Env Store"),
    "import.meta.env.PUBLIC_ANNOUNCEMENT_MESSAGE": JSON.stringify(""),
    "import.meta.env.PUBLIC_SITE_CONFIG_URL": JSON.stringify(routeUrl ?? ""),
    "import.meta.env.PUBLIC_CUSTOMER_ENGAGEMENT_ENABLED":
      JSON.stringify("false"),
    "import.meta.env.PUBLIC_RECOMMENDATIONS_ENABLED": JSON.stringify("false"),
  };
  // Unset (not just empty) when the scenario has no snapshot var at all.
  if (snapshotUrl !== undefined) {
    define["import.meta.env.PUBLIC_SITE_CONFIG_SNAPSHOT_URL"] =
      JSON.stringify(snapshotUrl);
  }
  const server = await createServer({
    root,
    appType: "custom",
    logLevel: "error",
    define,
  });
  servers.push(server);
  return server.ssrLoadModule(
    fileURLToPath(new URL("../src/utils/site-config.ts", import.meta.url)),
  );
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

// Routes `fetch` by URL; a handler may return a Response or throw. Records
// every requested URL in order and silences/captures `console.error`.
const stubNetwork = (handlers) => {
  const calls = [];
  const logs = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    const handler = handlers[url];
    if (!handler) throw new Error(`unexpected fetch ${url}`);
    return handler();
  };
  console.error = (...args) => logs.push(args.map(String).join(" "));
  return { calls, logs };
};

test("snapshot first: a reachable snapshot wins and the builder route is never fetched", async () => {
  const net = stubNetwork({
    [SNAPSHOT_URL]: () =>
      json({ storeName: "Snapshot Store", heroHeading: "From the CDN" }),
    [ROUTE_URL]: () => json({ storeName: "Route Store" }),
  });
  const { getSiteConfig } = await loadSiteConfig({
    snapshotUrl: SNAPSHOT_URL,
    routeUrl: ROUTE_URL,
  });

  const siteConfig = await getSiteConfig();

  assert.equal(siteConfig.storeName, "Snapshot Store");
  assert.equal(siteConfig.heroHeading, "From the CDN");
  assert.deepEqual(net.calls, [SNAPSHOT_URL]);
  assert.deepEqual(net.logs, []);
});

test("canonical hosts: primaryHost and redirectHosts come through from the snapshot", async () => {
  stubNetwork({
    [SNAPSHOT_URL]: () =>
      json({
        storeName: "Snapshot Store",
        primaryHost: "www.shop.com",
        redirectHosts: ["store-demo-abc.vercel.app", "demo.mykivo.store"],
      }),
  });
  const { getSiteConfig } = await loadSiteConfig({
    snapshotUrl: SNAPSHOT_URL,
    routeUrl: "",
  });

  const siteConfig = await getSiteConfig();

  assert.equal(siteConfig.primaryHost, "www.shop.com");
  assert.deepEqual(siteConfig.redirectHosts, [
    "store-demo-abc.vercel.app",
    "demo.mykivo.store",
  ]);
});

test("canonical hosts: a payload without them means no canonical host and no redirects", async () => {
  stubNetwork({ [SNAPSHOT_URL]: () => json({ storeName: "Older Payload" }) });
  const { getSiteConfig } = await loadSiteConfig({
    snapshotUrl: SNAPSHOT_URL,
    routeUrl: "",
  });

  const siteConfig = await getSiteConfig();

  assert.equal(siteConfig.storeName, "Older Payload");
  assert.equal(siteConfig.primaryHost, null);
  assert.deepEqual(siteConfig.redirectHosts, []);
});

test("canonical hosts: the env defaults carry no canonical host", async () => {
  stubNetwork({});
  const { getSiteConfig } = await loadSiteConfig({ routeUrl: "" });

  const siteConfig = await getSiteConfig();

  assert.equal(siteConfig.primaryHost, null);
  assert.deepEqual(siteConfig.redirectHosts, []);
});

test("snapshot first: the snapshot alone is enough when the route URL is unset", async () => {
  const net = stubNetwork({
    [SNAPSHOT_URL]: () => json({ storeName: "Snapshot Only" }),
  });
  const { getSiteConfig } = await loadSiteConfig({
    snapshotUrl: SNAPSHOT_URL,
    routeUrl: "",
  });

  const siteConfig = await getSiteConfig();

  assert.equal(siteConfig.storeName, "Snapshot Only");
  assert.deepEqual(net.calls, [SNAPSHOT_URL]);
});

test("snapshot first: the result is cached, so a second read does not refetch", async () => {
  const net = stubNetwork({
    [SNAPSHOT_URL]: () => json({ storeName: "Snapshot Store" }),
  });
  const { getSiteConfig } = await loadSiteConfig({
    snapshotUrl: SNAPSHOT_URL,
    routeUrl: ROUTE_URL,
  });

  await getSiteConfig();
  const again = await getSiteConfig();

  assert.equal(again.storeName, "Snapshot Store");
  assert.deepEqual(net.calls, [SNAPSHOT_URL]);
});

for (const [name, failure] of [
  ["a non-2xx status", () => json({ error: "nope" }, 503)],
  [
    "a network error",
    () => {
      throw new TypeError("fetch failed");
    },
  ],
  ["a body that is not JSON", () => new Response("<html>oops</html>")],
  ["a payload that fails the schema", () => json({ storeName: 42 })],
]) {
  test(`fallback to route: ${name} on the snapshot uses the builder route`, async () => {
    const net = stubNetwork({
      [SNAPSHOT_URL]: failure,
      [ROUTE_URL]: () => json({ storeName: "Route Store" }),
    });
    const { getSiteConfig } = await loadSiteConfig({
      snapshotUrl: SNAPSHOT_URL,
      routeUrl: ROUTE_URL,
    });

    const siteConfig = await getSiteConfig();

    assert.equal(siteConfig.storeName, "Route Store");
    assert.deepEqual(net.calls, [SNAPSHOT_URL, ROUTE_URL]);
    // The failed snapshot is diagnosable from the logs.
    assert.ok(
      net.logs.some((line) => /source=snapshot host=files\.snapshots\.example/.test(line)),
      `expected a snapshot failure log, got ${JSON.stringify(net.logs)}`,
    );
  });
}

test("fallback to defaults: snapshot and route both failing renders the env defaults", async () => {
  const net = stubNetwork({
    [SNAPSHOT_URL]: () => json({}, 500),
    [ROUTE_URL]: () => {
      throw new TypeError("fetch failed");
    },
  });
  const { getSiteConfig } = await loadSiteConfig({
    snapshotUrl: SNAPSHOT_URL,
    routeUrl: ROUTE_URL,
  });

  const siteConfig = await getSiteConfig();

  assert.equal(siteConfig.storeName, "Env Store");
  assert.equal(siteConfig.heroHeading, "");
  assert.equal(siteConfig.logoUrl, null);
  assert.equal(siteConfig.seo, null);
  assert.deepEqual(net.calls, [SNAPSHOT_URL, ROUTE_URL]);
  assert.ok(net.logs.some((line) => /source=snapshot/.test(line)));
  assert.ok(net.logs.some((line) => /source=route/.test(line)));
  assert.ok(net.logs.some((line) => /falling back to env defaults/.test(line)));
});

test("fallback to defaults: a failing snapshot with no route URL renders the env defaults", async () => {
  const net = stubNetwork({ [SNAPSHOT_URL]: () => json({}, 404) });
  const { getSiteConfig } = await loadSiteConfig({
    snapshotUrl: SNAPSHOT_URL,
    routeUrl: "",
  });

  const siteConfig = await getSiteConfig();

  assert.equal(siteConfig.storeName, "Env Store");
  assert.deepEqual(net.calls, [SNAPSHOT_URL]);
});

test("unchanged without the snapshot var: only the builder route is fetched", async () => {
  const net = stubNetwork({
    [ROUTE_URL]: () => json({ storeName: "Route Store" }),
  });
  const { getSiteConfig } = await loadSiteConfig({ routeUrl: ROUTE_URL });

  const siteConfig = await getSiteConfig();

  assert.equal(siteConfig.storeName, "Route Store");
  assert.deepEqual(net.calls, [ROUTE_URL]);
});

test("unchanged without the snapshot var: an empty snapshot var behaves like unset", async () => {
  const net = stubNetwork({
    [ROUTE_URL]: () => json({ storeName: "Route Store" }),
  });
  const { getSiteConfig } = await loadSiteConfig({
    snapshotUrl: "",
    routeUrl: ROUTE_URL,
  });

  assert.equal((await getSiteConfig()).storeName, "Route Store");
  assert.deepEqual(net.calls, [ROUTE_URL]);
});

test("unchanged without the snapshot var: a failing route renders the env defaults", async () => {
  const net = stubNetwork({ [ROUTE_URL]: () => json({}, 502) });
  const { getSiteConfig } = await loadSiteConfig({ routeUrl: ROUTE_URL });

  const siteConfig = await getSiteConfig();

  assert.equal(siteConfig.storeName, "Env Store");
  assert.deepEqual(net.calls, [ROUTE_URL]);
});

test("unchanged without any site-config URL: no request is made", async () => {
  const net = stubNetwork({});
  const { getSiteConfig } = await loadSiteConfig({ routeUrl: "" });

  const siteConfig = await getSiteConfig();

  assert.equal(siteConfig.storeName, "Env Store");
  assert.deepEqual(net.calls, []);
});

test("config schema: the snapshot URL is optional and defaults to empty", async () => {
  const server = await createServer({ root, appType: "custom", logLevel: "error" });
  servers.push(server);
  const { configSchema } = await server.ssrLoadModule(
    fileURLToPath(new URL("../src/utils/schemas.ts", import.meta.url)),
  );
  const base = {
    medusaBackendUrl: "https://backend.example",
    medusaPublishableKey: "pk_test",
    medusaRegionId: "reg_test",
  };

  assert.equal(configSchema.parse(base).siteConfigSnapshotUrl, "");
  assert.equal(
    configSchema.parse({ ...base, siteConfigSnapshotUrl: SNAPSHOT_URL })
      .siteConfigSnapshotUrl,
    SNAPSHOT_URL,
  );
});

test("preview and the cache tag still derive from the builder route, never the snapshot", async () => {
  const [config, previewContext, cache] = await Promise.all([
    read("src/utils/config.ts"),
    read("src/utils/preview-context.ts"),
    read("src/utils/cache.ts"),
  ]);
  // Platform-injected, env only: not resolved through store.json.
  assert.match(
    config,
    /siteConfigSnapshotUrl: import\.meta\.env\.PUBLIC_SITE_CONFIG_SNAPSHOT_URL/,
  );
  assert.match(previewContext, /previewEndpointUrl\(config\.siteConfigUrl\)/);
  assert.match(cache, /new URL\(config\.siteConfigUrl\)/);
  assert.doesNotMatch(previewContext, /siteConfigSnapshotUrl/);
  assert.doesNotMatch(cache, /siteConfigSnapshotUrl/);

  const { previewEndpointUrl } = await import(
    new URL("../src/utils/preview.js", import.meta.url)
  );
  assert.equal(
    previewEndpointUrl(ROUTE_URL),
    "https://builder.example/api/public/storefront-preview/p1",
  );
  // A snapshot URL is not a site-config route, so it can never be mistaken
  // for one.
  assert.equal(previewEndpointUrl(SNAPSHOT_URL), null);
});
