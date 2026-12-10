import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { NodeApp } from "astro/app/node";

// Behind the `{shop}.mykivo.store` router the function receives
// `host = {project}.vercel.app` and the visitor's host in `x-forwarded-host`.
// Astro only honours that header for hosts matching `security.allowedDomains`;
// without it `Astro.url` is `https://localhost`. This runs Astro's own request
// builder with the Vercel config's real `allowedDomains`.

const { default: vercelConfig } = await import(
  fileURLToPath(new URL("../astro.config.vercel.mjs", import.meta.url))
);
const allowedDomains = vercelConfig.security?.allowedDomains ?? [];

// The shape of the Node IncomingMessage fields `createRequest` reads.
const incoming = (headers, url = "/products/shirt?variant=v1") => ({
  method: "GET",
  url,
  headers,
  socket: { encrypted: true },
});

test("the Vercel config sets allowedDomains", () => {
  assert.ok(allowedDomains.length > 0);
});

test("Astro.url is the visitor host when the router forwards it", () => {
  const request = NodeApp.createRequest(
    incoming({
      host: "store-demo-abc.vercel.app",
      "x-forwarded-host": "demo.mykivo.store",
      "x-forwarded-proto": "https",
    }),
    { allowedDomains },
  );
  assert.equal(
    request.url,
    "https://demo.mykivo.store/products/shirt?variant=v1",
  );
});

test("a custom domain is honoured too: hosts are arbitrary", () => {
  const request = NodeApp.createRequest(
    incoming({
      host: "store-demo-abc.vercel.app",
      "x-forwarded-host": "www.shop.com",
      "x-forwarded-proto": "https",
    }),
    { allowedDomains },
  );
  assert.equal(new URL(request.url).host, "www.shop.com");
});

test("a direct request keeps its own host", () => {
  const request = NodeApp.createRequest(
    incoming({
      host: "store-demo-abc.vercel.app",
      "x-forwarded-host": "store-demo-abc.vercel.app",
      "x-forwarded-proto": "https",
    }),
    { allowedDomains },
  );
  assert.equal(new URL(request.url).host, "store-demo-abc.vercel.app");
});

test("only https is accepted for x-forwarded-proto", () => {
  const request = NodeApp.createRequest(
    incoming({
      host: "store-demo-abc.vercel.app",
      "x-forwarded-host": "demo.mykivo.store",
      "x-forwarded-proto": "ftp",
    }),
    { allowedDomains },
  );
  assert.notEqual(new URL(request.url).protocol, "ftp:");
});

test("without allowedDomains the visitor host is lost (the bug this config fixes)", () => {
  const request = NodeApp.createRequest(
    incoming({
      host: "store-demo-abc.vercel.app",
      "x-forwarded-host": "demo.mykivo.store",
      "x-forwarded-proto": "https",
    }),
    { allowedDomains: [] },
  );
  assert.equal(new URL(request.url).hostname, "localhost");
});
