// Client side glue between the storefront's own cart (the `cart` store in
// `stores/cart.ts`, persisted in localStorage) and the Ajax Cart routes
// (`pages/cart.js.ts`, `pages/cart/*.js.ts`, `utils/ajax-cart.ts`).
//
// The Ajax Cart runs on the server and cannot read localStorage, so the
// Medusa cart id is mirrored into the `kivo_cart_id` cookie. A cart created
// by `/cart/add.js` (Alton's panel) writes the same cookie, and the store
// picks it up here. Alton fires `alton-cart-changed` after it changes the
// cart; the store listens so its own count and drawer are not stale.

/** The cookie that carries the Medusa cart id between the UI and the Ajax Cart. */
export const CART_COOKIE_NAME = "kivo_cart_id";

/** One year, like Medusa's own storefront starters. */
export const CART_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/** Alton dispatches this after it changes the cart (spec 5.6). */
export const ALTON_CART_CHANGED_EVENT = "alton-cart-changed";

const COOKIE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

type CookieDocument = { cookie: string };

const browserDocument = (): CookieDocument | null =>
  typeof document === "undefined" ? null : document;

/** The cart id in the `kivo_cart_id` cookie, or null. */
export function readCartCookie(
  target: CookieDocument | null = browserDocument(),
): string | null {
  if (!target) return null;
  for (const part of target.cookie.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== CART_COOKIE_NAME) continue;
    const value = decodeURIComponent(part.slice(index + 1).trim());
    return COOKIE_ID_PATTERN.test(value) ? value : null;
  }
  return null;
}

/** Writes the cookie (HttpOnly is false on purpose: the client store writes it). */
export function writeCartCookie(
  cartId: string,
  target: CookieDocument | null = browserDocument(),
  secure: boolean = typeof location !== "undefined" &&
    location.protocol === "https:",
): void {
  if (!target || !COOKIE_ID_PATTERN.test(cartId)) return;
  target.cookie = `${CART_COOKIE_NAME}=${encodeURIComponent(cartId)}; Path=/; Max-Age=${CART_COOKIE_MAX_AGE}; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function clearCartCookie(
  target: CookieDocument | null = browserDocument(),
): void {
  if (!target) return;
  target.cookie = `${CART_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`;
}

type EventTargetLike = {
  addEventListener(
    type: string,
    listener: (event: Event) => void,
    options?: boolean | { capture?: boolean },
  ): void;
  removeEventListener(
    type: string,
    listener: (event: Event) => void,
    options?: boolean | { capture?: boolean },
  ): void;
};

/**
 * Calls `onChange` once for every `alton-cart-changed`, whether Alton
 * dispatches it on `document` or on `window`, and whether or not it bubbles
 * (a capturing listener on `window` sees both). Returns the unsubscribe.
 */
export function listenForAltonCartChanges(
  onChange: () => void,
  target: EventTargetLike | null = typeof window === "undefined"
    ? null
    : window,
): () => void {
  if (!target) return () => {};
  const seen = new WeakSet<Event>();
  const listener = (event: Event) => {
    if (seen.has(event)) return;
    seen.add(event);
    onChange();
  };
  target.addEventListener(ALTON_CART_CHANGED_EVENT, listener, true);
  return () =>
    target.removeEventListener(ALTON_CART_CHANGED_EVENT, listener, true);
}
