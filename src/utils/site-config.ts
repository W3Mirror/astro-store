import { SiteConfigOverlayResult } from "./schemas";
import { config } from "./config";
import type { SiteThemeConfig } from "./theme";

// The effective, per-request store configuration: env-based defaults
// (`config.storeName`, `config.announcementMessage`) overlaid with values
// from the per-project site-config snapshot (`PUBLIC_SITE_CONFIG_SNAPSHOT_URL`)
// or, failing that, the site-config endpoint (`PUBLIC_SITE_CONFIG_URL`),
// when set and reachable. `heroHeading`/`heroSubheading` have no env-based
// equivalent — they're empty unless the overlay supplies them.
export interface SiteConfig {
  storeName: string;
  announcementMessage: string;
  heroHeading: string;
  heroSubheading: string;
  // Branding images/alt text. `null` (not empty string) when unset, so
  // callers can tell "no logo configured" apart from "configured as empty"
  // and fall back to sensible defaults (the store name, no hero image, ...).
  logoUrl: string | null;
  faviconUrl: string | null;
  heroImageUrl: string | null;
  heroImageAlt: string | null;
  aboutImageUrl: string | null;
  // Storefront contact/PDP settings. `null` (never an empty string) when
  // unset — see `schemas.ts`'s `SiteConfigOverlayResult` doc comment.
  whatsappNumber: string | null;
  sizeChartImageUrl: string | null;
  customFitNote: string | null;
  // PDP accordion bodies — see `ProductAccordions.astro`. `null` when unset,
  // which hides that accordion entirely.
  shippingText: string | null;
  returnsText: string | null;
  // Whether to render the Test-build "orders aren't real" banner. Defaults
  // to `true` (shown) — see `TestStoreBanner.astro`. Irrelevant on a LIVE
  // build, which never renders that banner regardless of this value.
  showTestBanner: boolean;
  // Homepage hero settings, exactly as the overlay sent them (after
  // `SiteConfigOverlayResult`'s parse). `null` when unset. Resolved and
  // re-validated into the rendered hero by `utils/hero.ts`'s
  // `resolveHeroSettings` — never rendered straight from here.
  heroLayout: string | null;
  heroFocal: string | null;
  heroHeight: string | null;
  heroEyebrow: string | null;
  heroSlides: unknown[] | null;
  heroAutoplaySeconds: number | null;
  // Typed THEME settings (colors, radius, fonts, header logo height,
  // announcement style) — see `utils/theme.ts`. Every field is `null` when
  // unset, meaning "use the template default" (never an empty string).
  theme: SiteThemeConfig;
  seo: SeoConfig | null;
  // Publishable key for product LISTINGS (see `utils/visibility.ts`); null
  // means "no listing key" — listings then use the storefront's own key.
  listingPublishableKey: string | null;
  // Canonical host handling (`utils/canonical-host.ts`): the one host
  // canonical URLs point at (`null` = none, so no redirects), and the
  // platform hosts that 301 to it.
  primaryHost: string | null;
  redirectHosts: string[];
}

export interface SeoConfig {
  profile: {
    homeTitle: string;
    homeDescription: string;
    organizationName: string;
    organizationDescription: string;
    about: string;
    faqs: { question: string; answer: string }[];
    socialImage: string;
    indexable: boolean;
  };
}

const TTL_MS = 30_000;
const FETCH_TIMEOUT_MS = 3_000;

// Best-effort host extraction for log lines. `siteConfigUrl` is a plain,
// unvalidated string (see `configSchema`), so a misconfigured value (e.g.
// an empty string reaching here, a bare hostname, or a typo'd scheme) must
// never throw out of a log statement — fall back to the raw value so the
// log line still points at whatever was actually configured.
const describeSiteConfigUrl = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url || "(empty)";
  }
};

let cached: { value: SiteConfig; expiresAt: number } | null = null;
let inFlight: Promise<SiteConfig> | null = null;

const envDefaults = (): SiteConfig => ({
  storeName: config.storeName,
  announcementMessage: config.announcementMessage,
  heroHeading: "",
  heroSubheading: "",
  logoUrl: null,
  faviconUrl: null,
  heroImageUrl: null,
  heroImageAlt: null,
  aboutImageUrl: null,
  whatsappNumber: null,
  sizeChartImageUrl: null,
  customFitNote: null,
  shippingText: null,
  returnsText: null,
  showTestBanner: true,
  heroLayout: null,
  heroFocal: null,
  heroHeight: null,
  heroEyebrow: null,
  heroSlides: null,
  heroAutoplaySeconds: null,
  theme: {
    accent: null,
    accentContrast: null,
    highlight: null,
    canvas: null,
    surface: null,
    ink: null,
    muted: null,
    line: null,
    radius: null,
    headingFont: null,
    bodyFont: null,
    headerLogoHeight: null,
    announcementStyle: null,
  },
  seo: null,
  listingPublishableKey: null,
  primaryHost: null,
  redirectHosts: [],
});

type SiteConfigOverlay = ReturnType<typeof SiteConfigOverlayResult.parse>;

// Overlays a parsed site-config payload on the env-based defaults.
const applyOverlay = (
  overlay: SiteConfigOverlay,
  defaults: SiteConfig,
): SiteConfig => ({
  storeName: overlay.storeName || defaults.storeName,
  announcementMessage:
    overlay.announcementMessage ?? defaults.announcementMessage,
  heroHeading: overlay.heroHeading || defaults.heroHeading,
  heroSubheading: overlay.heroSubheading || defaults.heroSubheading,
  logoUrl: overlay.logoUrl || defaults.logoUrl,
  faviconUrl: overlay.faviconUrl || defaults.faviconUrl,
  heroImageUrl: overlay.heroImageUrl || defaults.heroImageUrl,
  heroImageAlt: overlay.heroImageAlt || defaults.heroImageAlt,
  aboutImageUrl: overlay.aboutImageUrl || defaults.aboutImageUrl,
  whatsappNumber: overlay.whatsappNumber || defaults.whatsappNumber,
  sizeChartImageUrl: overlay.sizeChartImageUrl || defaults.sizeChartImageUrl,
  customFitNote: overlay.customFitNote || defaults.customFitNote,
  shippingText: overlay.shippingText || defaults.shippingText,
  returnsText: overlay.returnsText || defaults.returnsText,
  showTestBanner: overlay.showTestBanner ?? defaults.showTestBanner,
  heroLayout: overlay.heroLayout || defaults.heroLayout,
  heroFocal: overlay.heroFocal || defaults.heroFocal,
  heroHeight: overlay.heroHeight || defaults.heroHeight,
  heroEyebrow: overlay.heroEyebrow || defaults.heroEyebrow,
  heroSlides: overlay.heroSlides ?? defaults.heroSlides,
  heroAutoplaySeconds:
    overlay.heroAutoplaySeconds ?? defaults.heroAutoplaySeconds,
  theme: {
    accent: overlay.theme?.accent ?? null,
    accentContrast: overlay.theme?.accentContrast ?? null,
    highlight: overlay.theme?.highlight ?? null,
    canvas: overlay.theme?.canvas ?? null,
    surface: overlay.theme?.surface ?? null,
    ink: overlay.theme?.ink ?? null,
    muted: overlay.theme?.muted ?? null,
    line: overlay.theme?.line ?? null,
    radius: overlay.theme?.radius ?? null,
    headingFont: overlay.theme?.headingFont ?? null,
    bodyFont: overlay.theme?.bodyFont ?? null,
    headerLogoHeight: overlay.theme?.headerLogoHeight ?? null,
    announcementStyle: overlay.theme?.announcementStyle ?? null,
  },
  seo:
    overlay.seo?.reviewStatus === "approved"
      ? {
          profile: overlay.seo.profile,
        }
      : null,
  listingPublishableKey: overlay.listingPublishableKey ?? null,
  primaryHost: overlay.primaryHost ?? null,
  redirectHosts: overlay.redirectHosts ?? [],
});

type SiteConfigSource = "snapshot" | "route";

// Fetches one site-config JSON source and overlays it on the defaults.
// Returns `null` (after logging) on any failure — network error, timeout,
// non-2xx, bad JSON, schema mismatch — so the caller can try the next
// source. Never throws.
const loadFromSource = async (
  source: SiteConfigSource,
  url: string,
  defaults: SiteConfig,
): Promise<SiteConfig | null> => {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      console.error(
        `[site-config] GET source=${source} host=${describeSiteConfigUrl(url)} status=${response.status}.`,
      );
      return null;
    }

    return applyOverlay(
      SiteConfigOverlayResult.parse(await response.json()),
      defaults,
    );
  } catch (error) {
    console.error(
      `[site-config] Failed to fetch/parse source=${source} host=${describeSiteConfigUrl(url)}.`,
      error,
    );
    return null;
  }
};

// Resolves the site config from, in order:
//   1. the static snapshot (`PUBLIC_SITE_CONFIG_SNAPSHOT_URL`, CDN-served,
//      so the live path does not depend on the store builder being up);
//   2. the builder's site-config route (`PUBLIC_SITE_CONFIG_URL`);
//   3. the env-based defaults.
// A source that is unset is skipped; one that fails falls through to the
// next. Never throws.
//
// Falling back is intentional (a storefront should stay up even if the
// config endpoint is down), but doing so *silently* turns a misconfigured
// or unreachable URL into an invisible failure — the storefront just
// quietly renders defaults (no hero, generic store name) forever, with
// nothing in the logs to explain why. Log every fallback path so a bad
// URL/outage is diagnosable from server logs instead of looking like "the
// feature doesn't work".
const fetchSiteConfig = async (): Promise<SiteConfig> => {
  const defaults = envDefaults();

  if (config.siteConfigSnapshotUrl) {
    const fromSnapshot = await loadFromSource(
      "snapshot",
      config.siteConfigSnapshotUrl,
      defaults,
    );
    if (fromSnapshot) return fromSnapshot;
  }

  if (config.siteConfigUrl) {
    const fromRoute = await loadFromSource(
      "route",
      config.siteConfigUrl,
      defaults,
    );
    if (fromRoute) return fromRoute;
  }

  console.error("[site-config] No source usable; falling back to env defaults.");
  return defaults;
};

// Returns the effective site config for the current request, backed by a
// short in-memory TTL cache (module-scoped, so it's shared across the
// components rendered within/across requests on the same server instance)
// to avoid re-fetching on every component that reads it.
export const getSiteConfig = async (): Promise<SiteConfig> => {
  if (!config.siteConfigUrl && !config.siteConfigSnapshotUrl) {
    return envDefaults();
  }

  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.value;
  if (inFlight) return inFlight;

  inFlight = fetchSiteConfig().then((value) => {
    cached = { value, expiresAt: Date.now() + TTL_MS };
    inFlight = null;
    return value;
  });

  return inFlight;
};
