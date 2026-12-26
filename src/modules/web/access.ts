/**
 * What a website session may reach (RULES WB2, D-151): a list, and nothing
 * that is not on it.
 *
 * The website shows a member their account and lets them shop, keep a
 * wishlist and log food — the things the owner asked for. It is not a
 * second app: it cannot upload steps, attest a device, change how the
 * account signs in, change its email or phone, or delete it. Those stay
 * where the member's proofs are, on the phone. Listing what is allowed,
 * rather than what is not, means a route added to the API next month is
 * closed to the browser until somebody decides otherwise.
 *
 * Paths are matched on the full path the request was made to, query left
 * off, so a router mounted under a prefix cannot change what matches.
 */
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const ID = '[^/]+';

/** Reads: the account and everything it has done. */
const READS: string[] = [
  '/v1/me',
  '/v1/me/profile',
  '/v1/me/settings',
  '/v1/me/sign-in-methods',
  '/v1/me/sessions',
  '/v1/me/devices',
  '/v1/me/notification-preferences',
  '/v1/me/addresses',
  '/v1/me/delivery-preferences',
  `/v1/postal-codes/${ID}`,
  '/v1/wallet',
  '/v1/wallet/transactions',
  '/v1/wallet/earn-rules',
  '/v1/activity/today',
  '/v1/activity/weekly',
  '/v1/activity/day',
  '/v1/activity/range',
  '/v1/activity/goal',
  '/v1/streak',
  '/v1/streak/history',
  '/v1/challenges',
  `/v1/challenges/${ID}`,
  '/v1/achievements',
  `/v1/achievements/${ID}`,
  '/v1/leaderboard',
  '/v1/leaderboard/history',
  '/v1/leaderboard/reward-tiers',
  '/v1/notifications',
  '/v1/notifications/counts',
  '/v1/orders',
  '/v1/orders/count',
  `/v1/orders/${ID}`,
  '/v1/shop/items',
  '/v1/shop/suggestions',
  '/v1/shop/categories',
  '/v1/shop/config',
  '/v1/shop/ads',
  `/v1/shop/items/${ID}`,
  `/v1/shop/items/${ID}/related`,
  `/v1/shop/items/${ID}/delivery`,
  `/v1/shop/items/${ID}/reviews`,
  `/v1/shop/items/${ID}/questions`,
  '/v1/cart',
  '/v1/wishlist',
  '/v1/wishlist/ids',
  '/v1/nutrition/day',
  '/v1/nutrition/days',
  '/v1/nutrition/profile',
  '/v1/nutrition/suggestions',
  '/v1/foods',
  '/v1/foods/library',
  '/v1/foods/quick-add',
  '/v1/diet-plan',
  '/v1/diet-plan/days',
  '/v1/hydration/today',
  '/v1/hydration/day',
  '/v1/hydration/days',
  '/v1/hydration/stats',
  '/v1/vitals/latest',
  '/v1/health/score',
  '/v1/workouts',
  '/v1/referrals/me',
  '/v1/support/home',
  '/v1/support/faqs',
  '/v1/support/guide',
  '/v1/support/tickets',
  `/v1/support/tickets/${ID}`,
  '/v1/web/sessions',
];

/**
 * Writes: the few the owner asked the website to make, each of which the
 * app picks up from the server on its next read (and is told to, RULES WB3).
 */
const WRITES: [Method, string][] = [
  ['POST', `/v1/notifications/${ID}/read`],
  ['POST', '/v1/notifications/read-all'],
  ['PUT', '/v1/cart/lines'],
  ['DELETE', `/v1/cart/lines/${ID}`],
  ['DELETE', '/v1/cart'],
  ['PUT', '/v1/cart/coupon'],
  ['DELETE', '/v1/cart/coupon'],
  ['PUT', `/v1/wishlist/${ID}`],
  ['DELETE', `/v1/wishlist/${ID}`],
  ['POST', '/v1/checkout/quote'],
  ['POST', '/v1/checkout'],
  ['POST', '/v1/me/addresses'],
  ['POST', '/v1/nutrition/entries'],
  ['DELETE', `/v1/nutrition/entries/${ID}`],
  ['POST', '/v1/hydration/entries'],
  ['POST', `/v1/shop/banners/${ID}/tap`],
  ['POST', '/v1/web/auth/sign-out'],
  ['DELETE', `/v1/web/sessions/${ID}`],
];

const compile = (path: string) => new RegExp(`^${path}/?$`);

const RULES: { method: Method; pattern: RegExp }[] = [
  ...READS.map(path => ({ method: 'GET' as const, pattern: compile(path) })),
  ...WRITES.map(([method, path]) => ({ method, pattern: compile(path) })),
];

/** The path a request was made to, without its query. */
export function pathOf(originalUrl: string): string {
  const mark = originalUrl.indexOf('?');
  return mark < 0 ? originalUrl : originalUrl.slice(0, mark);
}

/** Whether a website session may make this request (RULES WB2). HEAD reads as GET. */
export function webAllows(method: string, path: string): boolean {
  const asked = (method === 'HEAD' ? 'GET' : method).toUpperCase();
  return RULES.some(rule => rule.method === asked && rule.pattern.test(path));
}

/**
 * What a website write changed, in the words the app refreshes by
 * (RULES WB3): the phone re-reads those caches when it is told.
 */
export type SyncPart = 'cart' | 'wishlist' | 'orders' | 'wallet' | 'addresses' | 'nutrition' | 'hydration' | 'notifications';

export function syncPartsFor(method: string, path: string): SyncPart[] {
  if (method === 'GET' || method === 'HEAD') return [];
  if (path.startsWith('/v1/cart')) return ['cart'];
  if (path.startsWith('/v1/wishlist')) return ['wishlist'];
  if (path === '/v1/checkout' || path === '/v1/checkout/') return ['cart', 'orders', 'wallet'];
  if (path.startsWith('/v1/me/addresses')) return ['addresses'];
  if (path.startsWith('/v1/nutrition')) return ['nutrition'];
  if (path.startsWith('/v1/hydration')) return ['hydration'];
  if (path.startsWith('/v1/notifications')) return ['notifications'];
  return [];
}
