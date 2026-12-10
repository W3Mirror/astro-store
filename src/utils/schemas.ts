import { z } from "zod";

export const configSchema = z.object({
  medusaBackendUrl: z.string(),
  medusaPublishableKey: z.string(),
  medusaRegionId: z.string(),
  // Neutral store name shown in the header, page titles, and footer.
  storeName: z.string().optional().default("Your Store"),
  // Optional announcement banner message. Empty/unset hides the banner
  // entirely — it is off by default.
  announcementMessage: z.string().optional().default(""),
  // Optional URL to a per-store site-config JSON endpoint (see
  // `utils/site-config.ts`). When unset, the store runs entirely on the
  // env-based defaults above.
  siteConfigUrl: z.string().optional().default(""),
  // Optional URL of a static, CDN-served snapshot of the same JSON (see
  // `utils/site-config.ts`). Tried first; the endpoint above stays the
  // fallback, and the preview endpoint / cache tag still derive from it.
  siteConfigSnapshotUrl: z.string().optional().default(""),
  customerEngagementEnabled: z.boolean().optional().default(false),
  recommendationsEnabled: z.boolean().optional().default(false),
  // Which twin of the store this build represents. "test" builds render a
  // visible "orders aren't real" banner, force noindex/nofollow (meta tag,
  // X-Robots-Tag header, and robots.txt), and never claim to be the live
  // storefront. Unset/anything else behaves exactly like today (live).
  // Preprocess so an empty string (e.g. `PUBLIC_STORE_ENVIRONMENT=` as
  // shipped in `.env.example`) is treated the same as unset, matching every
  // other optional `PUBLIC_*` var's tolerance of `""`.
  storeEnvironment: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.enum(["live", "test"]).optional().default("live"),
  ),
  // Store default country (lowercase ISO-2), from `.agents/w3dev/store.json`
  // only (no env var). Empty when the contract leaves it unset.
  defaultCountry: z.string().optional().default(""),
});

// Typed THEME settings (see `utils/theme.ts`'s module doc). Every color is a
// strict `#RRGGBB` hex string — this is re-validation #2 of 3 (backend
// write-side, this parse, and `utils/theme.ts`'s re-check right before a
// value is interpolated into CSS/a Google Fonts URL in `BaseLayout.astro`).
// An out-of-contract value here fails this whole parse (falls back to env
// defaults, same as any other malformed overlay field), not a partial
// theme — see `fetchSiteConfig`'s try/catch in `site-config.ts`.
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const RADIUS_RE = /^(\d+(?:\.\d+)?)(rem|px)$/;
const THEME_RADIUS_MAX_REM = 2;
const THEME_RADIUS_MAX_PX = 32;

function isValidThemeRadius(value: string): boolean {
  const match = RADIUS_RE.exec(value.trim());
  if (!match) return false;
  const amount = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(amount) || amount < 0) return false;
  return unit === "rem"
    ? amount <= THEME_RADIUS_MAX_REM
    : amount <= THEME_RADIUS_MAX_PX;
}

const ThemeHexColor = z.string().regex(HEX_COLOR_RE);
const ThemeRadiusValue = z.string().refine(isValidThemeRadius);
const ThemeFontValue = z.enum([
  "system",
  "Inter",
  "Poppins",
  "Lato",
  "Playfair Display",
  "Lora",
  "Montserrat",
  "DM Sans",
  "EB Garamond",
  "Libre Baskerville",
  "Nunito",
  "Work Sans",
  "Merriweather",
  "Raleway",
  "Cormorant Garamond",
]);

export const ThemeOverlayResult = z.object({
  accent: ThemeHexColor.nullable().optional(),
  accentContrast: ThemeHexColor.nullable().optional(),
  highlight: ThemeHexColor.nullable().optional(),
  canvas: ThemeHexColor.nullable().optional(),
  surface: ThemeHexColor.nullable().optional(),
  ink: ThemeHexColor.nullable().optional(),
  muted: ThemeHexColor.nullable().optional(),
  line: ThemeHexColor.nullable().optional(),
  radius: ThemeRadiusValue.nullable().optional(),
  headingFont: ThemeFontValue.nullable().optional(),
  bodyFont: ThemeFontValue.nullable().optional(),
  headerLogoHeight: z.enum(["sm", "md", "lg"]).nullable().optional(),
  announcementStyle: z
    .enum(["highlight", "accent", "subtle"])
    .nullable()
    .optional(),
});

// A bare lower-case DNS hostname (no scheme, port, path or wildcard). The
// platform derives `primaryHost`/`redirectHosts` itself, but they steer a 301
// to another origin, so this template re-validates them rather than trusting
// the payload.
const HostnameSchema = z
  .string()
  .max(253)
  .regex(
    /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/,
  );

// Shape of the JSON served by the public per-project site-config endpoint.
// Every field is optional/nullable — the overlay only applies fields that
// come back as non-empty strings, falling back to the env-based `config`
// defaults otherwise. `z.object()` (not `.strict()`) ignores unknown keys by
// design: the backend may still send a now-removed `storefrontPreset` field
// for a while after this template drops the storefront-preset feature, and
// that must not fail parsing.
export const SiteConfigOverlayResult = z.object({
  storeName: z.string().nullable().optional(),
  announcementMessage: z.string().nullable().optional(),
  heroHeading: z.string().nullable().optional(),
  heroSubheading: z.string().nullable().optional(),
  logoUrl: z.string().nullable().optional(),
  faviconUrl: z.string().nullable().optional(),
  heroImageUrl: z.string().nullable().optional(),
  heroImageAlt: z.string().nullable().optional(),
  aboutImageUrl: z.string().nullable().optional(),
  // Storefront contact/PDP settings (`packages/backend-core`'s
  // `project_site_config.storefront` jsonb on the ecomm-ai side — see that
  // repo's `site-config.ts`). All three are optional/nullable; unset means
  // "the feature they gate stays off" (no WhatsApp link, no size chart
  // modal, no custom-fit note), never a template crash.
  whatsappNumber: z.string().nullable().optional(),
  sizeChartImageUrl: z.string().nullable().optional(),
  customFitNote: z.string().nullable().optional(),
  // PDP accordion bodies — "Shipping & COD" / "Returns & Help". Unset hides
  // that accordion entirely (see `ProductAccordions.astro`).
  shippingText: z.string().nullable().optional(),
  returnsText: z.string().nullable().optional(),
  // Hides the "Test store — orders aren't real" notice on the Test build
  // only (see `TestStoreBanner.astro`) — defaults to `true` (shown) when
  // unset. This can never affect a LIVE build: `TestStoreBanner.astro`
  // gates on `config.storeEnvironment === "test"` first, which is a
  // build-time env value this per-environment overlay never touches.
  showTestBanner: z.boolean().nullable().optional(),
  // Homepage hero settings — see `utils/hero.ts`, which re-validates every
  // one of these (enum membership, lengths, https image URLs, safe CTA
  // hrefs) right before rendering. Each field `.catch(null)`es: a hero
  // value this template doesn't understand degrades to that field's
  // default (boxed layout, hidden eyebrow, the single static slide) instead
  // of failing this whole parse and dropping every other site setting.
  heroLayout: z.string().nullable().optional().catch(null),
  heroFocal: z.string().nullable().optional().catch(null),
  heroHeight: z.string().nullable().optional().catch(null),
  heroEyebrow: z.string().nullable().optional().catch(null),
  heroSlides: z.array(z.unknown()).nullable().optional().catch(null),
  heroAutoplaySeconds: z.number().nullable().optional().catch(null),
  theme: ThemeOverlayResult.nullable().optional(),
  // The store's LISTING publishable key (public by design, like
  // `PUBLIC_MEDUSA_PUBLISHABLE_KEY`), or null while the store has never
  // unlisted a product. Product listings, search, collections, the
  // sitemap and llms.txt read through it so UNLISTED products (reachable
  // only at their product URL) stay out of them — see `utils/visibility.ts`.
  // `.catch(null)`: a malformed value must never drop every other setting.
  listingPublishableKey: z.string().min(1).nullable().optional().catch(null),
  // Canonical host handling (see `utils/canonical-host.ts`). `primaryHost`
  // is the one host canonical URLs point at; `redirectHosts` are the
  // platform hosts that 301 to it. Both `.catch`: an older payload omits
  // them, and a value that is not a plain hostname degrades to "no
  // canonical host, no redirects" instead of dropping every other setting.
  primaryHost: HostnameSchema.nullable().optional().catch(null),
  redirectHosts: z.array(HostnameSchema).max(10).optional().catch([]),
  seo: z
    .object({
      profile: z.object({
        homeTitle: z.string(),
        homeDescription: z.string(),
        organizationName: z.string(),
        organizationDescription: z.string(),
        about: z.string(),
        faqs: z.array(z.object({ question: z.string(), answer: z.string() })),
        socialImage: z.string(),
        indexable: z.boolean(),
      }),
      reviewStatus: z.enum(["draft", "approved"]),
    })
    .nullable()
    .optional(),
});

// Medusa calculated price set (see `variant.calculated_price` on /store/products
// when a `region_id` is passed). Amounts are already in the currency's decimal
// unit (e.g. `499.00` for ₹499), not the smallest unit.
export const CalculatedPriceResult = z
  .object({
    calculated_amount: z.number().nullable(),
    original_amount: z.number().nullable(),
    currency_code: z.string().nullable(),
  })
  .nullable();

// A plain price used by <Money /> — either lifted from a calculated price or
// a cart line item.
export const MoneyResult = z.object({
  amount: z.number(),
  currency_code: z.string(),
});

export const ImageResult = z
  .object({
    id: z.string().optional(),
    url: z.string(),
  })
  .nullable();

export const OptionValueResult = z.object({
  id: z.string().optional(),
  value: z.string(),
});

export const ProductOptionResult = z.object({
  id: z.string(),
  title: z.string(),
  values: z.array(OptionValueResult).optional().default([]),
});

export const VariantOptionResult = z.object({
  option_id: z.string().nullable().optional(),
  value: z.string(),
});

export const VariantResult = z.object({
  id: z.string(),
  title: z.string().nullable(),
  sku: z.string().nullable().optional(),
  inventory_quantity: z.number().nullable().optional(),
  allow_backorder: z.boolean().nullable().optional(),
  manage_inventory: z.boolean().nullable().optional(),
  options: z.array(VariantOptionResult).optional().default([]),
  calculated_price: CalculatedPriceResult.optional(),
  // Native per-variant imagery (`ProductVariant.thumbnail`/`.images`,
  // `@since 2.11.2` in the backend's product module) — colour swatches
  // render this image instead of a plain chip, and the gallery's main
  // image swaps to it when that variant becomes selected, see
  // `getVariantImageUrl` in `variant-selection.ts`. `metadata.image_url` is
  // kept as a fallback source (a store whose variant images predate this,
  // or any other non-native write) — absent both, callers fall back to
  // today's behavior exactly (text chip, no image swap).
  thumbnail: z.string().nullable().optional(),
  images: z.array(ImageResult).optional().default([]),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
});

export const ProductResult = z
  .object({
    id: z.string(),
    title: z.string(),
    handle: z.string(),
    description: z.string().nullable().optional(),
    thumbnail: z.string().nullable().optional(),
    collection_id: z.string().nullable().optional(),
    // Many-to-many product categories — the merchant-facing "collection"
    // concept in `web-app/ecomm-ai` is being migrated onto this model (see
    // the parent repo's `docs-internal/collections-many-to-many.mdx`), so a
    // product can carry several. `collection_id` above is kept as a fallback
    // for a store that hasn't been backfilled yet.
    categories: z
      .array(z.object({ id: z.string(), name: z.string() }))
      .optional()
      .default([]),
    images: z.array(ImageResult).optional().default([]),
    options: z.array(ProductOptionResult).optional().default([]),
    variants: z.array(VariantResult).optional().default([]),
    // Drives the product card's "New" badge (`utils/product-badges.ts`) — a
    // plain ISO timestamp, one of the Store API's own default product
    // fields (see `+created_at` in `PRODUCT_FIELDS`, `utils/medusa.ts`).
    created_at: z.string().nullable().optional(),
    // Product-level metadata (requested via `+metadata` in `PRODUCT_FIELDS`).
    // The PDP's "Fabric & Care" accordion reads `metadata.fabric_care`.
    metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .nullable();

// A "collection" in this storefront is backed by Medusa's native
// `product_category` model (many-to-many with products), not
// `product_collection` — see the parent repo's
// `docs-internal/collections-many-to-many.mdx`. `GET /store/product-categories`
// already forces `is_active: true, is_internal: false` server-side, so every
// category returned here is meant to be storefront-visible.
//
// ecomm-ai never stores the merchant-typed collection handle as the
// backend's own `handle` — that field is store-scoped and hash-suffixed
// (`uniqueCollectionHandle` in the parent repo's
// `web-app/ecomm-ai/apps/next-app/src/lib/medusa/admin-collections-shared.ts`)
// to keep it globally unique across every store on the shared backend. The
// clean, merchant-facing handle (what `list_collections` reports, and what
// this storefront must use in every URL/link) lives in
// `metadata.display_handle` instead (`resolveDisplayHandleFrom` in that same
// file) — falling back to the raw `handle` for a category created before
// that convention existed, exactly like ecomm-ai's own reader does. The
// Store API already returns `metadata` by default; it just has to be asked
// for explicitly whenever a caller narrows `fields` (see `CATEGORY_FIELDS`
// in `utils/medusa.ts`).
export const CategoryResult = z
  .object({
    id: z.string(),
    name: z.string(),
    handle: z.string(),
    description: z.string().nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .nullable()
  .transform((category) => {
    if (!category) return category;
    const displayHandle = category.metadata?.display_handle;
    const cleanHandle =
      typeof displayHandle === "string" && displayHandle.trim().length > 0
        ? displayHandle
        : category.handle;
    // Collection banner — `metadata.banner_image_url`/`banner_image_alt`,
    // alongside `display_handle` (see the parent repo's
    // `admin-collections-shared.ts`'s `resolveBannerFrom`, the same
    // convention mirrored here). `null` when unset.
    const bannerImageUrl = category.metadata?.banner_image_url;
    const bannerImageAlt = category.metadata?.banner_image_alt;
    return {
      id: category.id,
      name: category.name,
      // The merchant-facing handle — always what a shopper should see in a
      // URL, and what every link in this storefront must point to.
      handle: cleanHandle,
      // The raw, store-scoped backend handle. Kept only so a request for
      // this old/internal form (e.g. an already-indexed or bookmarked URL)
      // can be 301-redirected to `handle` above instead of 404ing — see
      // `getCollectionByHandle`.
      rawHandle: category.handle,
      description: category.description,
      bannerImageUrl:
        typeof bannerImageUrl === "string" && bannerImageUrl.length > 0
          ? bannerImageUrl
          : null,
      bannerImageAlt:
        typeof bannerImageAlt === "string" && bannerImageAlt.length > 0
          ? bannerImageAlt
          : null,
    };
  });

export const CategoryListResult = z.object({
  product_categories: z.array(CategoryResult),
  count: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
});

// The Store API returns pagination metadata alongside the product list. Keep
// this separate from ProductResult so callers can render reliable pagination
// without changing the existing product-card contract.
export const ProductPageResult = z
  .object({
    products: z.array(ProductResult),
    count: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
    // Medusa's index-engine path returns its estimate in both `count` and
    // `estimate_count`; the legacy graph path omits this field and returns an
    // exact count. Preserve both the raw value and the derived accuracy bit.
    estimate_count: z.number().int().nonnegative().optional(),
  })
  .transform((page) => ({
    ...page,
    countIsEstimated: page.estimate_count !== undefined,
  }));

// Shipping/billing address shape accepted and returned by /store/carts and
// /store/orders. Field names mirror Medusa's `AddressPayload` exactly (it's
// a `.strict()` zod object server-side, so extra keys are rejected).
export const AddressResult = z.object({
  first_name: z.string().nullable().optional(),
  last_name: z.string().nullable().optional(),
  company: z.string().nullable().optional(),
  address_1: z.string().nullable().optional(),
  address_2: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  province: z.string().nullable().optional(),
  postal_code: z.string().nullable().optional(),
  country_code: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
});

export const RegionCountryResult = z.object({
  iso_2: z.string(),
  display_name: z.string(),
});

export const RegionResult = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    currency_code: z.string().optional(),
    countries: z.array(RegionCountryResult).optional().default([]),
  })
  .nullable();

// A shipping option scoped to a cart. Medusa always computes `amount` for
// cart-scoped requests (`GET /store/shipping-options?cart_id=`), regardless
// of the `fields` param, so it's safe to treat as always present.
export const ShippingOptionResult = z.object({
  id: z.string(),
  name: z.string(),
  price_type: z.string().nullable().optional(),
  amount: z.number().nullable().optional(),
  insufficient_inventory: z.boolean().optional(),
});

export const CartShippingMethodResult = z.object({
  id: z.string(),
  name: z.string().nullable().optional(),
  amount: z.number().nullable().optional(),
  shipping_option_id: z.string().nullable().optional(),
});

// A payment session's `data` holds provider-specific state — e.g. Stripe
// stores its PaymentIntent there, including `client_secret`.
export const PaymentSessionResult = z.object({
  id: z.string(),
  provider_id: z.string(),
  status: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional().default({}),
});

export const PaymentCollectionResult = z
  .object({
    id: z.string(),
    amount: z.number().nullable().optional(),
    status: z.string().optional(),
    payment_sessions: z.array(PaymentSessionResult).optional().default([]),
  })
  .nullable();

export const PaymentOptionResult = z.object({
  provider: z.enum(["stripe", "cashfree", "razorpay", "payu", "manual"]),
  provider_id: z.string(),
  name: z.string(),
  public_config: z.record(z.string(), z.unknown()).optional().default({}),
  metadata: z.record(z.string(), z.unknown()).optional().default({}),
});

export const PaymentOptionsResult = z.object({
  store_id: z.string(),
  payment_options: z.array(PaymentOptionResult),
});

export const StoreRecommendationResult = z.object({
  product: z.object({
    id: z.string(),
    title: z.string(),
    handle: z.string().nullable().optional(),
    thumbnail: z.string().nullable().optional(),
    variant_id: z.string().nullable().optional(),
    amount: z.number().nullable().optional(),
    currency_code: z.string().nullable().optional(),
  }),
  score: z.number(),
  reasons: z.array(z.string()).min(1).max(8),
  kind: z.enum(["upsell", "cross_sell", "promotion"]).optional(),
  promotion_code: z.string().optional(),
  rule_id: z.string().optional(),
});

export const StoreRecommendationsResult = z.object({
  recommendations: z.array(StoreRecommendationResult).max(8),
  algorithm: z.literal("deterministic-v1"),
  signal_window_limit: z.number(),
});

export const RecommendationSignalInput = z
  .object({
    event_type: z.enum(["view", "cart"]),
    product_id: z.string().trim().min(1).max(128),
    related_product_ids: z
      .array(z.string().trim().min(1).max(128))
      .max(20)
      .optional()
      .default([]),
    actor_key: z.string().min(16).max(128),
    idempotency_key: z.string().min(8).max(160),
  })
  .strict();

export const DeliveryTrackingEventResult = z.object({
  status: z.string(),
  code: z.string().optional(),
  description: z.string(),
  location: z.string().optional(),
  occurred_at: z.string(),
  raw_status: z.string().nullable().optional(),
  raw_payload: z.record(z.string(), z.unknown()).optional(),
});

export const DeliveryTrackingSnapshotResult = z.object({
  tracking_number: z.string(),
  tracking_url: z.string().optional(),
  carrier: z.string(),
  status: z.string(),
  estimated_delivery: z.string().optional(),
  updated_at: z.string(),
  events: z.array(DeliveryTrackingEventResult).optional().default([]),
  raw_status: z.string().nullable().optional(),
  raw_payload: z.record(z.string(), z.unknown()).optional(),
});

export const OrderTrackingResult = z.object({
  order_id: z.string(),
  shipments: z.array(
    z.object({
      fulfillment_id: z.string(),
      provider_id: z.string(),
      tracking_number: z.string(),
      tracking_url: z.string().optional(),
      carrier: z.string(),
      status: z.string(),
      estimated_delivery: z.string().optional(),
      events: z.array(DeliveryTrackingEventResult).optional().default([]),
      terminal: z.boolean(),
      synced_at: z.string().optional(),
    }),
  ),
});

export const CartLineItemResult = z.object({
  id: z.string(),
  quantity: z.number(),
  title: z.string(),
  thumbnail: z.string().nullable().optional(),
  unit_price: z.number(),
  total: z.number().nullable().optional(),
  subtotal: z.number().nullable().optional(),
  product_id: z.string().nullable().optional(),
  product_handle: z.string().nullable().optional(),
  product_title: z.string().nullable().optional(),
  variant_id: z.string().nullable().optional(),
  variant_title: z.string().nullable().optional(),
  variant_sku: z.string().nullable().optional(),
});

export const CartResult = z
  .object({
    id: z.string(),
    currency_code: z.string(),
    email: z.string().nullable().optional(),
    item_total: z.number().nullable().optional(),
    subtotal: z.number().nullable().optional(),
    shipping_total: z.number().nullable().optional(),
    tax_total: z.number().nullable().optional(),
    total: z.number().nullable().optional(),
    items: z.array(CartLineItemResult).optional().default([]),
    shipping_address: AddressResult.nullable().optional(),
    shipping_methods: z.array(CartShippingMethodResult).optional().default([]),
    payment_collection: PaymentCollectionResult.optional(),
  })
  .nullable();

// Order confirmation page. Medusa denormalizes the same display fields
// (thumbnail, product_handle, unit_price, total, …) onto order line items
// as it does onto cart line items, so the shape matches `CartLineItemResult`.
export const OrderResult = z
  .object({
    id: z.string(),
    display_id: z.number().nullable().optional(),
    email: z.string().nullable().optional(),
    currency_code: z.string(),
    created_at: z.string().nullable().optional(),
    items: z.array(CartLineItemResult).optional().default([]),
    shipping_address: AddressResult.nullable().optional(),
    shipping_methods: z.array(CartShippingMethodResult).optional().default([]),
    item_total: z.number().nullable().optional(),
    shipping_total: z.number().nullable().optional(),
    tax_total: z.number().nullable().optional(),
    total: z.number().nullable().optional(),
  })
  .nullable();
