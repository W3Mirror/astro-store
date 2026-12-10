// Shopify-compatible Ajax Cart (`/cart.js`, `/cart/add.js`, `/cart/change.js`,
// `/cart/clear.js`, `/cart/update.js`) on top of the storefront's own Medusa
// cart. Alton's cart panel and checkout overlay read and write the cart
// through these routes (spec 5 of the Alton checkout integration).
//
// Rules this file keeps:
//  - Same-origin only, no CORS. Every response is JSON with
//    `Cache-Control: no-store`.
//  - The cart is THE storefront cart: the Medusa cart id lives in the
//    `kivo_cart_id` cookie, which `stores/cart.ts` also writes, so a line
//    added here shows in the cart drawer and the other way round.
//  - `variant_id` is the numeric id Medusa core maps to the variant
//    (`POST /store/external-ids`), the same number as the Admin API gid.
//    Prices are Medusa's own line prices in minor units, so
//    `final_price == round(AdminPrice * 100)` (price parity).
//  - Nothing is invented: a cart with a discount, a note, attributes or line
//    properties reports them, and Alton then refuses to take over checkout.
//  - No secret of any kind is handled here (no access token, no `sk_` key).
//    Medusa is reached only with the publishable key, like the rest of the
//    storefront.

import { CART_COOKIE_MAX_AGE, CART_COOKIE_NAME } from "./alton-events";

export const EMPTY_CART_TOKEN = "kivo-empty-cart";
export const DEFAULT_VARIANT_TITLE = "Default Title";
/** Alton shows `description` up to this many characters. */
export const MAX_DESCRIPTION_LENGTH = 200;

/** Cart metadata keys. Everything else in `metadata` (tracking) stays hidden. */
export const NOTE_METADATA_KEY = "ajax_note";
export const ATTRIBUTES_METADATA_KEY = "ajax_attributes";
/** Line item metadata key holding `properties[...]` of the product form. */
export const PROPERTIES_METADATA_KEY = "properties";

const MAX_QUANTITY = 100_000;
const MAX_ITEMS_PER_ADD = 20;
const MAX_ID_BATCH = 100;

// Everything the builder reads, requested on every cart call. `*promotions`
// and the line adjustments carry the discounts, `+metadata` the note and
// attributes, `+completed_at` tells a finished cart from a live one.
export const AJAX_CART_FIELDS = [
  "+metadata",
  "+completed_at",
  "+items.created_at",
  "+items.total",
  "+items.subtotal",
  "+items.discount_total",
  "+items.metadata",
  "*items.adjustments",
  "*promotions",
].join(",");

// ---------------------------------------------------------------- types

/** What the Medusa Store API returns for a cart line, as far as we read it. */
export interface MedusaCartLine {
  id: string;
  variant_id?: string | null;
  product_handle?: string | null;
  product_title?: string | null;
  variant_title?: string | null;
  thumbnail?: string | null;
  quantity: number;
  unit_price: number | string;
  created_at?: string | null;
  discount_total?: number | string | null;
  metadata?: Record<string, unknown> | null;
  adjustments?: { amount?: number | string | null; code?: string | null }[];
}

export interface MedusaCart {
  id: string;
  currency_code: string;
  completed_at?: string | null;
  metadata?: Record<string, unknown> | null;
  items?: MedusaCartLine[];
  promotions?: { id?: string; code?: string | null; is_automatic?: boolean }[];
}

export interface AjaxCartLine {
  key: string;
  variant_id: number;
  quantity: number;
  price: number;
  final_price: number;
  line_price: number;
  final_line_price: number;
  original_line_price: number;
  product_title: string;
  variant_title: string;
  title: string;
  url: string;
  featured_image: { url: string } | null;
  properties: Record<string, string>;
  discounts: { amount: number; title: string }[];
  line_level_discount_allocations: { amount: number }[];
  gift_card: false;
  selling_plan_allocation: null;
}

export interface AjaxCartObject {
  token: string;
  note: string;
  attributes: Record<string, string>;
  currency: string;
  item_count: number;
  items_subtotal_price: number;
  total_price: number;
  cart_level_discount_applications: { type: string; title: string }[];
  items: AjaxCartLine[];
}

/** A refusal with Shopify's shape: `{status, message, description}`. */
export class AjaxCartError extends Error {
  status: number;
  description: string;
  constructor(status: number, description: string, message = "Cart Error") {
    super(message);
    this.name = "AjaxCartError";
    this.status = status;
    this.description = truncate(description, MAX_DESCRIPTION_LENGTH);
  }
}

const truncate = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

// ---------------------------------------------------------------- money

/**
 * Minor units of a major-unit amount, ROUND_HALF_UP, without float drift:
 * `699.95` is `69995` (and not `69994.99999999999`). Every supported currency
 * (INR, USD, GBP) has two minor digits. Same result as the Admin API's
 * `toMinorUnits` for the same price.
 */
export function toMinorUnits(amount: number | string): number {
  const value = typeof amount === "string" ? Number(amount) : amount;
  if (!Number.isFinite(value)) {
    throw new AjaxCartError(502, "The store returned an invalid price.");
  }
  const negative = value < 0;
  const [whole, fraction = ""] = Math.abs(value).toFixed(8).split(".");
  const minor =
    Number(whole) * 100 +
    Number(fraction.slice(0, 2)) +
    (fraction.charCodeAt(2) >= 53 ? 1 : 0); // third decimal digit 5 or more
  return negative ? -minor : minor;
}

// ----------------------------------------------------------------- build

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringRecord = (value: unknown): Record<string, string> => {
  if (!isPlainRecord(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") result[key] = entry;
    else if (typeof entry === "number" || typeof entry === "boolean") {
      result[key] = String(entry);
    }
  }
  return result;
};

const httpsImage = (value: unknown): { url: string } | null => {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    return new URL(value).protocol === "https:" ? { url: value } : null;
  } catch {
    return null;
  }
};

const lineDiscountMinor = (line: MedusaCartLine): number => {
  const adjustments = line.adjustments ?? [];
  if (adjustments.length > 0) {
    return adjustments.reduce(
      (sum, adjustment) =>
        sum +
        (adjustment.amount === null || adjustment.amount === undefined
          ? 0
          : toMinorUnits(adjustment.amount)),
      0,
    );
  }
  const total = line.discount_total;
  return total === null || total === undefined ? 0 : toMinorUnits(total);
};

const compareLines = (a: MedusaCartLine, b: MedusaCartLine) => {
  const left = a.created_at ?? "";
  const right = b.created_at ?? "";
  if (left !== right) return left < right ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/** The full cart object of an empty or missing cart: no Medusa cart exists. */
export function buildEmptyAjaxCart(currency: string): AjaxCartObject {
  return {
    token: EMPTY_CART_TOKEN,
    note: "",
    attributes: {},
    currency: currency.toUpperCase(),
    item_count: 0,
    items_subtotal_price: 0,
    total_price: 0,
    cart_level_discount_applications: [],
    items: [],
  };
}

/**
 * Builds the strict cart object (spec 5.3). Deterministic for an unchanged
 * cart: the same lines in the same order, a constant token, no timestamps.
 * `numericIds` maps Medusa variant ids to the numeric ids of the Admin API.
 */
export function buildAjaxCart(
  cart: MedusaCart,
  numericIds: ReadonlyMap<string, number>,
): AjaxCartObject {
  const lines = [...(cart.items ?? [])].sort(compareLines);
  const items: AjaxCartLine[] = lines.map((line) => {
    const variantId = line.variant_id ?? "";
    const numericId = numericIds.get(variantId);
    if (numericId === undefined) {
      throw new AjaxCartError(
        502,
        "A line in the cart has no public variant id yet.",
      );
    }
    const quantity = line.quantity;
    const originalPrice = toMinorUnits(line.unit_price);
    const originalLinePrice = originalPrice * quantity;
    const discount = Math.min(lineDiscountMinor(line), originalLinePrice);
    const finalLinePrice = originalLinePrice - discount;
    const finalPrice = Math.round(finalLinePrice / quantity);
    const variantTitle = line.variant_title?.trim() || DEFAULT_VARIANT_TITLE;
    const productTitle = line.product_title ?? "";
    const discounts = (line.adjustments ?? [])
      .filter((adjustment) => adjustment.amount != null)
      .map((adjustment) => ({
        amount: toMinorUnits(adjustment.amount as number | string),
        title: adjustment.code ?? "Discount",
      }));
    const handle = line.product_handle;
    return {
      key: line.id,
      variant_id: numericId,
      quantity,
      price: finalPrice,
      final_price: finalPrice,
      line_price: finalLinePrice,
      final_line_price: finalLinePrice,
      original_line_price: originalLinePrice,
      product_title: productTitle,
      variant_title: variantTitle,
      title:
        variantTitle === DEFAULT_VARIANT_TITLE
          ? productTitle
          : `${productTitle} - ${variantTitle}`,
      url: handle
        ? `/products/${encodeURIComponent(handle)}?variant=${encodeURIComponent(variantId)}`
        : "/",
      featured_image: httpsImage(line.thumbnail),
      properties: stringRecord(line.metadata?.[PROPERTIES_METADATA_KEY]),
      discounts,
      line_level_discount_allocations: discounts.map(({ amount }) => ({
        amount,
      })),
      gift_card: false,
      selling_plan_allocation: null,
    };
  });

  // Every promotion on the cart, automatic or by code, is reported: a
  // discount on the whole cart would be lost in Alton's checkout.
  const applications = new Map<string, { type: string; title: string }>();
  for (const promotion of cart.promotions ?? []) {
    const title = promotion.code ?? promotion.id ?? "Discount";
    applications.set(title, {
      type: promotion.is_automatic ? "automatic" : "discount_code",
      title,
    });
  }
  for (const line of lines) {
    for (const adjustment of line.adjustments ?? []) {
      const title = adjustment.code ?? "Discount";
      if (!applications.has(title)) {
        applications.set(title, { type: "discount_code", title });
      }
    }
  }

  const subtotal = items.reduce((sum, item) => sum + item.final_line_price, 0);
  const metadata = cart.metadata ?? {};
  return {
    token: cart.id,
    note:
      typeof metadata[NOTE_METADATA_KEY] === "string"
        ? (metadata[NOTE_METADATA_KEY] as string)
        : "",
    attributes: stringRecord(metadata[ATTRIBUTES_METADATA_KEY]),
    currency: cart.currency_code.toUpperCase(),
    item_count: items.reduce((sum, item) => sum + item.quantity, 0),
    items_subtotal_price: subtotal,
    total_price: subtotal,
    cart_level_discount_applications: [...applications.values()],
    items,
  };
}

// --------------------------------------------------------------- parsing

export interface AddItem {
  id: number;
  quantity: number;
  properties: Record<string, string>;
}

const parseVariantNumber = (value: unknown): number => {
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^[1-9]\d{0,15}$/.test(text)) {
    throw new AjaxCartError(422, "Cannot find variant.");
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed)) {
    throw new AjaxCartError(422, "Cannot find variant.");
  }
  return parsed;
};

const parseQuantity = (value: unknown, fallback: number | null): number => {
  if (value === undefined || value === null || value === "") {
    if (fallback !== null) return fallback;
    throw new AjaxCartError(422, "Quantity must be a whole number.");
  }
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^-?\d{1,9}$/.test(value.trim())
        ? Number(value)
        : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_QUANTITY) {
    throw new AjaxCartError(
      422,
      `Quantity must be a whole number from 0 to ${MAX_QUANTITY}.`,
    );
  }
  return parsed;
};

const parsePositiveQuantity = (value: unknown): number => {
  const quantity = parseQuantity(value, 1);
  if (quantity < 1) {
    throw new AjaxCartError(422, "Quantity must be at least 1.");
  }
  return quantity;
};

const toAddItem = (raw: Record<string, unknown>): AddItem => ({
  id: parseVariantNumber(raw.id),
  quantity: parsePositiveQuantity(raw.quantity),
  properties: stringRecord(raw.properties),
});

/** `properties[Engraving]` -> `Engraving`, or null. */
const propertyName = (key: string, prefix: string): string | null => {
  const match = new RegExp(`^${prefix}properties\\[(.{1,100})\\]$`).exec(key);
  return match ? match[1] : null;
};

const parseFormItems = (form: FormData): AddItem[] => {
  const indexed = new Map<number, Record<string, unknown>>();
  const single: Record<string, unknown> = { properties: {} };
  for (const [key, value] of form.entries()) {
    if (typeof value !== "string") continue;
    const itemMatch = /^items\[(\d{1,2})\]\[(.+)\]$/.exec(key);
    if (itemMatch) {
      const index = Number(itemMatch[1]);
      const target = indexed.get(index) ?? { properties: {} };
      const field = itemMatch[2];
      if (field === "id" || field === "quantity") target[field] = value;
      else {
        const name = /^properties\]\[(.+)$/.exec(field)?.[1];
        if (name) (target.properties as Record<string, string>)[name] = value;
      }
      indexed.set(index, target);
      continue;
    }
    if (key === "id" || key === "quantity") single[key] = value;
    else {
      const name = propertyName(key, "");
      if (name) (single.properties as Record<string, string>)[name] = value;
    }
  }
  if (indexed.size > 0) {
    return [...indexed.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, raw]) => toAddItem(raw));
  }
  return [toAddItem(single)];
};

/** Parses `add.js`: JSON `{items:[...]}`, JSON `{id,...}` or a product form. */
export async function parseAddRequest(
  request: Request,
): Promise<{ items: AddItem[]; shape: "items" | "line" }> {
  const contentType = request.headers.get("content-type") ?? "";
  let items: AddItem[];
  let shape: "items" | "line" = "line";
  try {
    if (contentType.includes("application/json")) {
      const body: unknown = await request.json();
      if (!isPlainRecord(body)) {
        throw new AjaxCartError(422, "The request body must be an object.");
      }
      if (Array.isArray(body.items)) {
        shape = "items";
        items = body.items.map((entry) => {
          if (!isPlainRecord(entry)) {
            throw new AjaxCartError(422, "Each item must be an object.");
          }
          return toAddItem(entry);
        });
      } else {
        items = [toAddItem(body)];
      }
    } else if (
      contentType.includes("multipart/form-data") ||
      contentType.includes("application/x-www-form-urlencoded")
    ) {
      items = parseFormItems(await request.formData());
    } else {
      throw new AjaxCartError(
        422,
        "Send JSON or a product form (multipart/form-data).",
      );
    }
  } catch (error) {
    if (error instanceof AjaxCartError) throw error;
    throw new AjaxCartError(422, "The request body could not be read.");
  }
  if (items.length === 0) {
    throw new AjaxCartError(422, "Nothing to add.");
  }
  if (items.length > MAX_ITEMS_PER_ADD) {
    throw new AjaxCartError(
      422,
      `At most ${MAX_ITEMS_PER_ADD} items can be added at once.`,
    );
  }
  return { items, shape };
}

// ---------------------------------------------------------------- service

export interface AjaxCartEnv {
  fetch: typeof fetch;
  medusaBackendUrl: string;
  medusaPublishableKey: string;
  medusaRegionId: string;
}

interface MedusaFailure {
  status: number;
  message: string;
}

/**
 * The Medusa calls of the Ajax Cart. One instance per request environment;
 * the immutable numeric id mapping and the store currency are cached.
 */
export function createAjaxCartService(env: AjaxCartEnv) {
  const numericByVariant = new Map<string, number>();
  const variantByNumeric = new Map<number, string>();
  let storeCurrency: string | null = null;

  const call = async <T>(
    path: string,
    init: {
      method?: "GET" | "POST" | "DELETE";
      body?: Record<string, unknown>;
      fields?: string;
    } = {},
  ): Promise<{ ok: true; data: T } | ({ ok: false } & MedusaFailure)> => {
    const url = new URL(path, env.medusaBackendUrl);
    if (init.fields) url.searchParams.set("fields", init.fields);
    let response: Response;
    try {
      response = await env.fetch(url.toString(), {
        method: init.method ?? "GET",
        headers: {
          "Content-Type": "application/json",
          "x-publishable-api-key": env.medusaPublishableKey,
        },
        body: init.body ? JSON.stringify(init.body) : undefined,
      });
    } catch {
      return { ok: false, status: 502, message: "The store is unreachable." };
    }
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const message =
        isPlainRecord(parsed) && typeof parsed.message === "string"
          ? parsed.message
          : response.statusText || "The store refused the request.";
      return { ok: false, status: response.status, message };
    }
    return { ok: true, data: parsed as T };
  };

  const refuse = (failure: MedusaFailure): never => {
    // A Medusa 4xx is the shopper's problem (stock, unsellable); anything
    // else is an upstream failure the shopper cannot fix.
    if (failure.status >= 400 && failure.status < 500) {
      throw new AjaxCartError(422, failure.message);
    }
    throw new AjaxCartError(
      502,
      "The store could not update the cart. Try again.",
    );
  };

  const currency = async (): Promise<string> => {
    if (storeCurrency) return storeCurrency;
    const result = await call<{ region?: { currency_code?: string } }>(
      `/store/regions/${encodeURIComponent(env.medusaRegionId)}`,
      { fields: "id,currency_code" },
    );
    if (!result.ok) return refuse(result);
    const code = result.data.region?.currency_code;
    if (!code) throw new AjaxCartError(502, "The store has no currency.");
    storeCurrency = code.toUpperCase();
    return storeCurrency;
  };

  /** Medusa variant ids to numeric ids, created lazily by the backend. */
  const numericIdsFor = async (
    variantIds: string[],
  ): Promise<Map<string, number>> => {
    const missing = [...new Set(variantIds)].filter(
      (id) => !numericByVariant.has(id),
    );
    for (let i = 0; i < missing.length; i += MAX_ID_BATCH) {
      const result = await call<{
        variants?: { id: string; numeric_id: number }[];
      }>("/store/external-ids", {
        method: "POST",
        body: { variant_ids: missing.slice(i, i + MAX_ID_BATCH) },
      });
      if (!result.ok) return refuse(result);
      for (const entry of result.data.variants ?? []) {
        numericByVariant.set(entry.id, entry.numeric_id);
        variantByNumeric.set(entry.numeric_id, entry.id);
      }
    }
    return numericByVariant;
  };

  /** Numeric ids to Medusa variant ids; an unknown id is a 422. */
  const variantIdsFor = async (
    numericIds: number[],
  ): Promise<Map<number, string>> => {
    const missing = [...new Set(numericIds)].filter(
      (id) => !variantByNumeric.has(id),
    );
    for (let i = 0; i < missing.length; i += MAX_ID_BATCH) {
      const result = await call<{
        variants?: { id: string; numeric_id: number }[];
      }>("/store/external-ids", {
        method: "POST",
        body: { numeric_ids: missing.slice(i, i + MAX_ID_BATCH) },
      });
      if (!result.ok) return refuse(result);
      for (const entry of result.data.variants ?? []) {
        numericByVariant.set(entry.id, entry.numeric_id);
        variantByNumeric.set(entry.numeric_id, entry.id);
      }
    }
    for (const id of numericIds) {
      if (!variantByNumeric.has(id)) {
        throw new AjaxCartError(422, "Cannot find variant.");
      }
    }
    return variantByNumeric;
  };

  /** The live Medusa cart of an id, or null (gone, or already completed). */
  const getCart = async (cartId: string): Promise<MedusaCart | null> => {
    const result = await call<{ cart: MedusaCart }>(
      `/store/carts/${encodeURIComponent(cartId)}`,
      { fields: AJAX_CART_FIELDS },
    );
    if (!result.ok) {
      if (result.status === 404) return null;
      return refuse(result);
    }
    const cart = result.data.cart;
    return cart && !cart.completed_at ? cart : null;
  };

  const writeCart = async (
    path: string,
    init: { method?: "POST" | "DELETE"; body?: Record<string, unknown> },
  ): Promise<MedusaCart> => {
    const result = await call<{ cart?: MedusaCart; parent?: MedusaCart }>(
      path,
      { ...init, fields: AJAX_CART_FIELDS },
    );
    if (!result.ok) return refuse(result);
    const cart = result.data.cart ?? result.data.parent;
    if (!cart) throw new AjaxCartError(502, "The store returned no cart.");
    return cart;
  };

  const present = async (cart: MedusaCart | null): Promise<AjaxCartObject> => {
    if (!cart) return buildEmptyAjaxCart(await currency());
    const variantIds = (cart.items ?? [])
      .map((line) => line.variant_id ?? "")
      .filter(Boolean);
    return buildAjaxCart(
      cart,
      variantIds.length ? await numericIdsFor(variantIds) : new Map(),
    );
  };

  return {
    currency,
    numericIdsFor,
    variantIdsFor,
    getCart,
    present,

    async createCart(
      lines: { variant_id: string; quantity: number; metadata?: object }[],
    ): Promise<MedusaCart> {
      return writeCart("/store/carts", {
        method: "POST",
        body: { region_id: env.medusaRegionId, items: lines },
      });
    },

    async addLine(
      cartId: string,
      line: { variant_id: string; quantity: number; metadata?: object },
    ): Promise<MedusaCart> {
      return writeCart(
        `/store/carts/${encodeURIComponent(cartId)}/line-items`,
        {
          method: "POST",
          body: line,
        },
      );
    },

    async setQuantity(
      cartId: string,
      lineId: string,
      quantity: number,
    ): Promise<MedusaCart> {
      const path = `/store/carts/${encodeURIComponent(cartId)}/line-items/${encodeURIComponent(lineId)}`;
      return quantity === 0
        ? writeCart(path, { method: "DELETE" })
        : writeCart(path, { method: "POST", body: { quantity } });
    },

    async setMetadata(
      cartId: string,
      metadata: Record<string, unknown>,
    ): Promise<MedusaCart> {
      return writeCart(`/store/carts/${encodeURIComponent(cartId)}`, {
        method: "POST",
        body: { metadata },
      });
    },
  };
}

export type AjaxCartService = ReturnType<typeof createAjaxCartService>;

// ---------------------------------------------------------------- handlers

export type AjaxCartRoute = "cart" | "add" | "change" | "clear" | "update";

const ROUTE_METHOD: Record<AjaxCartRoute, "GET" | "POST"> = {
  cart: "GET",
  add: "POST",
  change: "POST",
  clear: "POST",
  update: "POST",
};

export interface CookieJar {
  get(name: string): { value: string } | undefined;
  set(
    name: string,
    value: string,
    options?: {
      path?: string;
      maxAge?: number;
      sameSite?: "lax" | "strict" | "none";
      httpOnly?: boolean;
      secure?: boolean;
    },
  ): void;
  delete(name: string, options?: { path?: string }): void;
}

export interface AjaxCartContext {
  request: Request;
  cookies: CookieJar;
}

const jsonResponse = (
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });

const errorResponse = (error: AjaxCartError) =>
  jsonResponse(error.status, {
    status: error.status,
    message: error.message,
    description: error.description,
  });

const CART_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const readCartId = (cookies: CookieJar): string | null => {
  const value = cookies.get(CART_COOKIE_NAME)?.value;
  return value && CART_ID_PATTERN.test(value) ? value : null;
};

const writeCartId = (context: AjaxCartContext, cartId: string) => {
  context.cookies.set(CART_COOKIE_NAME, cartId, {
    path: "/",
    maxAge: CART_COOKIE_MAX_AGE,
    sameSite: "lax",
    httpOnly: false,
    secure: new URL(context.request.url).protocol === "https:",
  });
};

const sameProperties = (a: Record<string, string>, b: Record<string, string>) =>
  JSON.stringify(Object.entries(a).sort()) ===
  JSON.stringify(Object.entries(b).sort());

/** The metadata to send for a line: only `properties`, only when there are any. */
const lineMetadata = (properties: Record<string, string>) =>
  Object.keys(properties).length > 0
    ? { [PROPERTIES_METADATA_KEY]: properties }
    : undefined;

async function handleAdd(
  service: AjaxCartService,
  context: AjaxCartContext,
): Promise<Response> {
  const { items, shape } = await parseAddRequest(context.request);
  // Resolve every variant before the first write, so an unknown variant
  // refuses the whole request and the cart is untouched.
  const variants = await service.variantIdsFor(items.map((item) => item.id));
  const lines = items.map((item) => ({
    variant_id: variants.get(item.id) as string,
    quantity: item.quantity,
    properties: item.properties,
    metadata: lineMetadata(item.properties),
  }));

  const existingId = readCartId(context.cookies);
  let cart = existingId ? await service.getCart(existingId) : null;
  let start = 0;
  if (!cart) {
    const [first] = lines;
    cart = await service.createCart([
      {
        variant_id: first.variant_id,
        quantity: first.quantity,
        ...(first.metadata ? { metadata: first.metadata } : {}),
      },
    ]);
    writeCartId(context, cart.id);
    start = 1;
  }
  for (const line of lines.slice(start)) {
    cart = await service.addLine(cart.id, {
      variant_id: line.variant_id,
      quantity: line.quantity,
      ...(line.metadata ? { metadata: line.metadata } : {}),
    });
  }
  if (existingId !== cart.id) writeCartId(context, cart.id);

  const object = await service.present(cart);
  const added = lines.map((line) => {
    const numeric = items.find(
      (item) => variants.get(item.id) === line.variant_id,
    )?.id;
    return (
      object.items.find(
        (entry) =>
          entry.variant_id === numeric &&
          sameProperties(entry.properties, line.properties),
      ) ?? object.items.find((entry) => entry.variant_id === numeric)
    );
  });
  const found = added.filter((entry): entry is AjaxCartLine => Boolean(entry));
  return jsonResponse(200, shape === "items" ? { items: found } : found[0]);
}

async function readJsonObject(
  request: Request,
): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new AjaxCartError(422, "The request body must be JSON.");
  }
  if (!isPlainRecord(body)) {
    throw new AjaxCartError(422, "The request body must be an object.");
  }
  return body;
}

async function handleChange(
  service: AjaxCartService,
  context: AjaxCartContext,
): Promise<Response> {
  const body = await readJsonObject(context.request);
  if (typeof body.id !== "string" || body.id === "") {
    throw new AjaxCartError(422, "Cannot find line item: send its key.");
  }
  const quantity = parseQuantity(body.quantity, null);
  const cartId = readCartId(context.cookies);
  const cart = cartId ? await service.getCart(cartId) : null;
  if (!cart || !(cart.items ?? []).some((line) => line.id === body.id)) {
    throw new AjaxCartError(422, "Cannot find line item with that key.");
  }
  const updated = await service.setQuantity(cart.id, body.id, quantity);
  return jsonResponse(200, await service.present(updated));
}

async function handleClear(
  service: AjaxCartService,
  context: AjaxCartContext,
): Promise<Response> {
  const cartId = readCartId(context.cookies);
  let cart = cartId ? await service.getCart(cartId) : null;
  if (!cart) return jsonResponse(200, await service.present(null));
  for (const line of cart.items ?? []) {
    cart = await service.setQuantity(cart.id, line.id, 0);
  }
  const metadata = cart.metadata ?? {};
  if (
    metadata[NOTE_METADATA_KEY] ||
    isNonEmptyRecord(metadata[ATTRIBUTES_METADATA_KEY])
  ) {
    cart = await service.setMetadata(cart.id, {
      ...metadata,
      [NOTE_METADATA_KEY]: "",
      [ATTRIBUTES_METADATA_KEY]: {},
    });
  }
  // The cart row and the cookie stay: the next add reuses them.
  return jsonResponse(200, await service.present(cart));
}

const isNonEmptyRecord = (value: unknown) =>
  isPlainRecord(value) && Object.keys(value).length > 0;

async function handleUpdate(
  service: AjaxCartService,
  context: AjaxCartContext,
): Promise<Response> {
  const body = await readJsonObject(context.request);
  const cartId = readCartId(context.cookies);
  let cart = cartId ? await service.getCart(cartId) : null;

  const wantsMetadata = "note" in body || "attributes" in body;
  const hasUpdates = body.updates !== undefined && body.updates !== null;

  if (!cart) {
    if (!wantsMetadata && !hasUpdates) {
      return jsonResponse(200, await service.present(null));
    }
    // Shopify answers 200 for an empty cart and keeps no note for it.
    throw new AjaxCartError(
      422,
      "There is no cart to update. Add an item first.",
    );
  }

  if (hasUpdates) {
    const lines = [...(cart.items ?? [])].sort(compareLines);
    const targets: { lineId: string; quantity: number }[] = [];
    if (Array.isArray(body.updates)) {
      body.updates.forEach((value, index) => {
        const line = lines[index];
        if (line)
          targets.push({
            lineId: line.id,
            quantity: parseQuantity(value, null),
          });
      });
    } else if (isPlainRecord(body.updates)) {
      const numericKeys = Object.keys(body.updates).filter((key) =>
        /^[1-9]\d{0,15}$/.test(key),
      );
      const variants = numericKeys.length
        ? await service.variantIdsFor(numericKeys.map(Number))
        : new Map<number, string>();
      for (const [key, value] of Object.entries(body.updates)) {
        const byKey = lines.find((line) => line.id === key);
        const byVariant = variants.get(Number(key));
        const line =
          byKey ?? lines.find((entry) => entry.variant_id === byVariant);
        if (!line) {
          throw new AjaxCartError(422, "Cannot find line item for that key.");
        }
        targets.push({ lineId: line.id, quantity: parseQuantity(value, null) });
      }
    } else {
      throw new AjaxCartError(422, "updates must be an array or an object.");
    }
    for (const target of targets) {
      cart = await service.setQuantity(cart.id, target.lineId, target.quantity);
    }
  }

  if (wantsMetadata) {
    const metadata: Record<string, unknown> = { ...(cart.metadata ?? {}) };
    if ("note" in body) {
      if (body.note !== null && typeof body.note !== "string") {
        throw new AjaxCartError(422, "note must be a string.");
      }
      metadata[NOTE_METADATA_KEY] = truncate((body.note as string) ?? "", 5000);
    }
    if ("attributes" in body) {
      if (!isPlainRecord(body.attributes)) {
        throw new AjaxCartError(422, "attributes must be an object.");
      }
      // Shopify merges attributes; an empty string removes a key.
      const merged = stringRecord(metadata[ATTRIBUTES_METADATA_KEY]);
      for (const [key, value] of Object.entries(body.attributes)) {
        if (value === "" || value === null) delete merged[key];
        else merged[key] = truncate(String(value), 1000);
      }
      metadata[ATTRIBUTES_METADATA_KEY] = merged;
    }
    cart = await service.setMetadata(cart.id, metadata);
  }
  return jsonResponse(200, await service.present(cart));
}

/**
 * Handles one Ajax Cart request. Wrong method: 405 with `Allow`. Every error
 * is JSON `{status, message, description}`.
 */
export async function handleAjaxCart(
  route: AjaxCartRoute,
  context: AjaxCartContext,
  service: AjaxCartService,
): Promise<Response> {
  const allowed = ROUTE_METHOD[route];
  if (context.request.method !== allowed) {
    return jsonResponse(
      405,
      {
        status: 405,
        message: "Method Not Allowed",
        description: `Use ${allowed} for this path.`,
      },
      { Allow: allowed },
    );
  }
  try {
    switch (route) {
      case "cart": {
        const cartId = readCartId(context.cookies);
        const cart = cartId ? await service.getCart(cartId) : null;
        if (cartId && !cart) {
          // The cart is gone or already an order: start clean next time.
          context.cookies.delete(CART_COOKIE_NAME, { path: "/" });
        }
        return jsonResponse(200, await service.present(cart));
      }
      case "add":
        return await handleAdd(service, context);
      case "change":
        return await handleChange(service, context);
      case "clear":
        return await handleClear(service, context);
      case "update":
        return await handleUpdate(service, context);
    }
  } catch (error) {
    if (error instanceof AjaxCartError) return errorResponse(error);
    console.error("[ajax-cart] unexpected failure", error);
    return errorResponse(
      new AjaxCartError(500, "The cart could not be read. Try again."),
    );
  }
}

let defaultService: Promise<AjaxCartService> | null = null;

/**
 * The default service, reading the store contract (`utils/config.ts`). One
 * per server instance, so the immutable id mapping is cached across requests.
 */
export function ajaxCartServiceFromConfig(): Promise<AjaxCartService> {
  defaultService ??= import("./config").then(({ config }) =>
    createAjaxCartService({
      fetch: (...args) => fetch(...args),
      medusaBackendUrl: config.medusaBackendUrl,
      medusaPublishableKey: config.medusaPublishableKey,
      medusaRegionId: config.medusaRegionId,
    }),
  );
  return defaultService;
}
