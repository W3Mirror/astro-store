import type { APIRoute } from "astro";
import {
  ajaxCartServiceFromConfig,
  handleAjaxCart,
} from "../../utils/ajax-cart";

// Ajax Cart: /cart/change.js (see `utils/ajax-cart.ts`). `ALL` so a wrong method
// answers 405 with the JSON error shape instead of Astro's 404.
export const prerender = false;

export const ALL: APIRoute = async ({ request, cookies }) =>
  handleAjaxCart(
    "change",
    { request, cookies },
    await ajaxCartServiceFromConfig(),
  );
