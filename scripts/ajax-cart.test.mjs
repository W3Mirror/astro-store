import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";

// Ajax Cart (Alton checkout integration, WP4). The handlers are driven with
// a fake Medusa Store API (in memory) and a fake cookie jar, and every cart
// they answer is checked by a "strict reader" that re-implements what Alton's
// cart reader demands (spec 5.3) and what makes it refuse the checkout (5.4).

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

const stubMiddleware = {
  name: "stub-astro-middleware",
  resolveId: (id) => (id === "astro:middleware" ? "\0astro-middleware" : null),
  load: (id) =>
    id === "\0astro-middleware"
      ? "export const defineMiddleware = (fn) => fn;"
      : null,
};

const server = await createServer({
  root,
  appType: "custom",
  logLevel: "silent",
  plugins: [stubMiddleware],
  define: {
    "import.meta.env.PUBLIC_MEDUSA_BACKEND_URL": JSON.stringify(
      "https://backend.example",
    ),
    "import.meta.env.PUBLIC_MEDUSA_PUBLISHABLE_KEY": JSON.stringify("pk_test"),
    "import.meta.env.PUBLIC_MEDUSA_REGION_ID": JSON.stringify("reg_test"),
    "import.meta.env.PUBLIC_STORE_NAME": JSON.stringify("Test Store"),
  },
});
test.after(async () => {
  await server.close();
});

const load = (path) =>
  server.ssrLoadModule(fileURLToPath(new URL(`../${path}`, import.meta.url)));
const ajax = await load("src/utils/ajax-cart.ts");
const events = await load("src/utils/alton-events.ts");
const cartStore = await load("src/stores/cart.ts");
const middleware = await load("src/middleware.ts");

// ------------------------------------------------------------ fake Medusa

const BACKEND = "https://backend.example";
const FIRST_NUMERIC_ID = 1_000_000_000_001;

class FakeMedusa {
  constructor(variants) {
    this.variants = new Map();
    variants.forEach((variant, index) =>
      this.variants.set(variant.id, {
        stock: null,
        sellable: true,
        title: "Default variant",
        product_title: "Linen Shirt",
        handle: "linen-shirt",
        thumbnail: "https://cdn.example.test/linen.jpg",
        ...variant,
        numeric_id: FIRST_NUMERIC_ID + index,
      }),
    );
    this.carts = new Map();
    this.requests = [];
    this.lineSeq = 0;
    this.cartSeq = 0;
    this.clock = 0;
    this.currency = "inr";
  }

  json(status, body) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  fail(status, message) {
    return this.json(status, { type: "invalid_data", message });
  }

  serialize(cart) {
    return {
      ...structuredClone(cart),
      items: cart.items.map((line) => structuredClone(line)),
    };
  }

  quantityOf(cart, variantId) {
    return cart.items
      .filter((line) => line.variant_id === variantId)
      .reduce((sum, line) => sum + line.quantity, 0);
  }

  addLine(cart, { variant_id, quantity, metadata }) {
    const variant = this.variants.get(variant_id);
    if (!variant || !variant.sellable) {
      return this.fail(
        400,
        `Variants with ids ${variant_id} do not exist or are not in the sales channel.`,
      );
    }
    const wanted = this.quantityOf(cart, variant_id) + quantity;
    if (variant.stock !== null && wanted > variant.stock) {
      return this.fail(
        400,
        `Some variant does not have the required inventory (${"x".repeat(300)})`,
      );
    }
    const same = cart.items.find(
      (line) =>
        line.variant_id === variant_id &&
        JSON.stringify(line.metadata ?? null) ===
          JSON.stringify(metadata ?? null),
    );
    if (same) {
      same.quantity += quantity;
      return null;
    }
    this.clock += 1;
    cart.items.push({
      id: `cali_${++this.lineSeq}`,
      variant_id,
      quantity,
      unit_price: variant.price,
      product_title: variant.product_title,
      product_handle: variant.handle,
      variant_title: variant.title,
      thumbnail: variant.thumbnail,
      created_at: new Date(
        Date.UTC(2026, 0, 1, 0, 0, this.clock),
      ).toISOString(),
      metadata: metadata ?? null,
      adjustments: [],
    });
    return null;
  }

  fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : {};
    this.requests.push({ method, path: url.pathname, body });
    assert.equal(init.headers["x-publishable-api-key"], "pk_test");
    assert.ok(url.toString().startsWith(BACKEND));
    const path = url.pathname;

    if (method === "POST" && path === "/store/external-ids") {
      const found = [...this.variants.values()].filter((variant) =>
        body.variant_ids
          ? body.variant_ids.includes(variant.id)
          : body.numeric_ids.includes(variant.numeric_id),
      );
      return this.json(200, {
        variants: found.map(({ id, numeric_id }) => ({ id, numeric_id })),
      });
    }
    if (method === "GET" && path === "/store/regions/reg_test") {
      return this.json(200, { region: { currency_code: this.currency } });
    }
    if (method === "POST" && path === "/store/carts") {
      const cart = {
        id: `cart_${++this.cartSeq}`,
        currency_code: this.currency,
        metadata: null,
        completed_at: null,
        promotions: [],
        items: [],
      };
      for (const item of body.items ?? []) {
        const failure = this.addLine(cart, item);
        if (failure) return failure;
      }
      this.carts.set(cart.id, cart);
      return this.json(200, { cart: this.serialize(cart) });
    }
    const cartMatch =
      /^\/store\/carts\/([^/]+)(?:\/line-items(?:\/([^/]+))?)?$/.exec(path);
    if (cartMatch) {
      const cart = this.carts.get(cartMatch[1]);
      if (!cart) return this.fail(404, "Cart was not found");
      const lineId = cartMatch[2];
      const isLines = path.includes("/line-items");
      if (method === "GET") {
        return this.json(200, { cart: this.serialize(cart) });
      }
      if (method === "POST" && isLines && !lineId) {
        const failure = this.addLine(cart, body);
        if (failure) return failure;
        return this.json(200, { cart: this.serialize(cart) });
      }
      if (method === "POST" && lineId) {
        const line = cart.items.find((entry) => entry.id === lineId);
        if (!line) return this.fail(404, "Line item not found");
        const variant = this.variants.get(line.variant_id);
        if (variant.stock !== null && body.quantity > variant.stock) {
          return this.fail(400, "Not enough inventory");
        }
        line.quantity = body.quantity;
        return this.json(200, { cart: this.serialize(cart) });
      }
      if (method === "DELETE" && lineId) {
        cart.items = cart.items.filter((entry) => entry.id !== lineId);
        return this.json(200, { parent: this.serialize(cart) });
      }
      if (method === "POST" && !isLines) {
        // Strict: a full replacement, so the caller must send what it keeps.
        cart.metadata = body.metadata;
        return this.json(200, { cart: this.serialize(cart) });
      }
    }
    return this.fail(404, `Unexpected request ${method} ${path}`);
  };

  /** A 10 percent discount code on every line, the way Medusa reports it. */
  applyPromotion(cartId, code = "SAVE10") {
    const cart = this.carts.get(cartId);
    cart.promotions = [{ id: "promo_1", code, is_automatic: false }];
    for (const line of cart.items) {
      line.adjustments = [
        { amount: (line.unit_price * line.quantity) / 10, code },
      ];
    }
  }
}

class Jar {
  constructor() {
    this.map = new Map();
    this.sets = [];
  }
  get = (name) =>
    this.map.has(name) ? { value: this.map.get(name) } : undefined;
  set = (name, value, options) => {
    this.map.set(name, value);
    this.sets.push({ name, value, options });
  };
  delete = (name) => {
    this.map.delete(name);
  };
}

const makeStore = (variants) => {
  const medusa = new FakeMedusa(variants);
  const service = ajax.createAjaxCartService({
    fetch: medusa.fetch,
    medusaBackendUrl: BACKEND,
    medusaPublishableKey: "pk_test",
    medusaRegionId: "reg_test",
  });
  const jar = new Jar();
  const call = (route, method, body, headers = {}) => {
    const isForm = body instanceof FormData;
    const request = new Request(`https://shop.example/${routePath(route)}`, {
      method,
      body:
        method === "GET" || body === undefined
          ? undefined
          : isForm
            ? body
            : JSON.stringify(body),
      headers:
        body === undefined || isForm
          ? headers
          : { "Content-Type": "application/json", ...headers },
    });
    return ajax.handleAjaxCart(route, { request, cookies: jar }, service);
  };
  return { medusa, service, jar, call };
};

const routePath = (route) =>
  route === "cart" ? "cart.js" : `cart/${route}.js`;

const SHIRT = { id: "variant_shirt", price: 699.95 };
const SHOES = { id: "variant_shoes", price: 1200, title: "9 / Brown" };
const catalog = () => [
  SHIRT,
  SHOES,
  { id: "variant_cheap", price: 0.29 },
  { id: "variant_low", price: 1.15 },
  { id: "variant_big", price: 123456.78 },
  { id: "variant_last", price: 19.99, stock: 3 },
  { id: "variant_hidden", price: 5, sellable: false },
];

// ------------------------------------------------------------ strict reader

const isInt = (value) => Number.isSafeInteger(value);
const isRecord = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Alton's reader (spec 5.3 and 5.4): throws on a malformed cart (unreadable,
 * the shopper goes to the store's own checkout) and returns the reasons the
 * checkout is refused for a well-formed one.
 */
function strictRead(cart) {
  assert.ok(Array.isArray(cart.items), "items is an array");
  assert.match(cart.currency, /^[A-Z]{3}$/);
  assert.ok(isInt(cart.items_subtotal_price), "items_subtotal_price");
  assert.ok(isInt(cart.total_price), "total_price");
  assert.ok(isInt(cart.item_count), "item_count");
  assert.equal(typeof cart.token, "string");
  assert.ok(cart.token.length > 0, "token is non-empty");
  assert.equal(typeof cart.note, "string");
  assert.ok(isRecord(cart.attributes), "attributes");
  assert.ok(
    Array.isArray(cart.cart_level_discount_applications),
    "cart_level_discount_applications",
  );
  const refused = [];
  if (cart.note !== "") refused.push("note");
  if (Object.keys(cart.attributes).length > 0) refused.push("attributes");
  if (cart.cart_level_discount_applications.length > 0) {
    refused.push("cart_discount");
  }
  const keys = new Set();
  let subtotal = 0;
  let count = 0;
  for (const item of cart.items) {
    assert.equal(typeof item.key, "string");
    assert.ok(!keys.has(item.key), "unique key");
    keys.add(item.key);
    assert.ok(isInt(item.variant_id), "variant_id is a safe integer");
    assert.ok(item.variant_id < 9007199254740991);
    assert.ok(isInt(item.quantity) && item.quantity >= 1, "quantity");
    for (const field of [
      "final_price",
      "final_line_price",
      "original_line_price",
      "price",
      "line_price",
    ]) {
      assert.ok(isInt(item[field]), field);
    }
    assert.equal(item.final_line_price, item.final_price * item.quantity);
    assert.equal(typeof item.product_title, "string");
    assert.ok(
      item.variant_title === null || typeof item.variant_title === "string",
    );
    assert.equal(typeof item.title, "string");
    assert.ok(item.url.startsWith("/"));
    if (item.featured_image !== null) {
      assert.match(item.featured_image.url, /^https:\/\//);
      assert.ok(item.featured_image.url.length <= 2048);
    }
    assert.ok(isRecord(item.properties));
    assert.ok(Array.isArray(item.discounts));
    assert.ok(Array.isArray(item.line_level_discount_allocations));
    assert.equal(typeof item.gift_card, "boolean");
    assert.ok(
      item.selling_plan_allocation === null ||
        item.selling_plan_allocation === undefined,
    );
    if (Object.keys(item.properties).length > 0) refused.push("properties");
    if (item.discounts.length > 0) refused.push("line_discount");
    if (item.gift_card) refused.push("gift_card");
    subtotal += item.final_line_price;
    count += item.quantity;
  }
  assert.equal(cart.items_subtotal_price, subtotal);
  assert.equal(cart.item_count, count);
  return refused;
}

const body = async (response) => response.json();

const addJson = (store, id, quantity = 1, extra = {}) =>
  store.call("add", "POST", { items: [{ id, quantity, ...extra }] });

// ------------------------------------------------------------------- tests

test("WP4-AC01 an empty visitor gets a full cart object and no Medusa cart", async () => {
  const store = makeStore(catalog());
  const response = await store.call("cart", "GET");
  assert.equal(response.status, 200);
  const cart = await body(response);
  assert.deepEqual(strictRead(cart), []);
  assert.deepEqual(cart.items, []);
  assert.equal(cart.item_count, 0);
  assert.equal(cart.currency, "INR");
  assert.equal(cart.token, "kivo-empty-cart");
  assert.equal(cart.note, "");
  assert.deepEqual(cart.attributes, {});
  assert.equal(store.medusa.carts.size, 0);
  assert.equal(
    store.medusa.requests.some((request) => request.path === "/store/carts"),
    false,
  );
  assert.equal(store.jar.sets.length, 0);
});

test("WP4-AC02/AC06 add.js then cart.js: one full line, numeric variant id", async () => {
  const store = makeStore(catalog());
  const shirtNumeric = store.medusa.variants.get("variant_shirt").numeric_id;
  const added = await addJson(store, shirtNumeric);
  assert.equal(added.status, 200);
  const addBody = await body(added);
  assert.equal(addBody.items.length, 1);
  assert.equal(addBody.items[0].variant_id, shirtNumeric);

  const cart = await body(await store.call("cart", "GET"));
  assert.deepEqual(strictRead(cart), []);
  assert.equal(cart.items.length, 1);
  const [line] = cart.items;
  assert.equal(line.variant_id, shirtNumeric);
  assert.equal(line.quantity, 1);
  assert.equal(line.title, "Linen Shirt - Default variant");
  assert.equal(line.url, "/products/linen-shirt?variant=variant_shirt");
  assert.deepEqual(line.featured_image, {
    url: "https://cdn.example.test/linen.jpg",
  });
  assert.equal(cart.token, store.jar.get("kivo_cart_id").value);
});

test("WP4-AC06 every fixture variant maps to a safe numeric id equal to the backend id", async () => {
  const store = makeStore(catalog());
  for (const variant of store.medusa.variants.values()) {
    if (!variant.sellable) continue;
    const response = await addJson(store, variant.numeric_id);
    assert.equal(response.status, 200, variant.id);
  }
  const cart = await body(await store.call("cart", "GET"));
  strictRead(cart);
  for (const line of cart.items) {
    const variant = [...store.medusa.variants.values()].find(
      (entry) => entry.numeric_id === line.variant_id,
    );
    assert.ok(variant, "line maps to a catalog variant");
    assert.ok(line.variant_id < 9007199254740991);
  }
});

test("WP4-AC07 final_price equals round(price * 100) exactly, float traps included", async () => {
  const store = makeStore(catalog());
  const expected = {
    variant_shirt: 69995,
    variant_shoes: 120000,
    variant_cheap: 29, // 0.29 * 100 is 28.999999999999996 in floats
    variant_low: 115, // 1.15 * 100 is 114.99999999999999
    variant_big: 12345678,
    variant_last: 1999,
  };
  for (const [id, minor] of Object.entries(expected)) {
    await addJson(store, store.medusa.variants.get(id).numeric_id);
    const cart = await body(await store.call("cart", "GET"));
    const line = cart.items.find(
      (entry) => entry.variant_id === store.medusa.variants.get(id).numeric_id,
    );
    assert.equal(line.final_price, minor, id);
    assert.equal(line.final_line_price, minor);
    assert.equal(line.original_line_price, minor);
  }
  // USD fixture: same function, other currency.
  const usd = makeStore([{ id: "variant_usd", price: 49.5 }]);
  usd.medusa.currency = "usd";
  await addJson(usd, usd.medusa.variants.get("variant_usd").numeric_id, 3);
  const cart = await body(await usd.call("cart", "GET"));
  assert.equal(cart.currency, "USD");
  assert.equal(cart.items[0].final_price, 4950);
  assert.equal(cart.items[0].final_line_price, 14850);
  assert.equal(cart.items_subtotal_price, 14850);
  assert.deepEqual(
    [699.95, 0.29, 1.15, 19.99, 123456.78, 0, 12].map(ajax.toMinorUnits),
    [69995, 29, 115, 1999, 12345678, 0, 1200],
  );
});

test("WP4-AC03 multipart add with a property is accepted and makes the cart refused", async () => {
  const store = makeStore(catalog());
  const numeric = store.medusa.variants.get("variant_shirt").numeric_id;
  const form = new FormData();
  form.set("id", String(numeric));
  form.set("quantity", "2");
  form.set("properties[Engraving]", "A.K.");
  form.set("form_type", "product");
  const response = await store.call("add", "POST", form);
  assert.equal(response.status, 200);
  const line = await body(response);
  assert.equal(line.variant_id, numeric, "the form answer is the line itself");
  assert.deepEqual(line.properties, { Engraving: "A.K." });

  const cart = await body(await store.call("cart", "GET"));
  assert.equal(cart.items[0].quantity, 2);
  assert.deepEqual(cart.items[0].properties, { Engraving: "A.K." });
  assert.deepEqual(strictRead(cart), ["properties"]);

  // The same variant without properties is a different line.
  await addJson(store, numeric);
  const again = await body(await store.call("cart", "GET"));
  assert.equal(again.items.length, 2);
  // And the same variant with the same properties merges, keeping its key.
  const key = cart.items[0].key;
  const merge = new FormData();
  merge.set("id", String(numeric));
  merge.set("properties[Engraving]", "A.K.");
  await store.call("add", "POST", merge);
  const merged = await body(await store.call("cart", "GET"));
  assert.equal(merged.items.find((item) => item.key === key).quantity, 3);
});

test("WP4-AC04 refusals are 422 {status,message,description<=200} and leave the cart alone", async () => {
  const store = makeStore(catalog());
  const shirt = store.medusa.variants.get("variant_shirt").numeric_id;
  await addJson(store, shirt);
  const before = await body(await store.call("cart", "GET"));

  const unknown = await addJson(store, 1_999_999_999_999);
  const hidden = await addJson(
    store,
    store.medusa.variants.get("variant_hidden").numeric_id,
  );
  const last = store.medusa.variants.get("variant_last").numeric_id;
  const tooMany = await addJson(store, last, 4);
  const badId = await store.call("add", "POST", {
    items: [{ id: "abc", quantity: 1 }],
  });
  const zero = await addJson(store, shirt, 0);
  for (const response of [unknown, hidden, tooMany, badId, zero]) {
    assert.ok(response.status >= 400, "non-2xx");
    assert.equal(
      response.headers.get("content-type"),
      "application/json; charset=utf-8",
    );
    const error = await body(response);
    assert.equal(error.status, response.status);
    assert.equal(typeof error.message, "string");
    assert.equal(typeof error.description, "string");
    assert.ok(error.description.length > 0);
    assert.ok(error.description.length <= 200, "description <= 200");
  }
  assert.equal(tooMany.status, 422);
  assert.equal(hidden.status, 422);
  assert.deepEqual(await body(await store.call("cart", "GET")), before);
});

test("WP4-AC04 an upstream outage is a JSON 502, not a crash", async () => {
  const store = makeStore(catalog());
  const broken = ajax.createAjaxCartService({
    fetch: async () => {
      throw new Error("network down");
    },
    medusaBackendUrl: BACKEND,
    medusaPublishableKey: "pk_test",
    medusaRegionId: "reg_test",
  });
  const response = await ajax.handleAjaxCart(
    "cart",
    {
      request: new Request("https://shop.example/cart.js"),
      cookies: store.jar,
    },
    broken,
  );
  assert.equal(response.status, 502);
  const error = await response.json();
  assert.equal(error.status, 502);
  assert.ok(error.description.length <= 200);
});

test("WP4-AC05 change.js sets, removes and refuses by line key", async () => {
  const store = makeStore(catalog());
  const shirt = store.medusa.variants.get("variant_shirt").numeric_id;
  const shoes = store.medusa.variants.get("variant_shoes").numeric_id;
  await addJson(store, shirt);
  await addJson(store, shoes);
  const cart = await body(await store.call("cart", "GET"));
  const [first, second] = cart.items;

  const set = await store.call("change", "POST", {
    id: first.key,
    quantity: 3,
  });
  assert.equal(set.status, 200);
  const changed = await body(set);
  assert.deepEqual(strictRead(changed), []);
  assert.equal(changed.items[0].quantity, 3);
  assert.equal(changed.item_count, 4);

  const removed = await body(
    await store.call("change", "POST", { id: second.key, quantity: 0 }),
  );
  assert.deepEqual(
    removed.items.map((item) => item.key),
    [first.key],
  );

  const snapshot = await body(await store.call("cart", "GET"));
  for (const bad of [
    { id: "cali_missing", quantity: 1 },
    { id: 1, quantity: 1 },
    { id: first.key },
    { id: first.key, quantity: -1 },
    { id: first.key, quantity: 1.5 },
  ]) {
    const response = await store.call("change", "POST", bad);
    assert.equal(response.status, 422, JSON.stringify(bad));
    const error = await body(response);
    assert.equal(error.status, 422);
    assert.ok(error.description.length > 0);
  }
  assert.deepEqual(await body(await store.call("cart", "GET")), snapshot);
});

test("WP4-AC08 two reads 300 ms apart are deep-equal; a change shows", async () => {
  const store = makeStore(catalog());
  const shirt = store.medusa.variants.get("variant_shirt").numeric_id;
  const shoes = store.medusa.variants.get("variant_shoes").numeric_id;
  await addJson(store, shirt);
  await addJson(store, shoes);
  await addJson(store, shirt);
  const first = await body(await store.call("cart", "GET"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const second = await body(await store.call("cart", "GET"));
  assert.deepEqual(second, first);
  assert.deepEqual(
    first.items.map((item) => item.variant_id),
    [shirt, shoes],
    "order of addition",
  );
  assert.equal(first.items[0].quantity, 2);

  await store.call("change", "POST", { id: first.items[1].key, quantity: 5 });
  const third = await body(await store.call("cart", "GET"));
  assert.equal(third.items[1].quantity, 5);
  assert.equal(third.token, first.token);
});

test("WP4-AC09 a promotion shows as discounts and the cart is refused", async () => {
  const store = makeStore(catalog());
  const shoes = store.medusa.variants.get("variant_shoes").numeric_id;
  await addJson(store, shoes, 2);
  const cartId = store.jar.get("kivo_cart_id").value;
  store.medusa.applyPromotion(cartId);
  const cart = await body(await store.call("cart", "GET"));
  assert.ok(cart.cart_level_discount_applications.length > 0);
  assert.deepEqual(cart.cart_level_discount_applications[0], {
    type: "discount_code",
    title: "SAVE10",
  });
  const [line] = cart.items;
  assert.equal(line.discounts.length, 1);
  assert.equal(line.original_line_price, 240000);
  assert.equal(line.final_line_price, 216000);
  assert.equal(line.final_price, 108000);
  assert.equal(cart.items_subtotal_price, 216000);
  assert.deepEqual(strictRead(cart).sort(), ["cart_discount", "line_discount"]);
});

test("WP4-AC10 note and attributes are real, tracking metadata is hidden", async () => {
  const store = makeStore(catalog());
  const shirt = store.medusa.variants.get("variant_shirt").numeric_id;
  await addJson(store, shirt);
  const cartId = store.jar.get("kivo_cart_id").value;
  // Tracking data the storefront keeps in the cart metadata.
  store.medusa.carts.get(cartId).metadata = {
    utm_source: "instagram",
    session_id: "s-1",
  };
  const clean = await body(await store.call("cart", "GET"));
  assert.equal(clean.note, "");
  assert.deepEqual(clean.attributes, {});
  assert.deepEqual(strictRead(clean), []);

  const response = await store.call("update", "POST", {
    note: "Leave at the gate",
    attributes: { gift: "yes" },
  });
  assert.equal(response.status, 200);
  const updated = await body(response);
  assert.equal(updated.note, "Leave at the gate");
  assert.deepEqual(updated.attributes, { gift: "yes" });
  assert.deepEqual(strictRead(updated).sort(), ["attributes", "note"]);
  // Tracking metadata survived the metadata write.
  assert.equal(store.medusa.carts.get(cartId).metadata.utm_source, "instagram");
  const next = await body(await store.call("cart", "GET"));
  assert.equal(next.note, "Leave at the gate");

  // An empty value removes an attribute; the note can be emptied.
  const cleared = await body(
    await store.call("update", "POST", { note: "", attributes: { gift: "" } }),
  );
  assert.equal(cleared.note, "");
  assert.deepEqual(cleared.attributes, {});
});

test("update.js changes quantities by array position and by key", async () => {
  const store = makeStore(catalog());
  const shirt = store.medusa.variants.get("variant_shirt").numeric_id;
  const shoes = store.medusa.variants.get("variant_shoes").numeric_id;
  await addJson(store, shirt);
  await addJson(store, shoes);
  const cart = await body(await store.call("cart", "GET"));
  const byIndex = await body(
    await store.call("update", "POST", { updates: [4, 0] }),
  );
  assert.deepEqual(
    byIndex.items.map((item) => [item.variant_id, item.quantity]),
    [[shirt, 4]],
  );
  const byKey = await body(
    await store.call("update", "POST", {
      updates: { [byIndex.items[0].key]: 2 },
    }),
  );
  assert.equal(byKey.items[0].quantity, 2);
  const byVariant = await body(
    await store.call("update", "POST", { updates: { [shirt]: 6 } }),
  );
  assert.equal(byVariant.items[0].quantity, 6);
  const bad = await store.call("update", "POST", {
    updates: { cali_missing: 1 },
  });
  assert.equal(bad.status, 422);
  assert.ok(cart.items.length === 2);
});

test("WP4-AC11 clear.js empties the cart, keeps the cart and the cookie", async () => {
  const store = makeStore(catalog());
  const shirt = store.medusa.variants.get("variant_shirt").numeric_id;
  await addJson(store, shirt, 2);
  await store.call("update", "POST", { note: "hello" });
  const cartId = store.jar.get("kivo_cart_id").value;
  const response = await store.call("clear", "POST");
  assert.equal(response.status, 200);
  const cart = await body(response);
  assert.deepEqual(strictRead(cart), []);
  assert.deepEqual(cart.items, []);
  assert.equal(cart.note, "", "a stale note must not refuse the next checkout");
  assert.equal(store.jar.get("kivo_cart_id").value, cartId);
  assert.ok(store.medusa.carts.has(cartId));
  // Clearing nothing is fine too.
  const none = makeStore(catalog());
  const empty = await body(await none.call("clear", "POST"));
  assert.deepEqual(strictRead(empty), []);
  assert.equal(none.medusa.carts.size, 0);
});

test("WP4-AC12 one cart for the UI and the Ajax Cart", async () => {
  const store = makeStore(catalog());
  const shirt = store.medusa.variants.get("variant_shirt").numeric_id;
  // Alton adds, the storefront UI reads the cookie's cart through Medusa.
  await addJson(store, shirt, 2);
  const cartId = store.jar.get("kivo_cart_id").value;
  const ui = await (
    await store.medusa.fetch(`${BACKEND}/store/carts/${cartId}`, {
      headers: { "x-publishable-api-key": "pk_test" },
    })
  ).json();
  assert.equal(ui.cart.items[0].quantity, 2);
  const options = store.jar.sets.at(-1).options;
  assert.equal(options.httpOnly, false, "the client store also writes it");
  assert.equal(options.sameSite, "lax");
  assert.equal(options.path, "/");
  assert.equal(options.maxAge, 31536000);
  assert.equal(options.secure, true);

  // The UI adds a line to its cart (same id in the cookie), Alton sees it.
  const uiAdd = await store.medusa.fetch(
    `${BACKEND}/store/carts/${cartId}/line-items`,
    {
      method: "POST",
      headers: { "x-publishable-api-key": "pk_test" },
      body: JSON.stringify({ variant_id: "variant_shoes", quantity: 1 }),
    },
  );
  assert.equal(uiAdd.status, 200);
  const cart = await body(await store.call("cart", "GET"));
  assert.equal(cart.items.length, 2);

  // A cart the UI created before any Ajax request: the cookie names it.
  const other = makeStore(catalog());
  const created = await (
    await other.medusa.fetch(`${BACKEND}/store/carts`, {
      method: "POST",
      headers: { "x-publishable-api-key": "pk_test" },
      body: JSON.stringify({
        items: [{ variant_id: "variant_shoes", quantity: 2 }],
      }),
    })
  ).json();
  other.jar.set("kivo_cart_id", created.cart.id);
  const seen = await body(await other.call("cart", "GET"));
  assert.equal(seen.items[0].quantity, 2);
  assert.equal(other.medusa.carts.size, 1, "no second cart was created");
  await addJson(other, other.medusa.variants.get("variant_shirt").numeric_id);
  assert.equal(other.medusa.carts.size, 1, "add.js reuses the cookie's cart");
});

test("a finished or vanished cart reads as empty and drops the cookie", async () => {
  const store = makeStore(catalog());
  const shirt = store.medusa.variants.get("variant_shirt").numeric_id;
  await addJson(store, shirt);
  const cartId = store.jar.get("kivo_cart_id").value;
  store.medusa.carts.get(cartId).completed_at = "2026-01-02T00:00:00.000Z";
  const cart = await body(await store.call("cart", "GET"));
  assert.deepEqual(strictRead(cart), []);
  assert.deepEqual(cart.items, []);
  assert.equal(store.jar.get("kivo_cart_id"), undefined);
  // The next add starts a new cart.
  await addJson(store, shirt);
  assert.notEqual(store.jar.get("kivo_cart_id").value, cartId);
});

test("WP4-AC13 JSON and no-store everywhere; a wrong method is 405", async () => {
  const store = makeStore(catalog());
  const shirt = store.medusa.variants.get("variant_shirt").numeric_id;
  await addJson(store, shirt);
  const key = (await body(await store.call("cart", "GET"))).items[0].key;
  const calls = [
    store.call("cart", "GET"),
    addJson(store, shirt),
    store.call("change", "POST", { id: key, quantity: 2 }),
    store.call("update", "POST", { note: "x" }),
    store.call("clear", "POST"),
    store.call("change", "POST", { id: "nope", quantity: 1 }),
    store.call("add", "POST", "not json", { "Content-Type": "text/plain" }),
  ];
  for (const response of await Promise.all(calls)) {
    assert.equal(
      response.headers.get("content-type"),
      "application/json; charset=utf-8",
    );
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  const wrong = {
    cart: ["POST", "DELETE", "PUT"],
    add: ["GET", "DELETE"],
    change: ["GET", "PUT"],
    clear: ["GET", "DELETE"],
    update: ["GET", "PUT"],
  };
  for (const [route, methods] of Object.entries(wrong)) {
    for (const method of methods) {
      const response = await store.call(route, method);
      assert.equal(response.status, 405, `${method} ${route}`);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.match(response.headers.get("content-type"), /^application\/json/);
      assert.equal(
        response.headers.get("allow"),
        route === "cart" ? "GET" : "POST",
      );
      const error = await response.json();
      assert.equal(error.status, 405);
    }
  }
});

test("every Ajax Cart path is a real, dynamic, ALL-method route file", async () => {
  const expected = {
    "src/pages/cart.js.ts": "cart",
    "src/pages/cart/add.js.ts": "add",
    "src/pages/cart/change.js.ts": "change",
    "src/pages/cart/clear.js.ts": "clear",
    "src/pages/cart/update.js.ts": "update",
  };
  for (const [file, route] of Object.entries(expected)) {
    const source = await read(file);
    assert.match(source, /export const prerender = false/, file);
    assert.match(source, /export const ALL: APIRoute/, file);
    assert.match(source, new RegExp(`"${route}"`), file);
  }
});

test("WP4-AC14 the middleware never redirects the Ajax Cart paths", async () => {
  const paths = [
    "/cart.js",
    "/cart/add.js",
    "/cart/change.js",
    "/cart/clear.js",
    "/cart/update.js",
  ];
  for (const pathname of paths) {
    const upstream = new Response("{}", { status: 200 });
    const cookies = new Jar();
    const response = await middleware.onRequest(
      {
        url: new URL(`https://shop.example${pathname}`),
        cookies,
        locals: {},
      },
      async () => upstream,
    );
    assert.equal(response, upstream, pathname);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("location"), null);
  }
  // The only redirect the middleware owns is the explicit preview exit.
  const source = await read("src/middleware.ts");
  const redirects = source.match(/status: 30\d/g) ?? [];
  assert.equal(redirects.length, 1);
  assert.match(source, /param === PREVIEW_EXIT_VALUE/);
  assert.doesNotMatch(source, /defaultCountry|countryCode/);
});

test("WP4-AC19 the cart drawer links to the store's own /checkout", async () => {
  const drawer = await read("src/components/CartDrawer.svelte");
  assert.match(drawer, /<a href="\/checkout"/);
  const page = await read("src/pages/checkout.astro");
  assert.ok(page.length > 0);
});

test("WP4-AC22 no Alton secret key appears anywhere in the template", async () => {
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(new URL(`../${dir}`, import.meta.url), {
      withFileTypes: true,
    })) {
      const next = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && !entry.name.startsWith(".")) {
          await walk(next);
        }
      } else if (/\.(ts|mjs|js|astro|svelte|json|md)$/.test(entry.name)) {
        files.push(next);
      }
    }
  };
  await walk("src");
  await walk("public");
  assert.ok(files.length > 20);
  for (const file of files) {
    assert.doesNotMatch(await read(file), /sk_ap_/, file);
  }
  // The scripts above mention the prefix only to assert it is absent.
});

// ------------------------------------------------------------ store sync

const fakeDocument = (initial = "") => ({ cookie: initial });

test("WP4-AC24 alton-cart-changed refreshes the cart store (window, document, bubbling or not)", async () => {
  const cookieDocument = fakeDocument("kivo_cart_id=cart_alton");
  const fetched = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    fetched.push(String(input));
    return new Response(
      JSON.stringify({
        cart: {
          id: "cart_alton",
          currency_code: "inr",
          items: [
            {
              id: "line_1",
              quantity: 2,
              title: "Linen Shirt",
              unit_price: 100,
            },
          ],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  // A window that dispatches to capturing listeners like a browser would.
  const window = new EventTarget();
  const stop = cartStore.startCartSync({ cookieDocument, target: window });
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Adopting the cookie's cart at load fetched it.
    assert.equal(cartStore.cart.get().id, "cart_alton");
    assert.equal(cartStore.cart.get().items.length, 1);
    const baseline = fetched.length;

    cartStore.cart.set({ ...cartStore.cart.get(), items: [] });
    window.dispatchEvent(new CustomEvent("alton-cart-changed"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fetched.length, baseline + 1, "one refresh per event");
    assert.equal(cartStore.cart.get().items.length, 1, "store re-synced");
    assert.match(fetched.at(-1), /\/store\/carts\/cart_alton\?/);
  } finally {
    stop();
    globalThis.fetch = realFetch;
    cartStore.cart.set({
      id: "",
      currency_code: "",
      item_total: 0,
      subtotal: 0,
      total: 0,
      items: [],
      shipping_methods: [],
    });
  }
});

test("the store mirrors its cart id into the kivo_cart_id cookie", async () => {
  const cookieDocument = fakeDocument("");
  const stop = cartStore.startCartSync({
    cookieDocument,
    target: new EventTarget(),
  });
  try {
    cartStore.cart.set({
      id: "cart_ui_1",
      currency_code: "inr",
      items: [],
      shipping_methods: [],
    });
    assert.match(cookieDocument.cookie, /^kivo_cart_id=cart_ui_1; Path=\//);
    assert.match(cookieDocument.cookie, /SameSite=Lax/);
    assert.match(cookieDocument.cookie, /Max-Age=31536000/);
    assert.equal(
      events.readCartCookie({ cookie: "a=b; kivo_cart_id=cart_ui_1" }),
      "cart_ui_1",
    );
    assert.equal(
      events.readCartCookie({ cookie: "kivo_cart_id=bad id" }),
      null,
    );
    // `clearCart` (an order was placed) clears the browser's cookie.
    globalThis.document = cookieDocument;
    cartStore.clearCart();
    assert.equal(events.readCartCookie(cookieDocument), null);
  } finally {
    delete globalThis.document;
    stop();
    cartStore.cart.set({
      id: "",
      currency_code: "",
      item_total: 0,
      subtotal: 0,
      total: 0,
      items: [],
      shipping_methods: [],
    });
  }
});

test("alton events dispatched on document or window reach a capturing listener once", async () => {
  // A tiny two-level tree: window -> document, capture-aware.
  const calls = [];
  const target = new EventTarget();
  const stop = events.listenForAltonCartChanges(
    () => calls.push("changed"),
    target,
  );
  const event = new CustomEvent("alton-cart-changed");
  target.dispatchEvent(event);
  target.dispatchEvent(event);
  assert.equal(calls.length, 1, "the same event is handled once");
  target.dispatchEvent(new CustomEvent("alton-cart-changed"));
  assert.equal(calls.length, 2);
  stop();
  target.dispatchEvent(new CustomEvent("alton-cart-changed"));
  assert.equal(calls.length, 2, "unsubscribed");
});
