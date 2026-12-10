import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";

// Canonical host handling: the site config names one primary host and the
// platform hosts that move to it. These tests pin the redirect rules (what
// is and is not redirected), the canonical origin, the schema's tolerance
// for older payloads, and that no cookie is scoped to a shared parent domain.

const root = fileURLToPath(new URL("..", import.meta.url));
const path = (relative) => fileURLToPath(new URL(`../${relative}`, import.meta.url));

const server = await createServer({ root, appType: "custom", logLevel: "error" });
test.after(() => server.close());

const { canonicalRedirectTarget, canonicalOrigin, isRedirectCandidateHost } =
  await server.ssrLoadModule(path("src/utils/canonical-host.ts"));
const { SiteConfigOverlayResult } = await server.ssrLoadModule(
  path("src/utils/schemas.ts"),
);

const LIVE = {
  primaryHost: "www.shop.com",
  redirectHosts: ["store-demo-abc.vercel.app", "demo.mykivo.store"],
};

const request = (overrides = {}) => ({
  host: "demo.mykivo.store",
  method: "GET",
  pathname: "/products/shirt",
  search: "?variant=v1",
  ...LIVE,
  ...overrides,
});

test("redirects a listed platform host to the primary host, keeping path and query", () => {
  assert.equal(
    canonicalRedirectTarget(request()),
    "https://www.shop.com/products/shirt?variant=v1",
  );
  assert.equal(
    canonicalRedirectTarget(request({ host: "store-demo-abc.vercel.app" })),
    "https://www.shop.com/products/shirt?variant=v1",
  );
});

test("keeps a preview query so the preview cookie is set on the primary host", () => {
  assert.equal(
    canonicalRedirectTarget(request({ search: "?preview=spl1.abc.def" })),
    "https://www.shop.com/products/shirt?preview=spl1.abc.def",
  );
});

test("matches hosts case-insensitively and ignores a port", () => {
  assert.equal(
    canonicalRedirectTarget(request({ host: "Demo.MyKivo.Store:443" })),
    "https://www.shop.com/products/shirt?variant=v1",
  );
});

test("redirects HEAD as well as GET", () => {
  assert.ok(canonicalRedirectTarget(request({ method: "HEAD" })));
  assert.ok(canonicalRedirectTarget(request({ method: "get" })));
});

test("never redirects a request that can carry a body", () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    assert.equal(canonicalRedirectTarget(request({ method })), null, method);
  }
});

test("never redirects a host that is not listed, such as a deployment URL", () => {
  for (const host of [
    "store-demo-abc-git-feature-w3-dev.vercel.app",
    "store-demo-abc-9x8y7z.vercel.app",
    "other.mykivo.store",
    "evil.example",
  ]) {
    assert.equal(canonicalRedirectTarget(request({ host })), null, host);
  }
});

test("does nothing when the primary host is the host being served", () => {
  const site = { primaryHost: "demo.mykivo.store", redirectHosts: ["store-demo-abc.vercel.app"] };
  assert.equal(
    canonicalRedirectTarget({ ...request(), ...site, host: "demo.mykivo.store" }),
    null,
  );
  assert.equal(
    canonicalRedirectTarget(request({ host: "www.shop.com" })),
    null,
  );
});

test("does nothing without a primary host, as for a store with no handle yet or an older payload", () => {
  assert.equal(
    canonicalRedirectTarget(request({ primaryHost: null })),
    null,
  );
  assert.equal(
    canonicalRedirectTarget(request({ primaryHost: null, redirectHosts: [] })),
    null,
  );
});

test("a loop is impossible: a custom domain is never redirected, and a primary listed as a source is ignored", () => {
  // The custom domain is the primary, never in redirectHosts.
  assert.equal(canonicalRedirectTarget(request({ host: "www.shop.com" })), null);
  // A payload that lists its own primary as a redirect source redirects nothing.
  const broken = { primaryHost: "www.shop.com", redirectHosts: ["www.shop.com", "demo.mykivo.store"] };
  assert.equal(canonicalRedirectTarget(request({ ...broken })), null);
  // Following the redirect lands on a host that does not redirect again.
  const target = new URL(canonicalRedirectTarget(request()));
  assert.equal(canonicalRedirectTarget(request({ host: target.host })), null);
});

test("a test site only ever redirects to its own host, never to the live host", () => {
  // What the platform sends for the test environment: its own mykivo host
  // is primary and only the test alias moves to it.
  const test = {
    primaryHost: "demo-test.mykivo.store",
    redirectHosts: ["store-demo-abc-test.vercel.app"],
  };
  assert.equal(
    canonicalRedirectTarget({ ...request(), ...test, host: "store-demo-abc-test.vercel.app" }),
    "https://demo-test.mykivo.store/products/shirt?variant=v1",
  );
  // The live hosts are not redirect sources on the test site, and the test
  // site never targets the live host.
  assert.equal(
    canonicalRedirectTarget({ ...request(), ...test, host: "demo.mykivo.store" }),
    null,
  );
  assert.equal(
    canonicalRedirectTarget({ ...request(), ...test, host: "store-demo-abc.vercel.app" }),
    null,
  );
});

test("a test site without a shop host of its own never redirects at all", () => {
  assert.equal(
    canonicalRedirectTarget({
      ...request(),
      primaryHost: null,
      redirectHosts: [],
      host: "store-demo-abc-test.vercel.app",
    }),
    null,
  );
});

test("does not redirect when the forwarded host was not honoured", () => {
  // Astro ignored x-forwarded-host (not allowed), so `host` is the proxy's
  // upstream host and redirecting on it could bounce forever.
  assert.equal(
    canonicalRedirectTarget(
      request({ host: "store-demo-abc.vercel.app", forwardedHost: "demo.mykivo.store" }),
    ),
    null,
  );
  // A forwarded host equal to the served host (direct Vercel request) is fine.
  assert.ok(
    canonicalRedirectTarget(
      request({ host: "store-demo-abc.vercel.app", forwardedHost: "store-demo-abc.vercel.app" }),
    ),
  );
  assert.ok(
    canonicalRedirectTarget(
      request({ host: "demo.mykivo.store", forwardedHost: "demo.mykivo.store, 10.0.0.1" }),
    ),
  );
});

test("only platform hosts are redirect candidates, so custom domains skip the config read", () => {
  assert.equal(isRedirectCandidateHost("store-demo-abc.vercel.app"), true);
  assert.equal(isRedirectCandidateHost("demo.mykivo.store"), true);
  assert.equal(isRedirectCandidateHost("www.shop.com"), false);
});

test("canonicalOrigin names the primary host, else the request origin", () => {
  const url = new URL("https://store-demo-abc.vercel.app/products/shirt");
  assert.equal(canonicalOrigin({ primaryHost: "www.shop.com" }, url), "https://www.shop.com");
  assert.equal(canonicalOrigin({ primaryHost: null }, url), "https://store-demo-abc.vercel.app");
  assert.equal(canonicalOrigin(null, url), "https://store-demo-abc.vercel.app");
});

test("older payloads without the new fields still parse, with no redirects", () => {
  const parsed = SiteConfigOverlayResult.parse({ storeName: "Old" });
  assert.equal(parsed.storeName, "Old");
  assert.equal(parsed.primaryHost ?? null, null);
  assert.deepEqual(parsed.redirectHosts ?? [], []);
});

test("the new fields are re-validated, and a bad value costs only itself", () => {
  const ok = SiteConfigOverlayResult.parse({ ...LIVE, storeName: "S" });
  assert.equal(ok.primaryHost, "www.shop.com");
  assert.deepEqual(ok.redirectHosts, LIVE.redirectHosts);

  for (const primaryHost of [
    "https://evil.example",
    "evil.example/path",
    "evil.example:8080",
    "*.example.com",
    "localhost",
    42,
  ]) {
    const parsed = SiteConfigOverlayResult.parse({ storeName: "S", primaryHost });
    assert.equal(parsed.primaryHost, null, String(primaryHost));
    assert.equal(parsed.storeName, "S");
  }
  const badList = SiteConfigOverlayResult.parse({
    storeName: "S",
    redirectHosts: ["ok.vercel.app", "https://evil.example"],
  });
  assert.deepEqual(badList.redirectHosts, []);
  const tooMany = SiteConfigOverlayResult.parse({
    storeName: "S",
    redirectHosts: Array.from({ length: 11 }, (_, i) => `h${i}.vercel.app`),
  });
  assert.deepEqual(tooMany.redirectHosts, []);
});

test("no cookie sets a Domain attribute, so none is shared across shops on mykivo.store", async () => {
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = fileURLToPath(new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir));
      if (entry.isDirectory()) await walk(new URL(`${entry.name}/`, dir));
      else if (/\.(ts|js|mjs|astro|svelte)$/.test(entry.name)) files.push(full);
    }
  };
  await walk(new URL("../src/", import.meta.url));
  assert.ok(files.length > 20, "expected to scan the template sources");

  let cookieSetCalls = 0;
  for (const file of files) {
    const source = await readFile(file, "utf8");
    for (const match of source.matchAll(/cookies\.set\(/g)) {
      cookieSetCalls += 1;
      // The options object of this call: up to the matching close of the call.
      let depth = 0;
      let end = match.index + match[0].length - 1;
      for (; end < source.length; end += 1) {
        if (source[end] === "(") depth += 1;
        if (source[end] === ")" && --depth === 0) break;
      }
      const call = source.slice(match.index, end + 1);
      assert.doesNotMatch(call, /\bdomain\s*:/i, `${file} sets a cookie Domain`);
    }
    // Server-side `Set-Cookie` strings and client-side `document.cookie`.
    assert.doesNotMatch(source, /;\s*domain\s*=/i, `${file} writes a cookie Domain attribute`);
  }
  assert.ok(cookieSetCalls >= 3, "expected to find the template's cookies.set calls");
});

test("the middleware redirects before any other work and never on POST", async () => {
  const middleware = await readFile(path("src/middleware.ts"), "utf8");
  assert.match(middleware, /canonicalRedirectTarget/);
  const redirectAt = middleware.indexOf("await canonicalRedirect(context)");
  const previewAt = middleware.indexOf("PREVIEW_PARAM)");
  assert.ok(redirectAt > 0 && redirectAt < previewAt, "redirect check must run first");
});

test("canonical tags, robots, sitemap and llms use the canonical origin", async () => {
  const layout = await readFile(path("src/layouts/BaseLayout.astro"), "utf8");
  assert.match(layout, /canonicalOrigin\(siteConfig, Astro\.url\)/);
  assert.doesNotMatch(layout, /new URL\(canonicalPath, Astro\.url\.origin\)/);
  for (const page of ["robots.txt", "sitemap.xml", "llms.txt"]) {
    const source = await readFile(path(`src/pages/${page}.ts`), "utf8");
    assert.match(source, /canonicalOrigin\(config, url\)/, page);
    assert.doesNotMatch(source, /\|\| url\.origin/, page);
  }
});
