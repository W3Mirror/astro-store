// Canonical host handling (spec: ecomm-ai
// `.agents/tasks/2026-12-10/02-mykivo-storefront-hosts`, section 7.2).
//
// The platform serves one store on several hosts: its permanent
// `{shop}.mykivo.store` host, its `{project}.vercel.app` host and, when the
// merchant connected one, a custom domain. The site config names the ONE
// primary host (`primaryHost`) and the platform hosts that must move to it
// (`redirectHosts`). Everything here is pure so it can be tested without
// Astro.
//
// Safety rules, all enforced in `canonicalRedirectTarget`:
// - only GET/HEAD are redirected (Astro checks a POST's origin before any
//   middleware runs, and a redirected POST would lose its body);
// - only a host that is explicitly listed in `redirectHosts` is redirected,
//   never "any host that is not primary". A deployment URL
//   (`xyz-git-abc.vercel.app`, used by publish verification) is never listed,
//   and neither is a custom domain, so a redirect loop is impossible;
// - a request whose forwarded host was not honoured is never redirected;
// - the test site's config only ever names the test site's own hosts, so a
//   test host can never redirect to the live host.

/** The part of the site config these helpers read (older payloads omit both). */
export interface CanonicalHostConfig {
  primaryHost: string | null;
  redirectHosts: string[];
}

export interface CanonicalRedirectInput extends CanonicalHostConfig {
  /** The visitor-facing host, with or without a port. */
  host: string;
  method: string;
  pathname: string;
  search: string;
  /**
   * The raw `x-forwarded-host` header, when the request carried one. If it
   * names a different host than `host`, Astro did not accept it (the
   * `allowedDomains` check failed), so `host` is the proxy's upstream host
   * rather than the visitor's and redirecting on it could loop.
   */
  forwardedHost?: string | null;
}

const normalizeHost = (host: string): string =>
  host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");

const REDIRECTABLE_METHODS = new Set(["GET", "HEAD"]);

/**
 * The URL to 301 to, or `null` when the request must be served as is.
 * Pathname and query string are preserved.
 */
export const canonicalRedirectTarget = (
  input: CanonicalRedirectInput,
): string | null => {
  if (!REDIRECTABLE_METHODS.has(input.method.toUpperCase())) return null;
  if (!input.primaryHost) return null;

  const primary = normalizeHost(input.primaryHost);
  const host = normalizeHost(input.host);
  if (!primary || !host || host === primary) return null;

  const forwarded = input.forwardedHost?.split(",")[0];
  if (forwarded && normalizeHost(forwarded) !== host) return null;

  const redirectHosts = input.redirectHosts.map(normalizeHost);
  // The primary host can never be a redirect source, even if a payload
  // lists it by mistake: that would be a loop.
  if (redirectHosts.includes(primary)) return null;
  if (!redirectHosts.includes(host)) return null;

  return `https://${primary}${input.pathname}${input.search}`;
};

/**
 * The origin canonical tags, sitemaps and robots.txt should advertise:
 * `https://{primaryHost}` when the site config names one, else the origin the
 * request arrived on.
 */
export const canonicalOrigin = (
  site: { primaryHost: string | null } | null | undefined,
  url: URL,
): string =>
  site?.primaryHost ? `https://${normalizeHost(site.primaryHost)}` : url.origin;

// Cheap precheck for the middleware: custom domains never redirect, so a
// request on one skips the site-config read entirely.
export const isRedirectCandidateHost = (host: string): boolean => {
  const normalized = normalizeHost(host);
  return (
    normalized.endsWith(".vercel.app") || normalized.endsWith(".mykivo.store")
  );
};
