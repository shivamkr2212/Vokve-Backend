import { offeredMethods, PAYMENT_METHODS } from '../lib/payments.js';
import { APP_HOME_SECTION_IDS, PRODUCT_PAGE_SECTION_IDS, supportCategorySchema, supportIconSchema, supportTintSchema, supportTopicKindSchema } from '../contracts/index.js';
import { COIN_SOURCES } from '../modules/economy/models.js';
import { appIconKeys } from '../modules/devices/appIcons.js';
import { AppConfigModel } from '../modules/platform/models.js';
import { CONFIG_DEFAULTS, type AppConfig } from './defaults.js';

/**
 * Remote config: `app_config` documents override the defaults key by key.
 * Cached in memory for a short window so a hot path never waits on a read;
 * `invalidate()` after an admin write.
 */
const TTL_MS = 30_000;
let cached: { at: number; value: AppConfig } | null = null;
/**
 * The read in flight, shared (D-143): at the moment the cache runs out every
 * request in progress would otherwise start its own read of `app_config` —
 * hundreds at once in a busy minute. `generation` moves on each
 * `invalidateConfig()`, so a read that started before an admin write cannot
 * put the old values back after it.
 */
let loading: { generation: number; value: Promise<AppConfig> } | null = null;
let generation = 0;

/**
 * Exported for the admin config writer, which has to know what a patch
 * *would* produce before it writes it: `validate()` runs on read, so an
 * invalid document would not fail the write that caused it — it would fail
 * every `getConfig()` in the process, for every member, until somebody
 * worked out which key did it.
 */
export function deepMerge<T>(base: T, patch: unknown): T {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return (patch === undefined ? base : patch) as T;
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    out[k] = deepMerge(out[k], v);
  }
  return out as T;
}

export async function getConfig(): Promise<AppConfig> {
  if (cached && Date.now() - cached.at < TTL_MS) {
    return cached.value;
  }
  if (loading && loading.generation === generation) return loading.value;
  const mine = generation;
  const value = readConfig().then(
    read => {
      if (mine === generation) cached = { at: Date.now(), value: read };
      return read;
    },
  );
  const entry = { generation: mine, value };
  loading = entry;
  const done = () => {
    if (loading === entry) loading = null;
  };
  value.then(done, done);
  return value;
}

async function readConfig(): Promise<AppConfig> {
  const docs = await AppConfigModel.find().lean();
  let value: AppConfig = structuredClone(CONFIG_DEFAULTS);
  for (const doc of docs) {
    value = deepMerge(value, { [String(doc._id)]: doc.value });
  }
  validate(value);
  return value;
}

export function invalidateConfig(): void {
  cached = null;
  loading = null;
  generation += 1;
}

/**
 * Would this config be accepted on the next read? Throws the same error
 * `getConfig()` would, so a write can be refused with it instead.
 */
export function assertConfigValid(config: AppConfig): void {
  validate(config);
}

/**
 * RULES E8c: no per-source cap may exceed the daily ceiling. A step goal
 * range a member could not pick from (D-55). And a shop that could not
 * take payment (D-59, D-62): an unknown mode, coin shares outside 0–1 with
 * the floor above the ceiling, an unknown payment method, or a menu of
 * methods the mode leaves empty — a shop nobody could pay. And a returns
 * window or a tracking link an order page could not honour.
 */
/** The most `PATCH /me/settings` lets a member set their water goal to. */
const MAX_WATER_GOAL_ML = 8_000;

const SUPPORT_TOPIC_KINDS: readonly string[] = supportTopicKindSchema.options;
const SUPPORT_ICONS: readonly string[] = supportIconSchema.options;
const SUPPORT_TINTS: readonly string[] = supportTintSchema.options;
const SUPPORT_CATEGORIES: readonly string[] = supportCategorySchema.options;

function validate(config: AppConfig): void {
  const popups = config.popups;
  if (!['single', 'carousel', 'rotate'].includes(popups.mode)) {
    throw new Error(`popups.mode (${String(popups.mode)}) must be single, carousel or rotate`);
  }
  const whole = (value: number, min: number, max: number, key: string) => {
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`popups.${key} (${value}) must be a whole number from ${min} to ${max}`);
    }
  };
  whole(popups.maxPerOpen, 1, 5, 'maxPerOpen');
  whole(popups.autoAdvanceSeconds, 0, 30, 'autoAdvanceSeconds');
  whole(popups.minMinutesBetween, 0, 7 * 24 * 60, 'minMinutesBetween');
  whole(popups.resumeAfterMinutes, 0, 24 * 60, 'resumeAfterMinutes');
  whole(popups.newMemberQuietHours, 0, 24 * 30, 'newMemberQuietHours');
  const automations = config.automations;
  if (!Number.isInteger(automations.maxPerDay) || automations.maxPerDay < 1 || automations.maxPerDay > 10) {
    throw new Error(`automations.maxPerDay (${automations.maxPerDay}) must be a whole number from 1 to 10`);
  }
  if (!Number.isInteger(automations.activeWithinDays) || automations.activeWithinDays < 1 || automations.activeWithinDays > 365) {
    throw new Error(`automations.activeWithinDays (${automations.activeWithinDays}) must be a whole number from 1 to 365`);
  }
  for (const [source, cap] of Object.entries(config.coins.sourceCaps)) {
    if (cap > config.coins.dailyCap) {
      throw new Error(`coins.sourceCaps.${source} (${cap}) exceeds coins.dailyCap (${config.coins.dailyCap})`);
    }
  }
  // The history's chips are source names the app has a glyph and a label
  // for, so a typo here is a chip the app cannot draw. Caught on the way in
  // rather than on the phone, and the message names what is allowed.
  const notSources = config.coins.historyFilters.filter(
    source => !(COIN_SOURCES as readonly string[]).includes(source),
  );
  if (notSources.length > 0) {
    throw new Error(
      `coins.historyFilters: ${notSources.join(', ')} — not a coin source. One of ${COIN_SOURCES.join(', ')}.`,
    );
  }
  if (new Set(config.coins.historyFilters).size !== config.coins.historyFilters.length) {
    throw new Error('coins.historyFilters: the same source twice would draw the same chip twice');
  }

  const { min, max, increment } = config.activity.goal;
  if (!(min > 0 && min < max && increment > 0)) {
    throw new Error(`activity.goal: ${min}–${max} by ${increment} is not a range a goal can be set in`);
  }
  // The fraud ladder has to climb too (RULES A24, A25): a day that is
  // flagged, then one that is refused. The wrong way round and a day would
  // be refused before anybody was ever warned about it.
  const t = config.activity.thresholds;
  if (t.impossibleDailySteps <= t.maxDailySteps) {
    throw new Error(
      `activity.thresholds.impossibleDailySteps (${t.impossibleDailySteps}) must be above maxDailySteps (${t.maxDailySteps})`,
    );
  }
  if (!(t.maxStepsPerMinute > 0)) {
    throw new Error('activity.thresholds.maxStepsPerMinute must be above zero');
  }
  // The nudge ladder has to climb too (RULES A28): the silent push first,
  // the member told only after it has had time to fail. The wrong way round
  // and somebody who missed one upload would be notified about it before
  // the sync that would have fixed it was ever attempted.
  const nudge = config.activity.syncNudge;
  if (nudge.remindAfterHours < nudge.silentAfterHours) {
    throw new Error(
      `activity.syncNudge.remindAfterHours (${nudge.remindAfterHours}) is below silentAfterHours (${nudge.silentAfterHours})`,
    );
  }
  if (!(nudge.cooldownHours > 0 && nudge.batch > 0)) {
    throw new Error('activity.syncNudge: cooldownHours and batch must both be above zero');
  }
  if (!(t.unaccountedShare > 0 && t.unaccountedShare <= 1)) {
    throw new Error(`activity.thresholds.unaccountedShare (${t.unaccountedShare}) must sit inside 0–1`);
  }
  if (t.unaccountedShareHard !== null && t.unaccountedShareHard < t.unaccountedShare) {
    throw new Error(
      `activity.thresholds.unaccountedShareHard (${t.unaccountedShareHard}) is below unaccountedShare (${t.unaccountedShare})`,
    );
  }
  if (!(t.motion.absentScore >= 0 && t.motion.absentScore <= 100)) {
    throw new Error(`activity.thresholds.motion.absentScore (${t.motion.absentScore}) must be a score, 0–100`);
  }
  // A sample under the walking band is read as a stride only above half of
  // it (D-139), so the band has to be there to halve.
  if (!(t.motion.walkMinHz > 0 && t.motion.walkMinHz < t.motion.walkMaxHz)) {
    throw new Error(
      `activity.thresholds.motion.walkMinHz (${t.motion.walkMinHz}) must be above 0 and below walkMaxHz (${t.motion.walkMaxHz})`,
    );
  }
  if (!(t.motion.shakeHardShare > 0 && t.motion.shakeHardShare <= 1)) {
    throw new Error(`activity.thresholds.motion.shakeHardShare (${t.motion.shakeHardShare}) must sit inside 0–1, above 0`);
  }
  if (!Number.isInteger(t.motion.minWindowSteps) || t.motion.minWindowSteps < 1) {
    throw new Error(`activity.thresholds.motion.minWindowSteps (${t.motion.minWindowSteps}) must be a whole number, at least 1`);
  }
  // The water ladder has to climb (RULES Y1b): a single drink, then the ask,
  // then the health note, then the refusal. Out of order, a member could be
  // refused a day they were never warned about — or, worse, have their own
  // 8 L goal be unreachable, since that is the most `/me/settings` allows.
  const water = config.hydration;
  const ladder: [string, number][] = [
    ['maxMl', water.maxMl],
    ['confirmAboveMl', water.confirmAboveMl],
    ['cautionAboveMl', water.cautionAboveMl],
    ['maxDailyMl', water.maxDailyMl],
  ];
  for (let i = 1; i < ladder.length; i += 1) {
    const [name, value] = ladder[i];
    const [below, lower] = ladder[i - 1];
    if (value < lower) {
      throw new Error(`hydration.${name} (${value}) is below hydration.${below} (${lower})`);
    }
  }
  if (water.maxDailyMl < MAX_WATER_GOAL_ML) {
    throw new Error(
      `hydration.maxDailyMl (${water.maxDailyMl}) is below the largest goal a member may set (${MAX_WATER_GOAL_ML}), so their own goal could not be logged`,
    );
  }
  if (water.minMl <= 0 || water.minMl > water.maxMl) {
    throw new Error(`hydration: ${water.minMl}–${water.maxMl} ml is not a range a drink can be in`);
  }
  if (water.hourlyMl <= 0 || water.hourlyMinutes <= 0) {
    throw new Error('hydration.hourlyMl and hourlyMinutes must both be above zero');
  }
  // The reminder caps (RULES Y5): a block that may hold nothing, or more
  // than the whole plan, is a cap the app and the server would read two
  // different ways.
  if (!(water.maxRemindersPerSlot > 0 && water.maxRemindersPerSlot <= water.maxReminders)) {
    throw new Error(
      `hydration.maxRemindersPerSlot (${water.maxRemindersPerSlot}) must be above zero and no more than maxReminders (${water.maxReminders})`,
    );
  }
  if (water.reminderPushTtlSeconds <= 0) {
    throw new Error('hydration.reminderPushTtlSeconds must be above zero — a reminder push with no life left is never sent');
  }
  if (water.reminderCatchUpMinutes < 0) {
    throw new Error('hydration.reminderCatchUpMinutes cannot be negative');
  }
  // A block is a part of the day, so the times a new member starts with have
  // to be in it: the app pins each block's picker to the half named in
  // `reminderSlotPeriods`, and a default plan that broke that would ship
  // every new member a chip they could not have set themselves.
  for (const [slot, half] of Object.entries(water.reminderSlotPeriods)) {
    if (!['am', 'pm', 'any'].includes(half)) {
      throw new Error(`hydration.reminderSlotPeriods.${slot}: '${half}' is not one of am, pm, any`);
    }
  }
  for (const slot of ['morning', 'afternoon', 'evening'] as const) {
    const half = water.reminderSlotPeriods[slot];
    const times = water.defaultPlan.times[slot] ?? [];
    if (times.length > water.maxRemindersPerSlot) {
      throw new Error(
        `hydration.defaultPlan.times.${slot} holds ${times.length} times, above maxRemindersPerSlot (${water.maxRemindersPerSlot})`,
      );
    }
    if (half === 'any') continue;
    for (const time of times) {
      const hours = Number(time.slice(0, 2));
      const isAm = hours < 12;
      if (!Number.isFinite(hours) || isAm !== (half === 'am')) {
        throw new Error(
          `hydration.defaultPlan.times.${slot}: '${time}' is not a ${half.toUpperCase()} time, and hydration.reminderSlotPeriods.${slot} is ${half.toUpperCase()}`,
        );
      }
    }
  }
  // A challenge's own grace is money too (RULES C4): zero drops the late
  // sync that closes a day, and a figure past `activity.maxAgeDays` pays a
  // whole backfill at once, which is the thing the grace exists to stop.
  const grace = config.challenges.payGraceHours;
  if (!(grace >= 0) || !Number.isFinite(grace)) {
    throw new Error(`challenges.payGraceHours (${grace}) is a number of hours, 0 or more`);
  }
  if (grace > config.activity.maxAgeDays * 24) {
    throw new Error(
      `challenges.payGraceHours (${grace}) outlives the ingest window (activity.maxAgeDays ${config.activity.maxAgeDays} days):` +
        ' every day a phone can still send would pay, which is the backfill this grace is here to refuse',
    );
  }
  // The prize ladder (RULES L7). This one is money: `tierFor` takes the
  // *first* tier whose range holds a rank, so two ranges over the same place
  // is an ambiguity nobody would see until a Monday paid the wrong figure,
  // and a gap between them is a rank that silently wins nothing while the one
  // below it does. A ladder is therefore: starts at 1, each rung continuing
  // where the last ended.
  const board = config.leaderboard;
  let previous = 0;
  for (const [index, tier] of board.tiers.entries()) {
    const where = `leaderboard.tiers[${index}]`;
    if (!(Number.isInteger(tier.fromRank) && Number.isInteger(tier.toRank))) {
      throw new Error(`${where}: ranks are whole places, not ${tier.fromRank}–${tier.toRank}`);
    }
    if (tier.fromRank < 1 || tier.toRank < tier.fromRank) {
      throw new Error(`${where}: ${tier.fromRank}–${tier.toRank} is not a range of places`);
    }
    if (tier.fromRank !== previous + 1) {
      throw new Error(
        previous === 0
          ? `${where}: the ladder has to start at place 1, not ${tier.fromRank}`
          : `${where}: places ${previous + 1}–${tier.fromRank - 1} would win nothing while ${tier.fromRank}–${tier.toRank} does. Each rung continues where the last ended.`,
      );
    }
    if (!(tier.coins >= 0) || !Number.isInteger(tier.coins)) {
      throw new Error(`${where}.coins (${tier.coins}) is not a number of coins`);
    }
    if (tier.perks.some(perk => perk.trim().length === 0)) {
      throw new Error(`${where}.perks holds an empty line`);
    }
    previous = tier.toRank;
  }
  if (!(board.score.stepsPerPoint >= 1)) {
    throw new Error('leaderboard.score.stepsPerPoint must be at least 1 — a point per zero steps is every member on the same score');
  }
  if (board.score.perWorkout < 0 || board.score.perChallenge < 0) {
    throw new Error('leaderboard.score: a workout or a challenge cannot be worth negative points');
  }
  if (!(board.boardSize >= 1)) {
    throw new Error('leaderboard.boardSize must be at least 1');
  }
  if (board.closeAfterHours < 0 || board.closeAfterHours > 23) {
    throw new Error(`leaderboard.closeAfterHours (${board.closeAfterHours}) is hours into Monday, so 0–23`);
  }
  // The words the screen says (D-89). Empty copy is a blank card, and the
  // app draws whatever is here without a release to correct it.
  if (board.howItWorks.length === 0) {
    throw new Error('leaderboard.howItWorks: the How it works tab would be empty');
  }
  for (const [index, step] of board.howItWorks.entries()) {
    if (step.title.trim().length === 0 || step.detail.trim().length === 0) {
      throw new Error(`leaderboard.howItWorks[${index}]: a step needs both a title and a detail`);
    }
  }
  for (const [key, line] of Object.entries(board.banner)) {
    if (String(line).trim().length === 0) {
      throw new Error(`leaderboard.banner.${key} is empty, and the app draws the banner whatever is in it`);
    }
  }
  if (board.note.trim().length === 0) {
    throw new Error('leaderboard.note is empty — it is the line under the prize ladder');
  }
  // A week that paid nothing has to be able to say why (D-90). An empty
  // reason is a zero with no explanation, which reads as money kept.
  for (const outcome of ['paid', 'held', 'skipped', 'none'] as const) {
    if (String(board.outcomes[outcome] ?? '').trim().length === 0) {
      throw new Error(`leaderboard.outcomes.${outcome} is empty — a closed week would state a figure and no reason`);
    }
  }

  const { paymentMode, coinShareMin, coinShareMax } = config.commerce;
  if (!['coins', 'money', 'mixed'].includes(paymentMode)) {
    throw new Error(`commerce.paymentMode: '${paymentMode}' is not one of coins, money, mixed`);
  }
  if (!(coinShareMin >= 0 && coinShareMin <= coinShareMax && coinShareMax <= 1)) {
    throw new Error(`commerce.coinShareMin–coinShareMax: ${coinShareMin}–${coinShareMax} must sit inside 0–1, the floor not above the ceiling`);
  }
  const methods = config.commerce.paymentMethods;
  const unknown = methods.filter(m => !(PAYMENT_METHODS as readonly string[]).includes(m));
  if (unknown.length > 0) {
    throw new Error(`commerce.paymentMethods: ${unknown.join(', ')} is not one of ${PAYMENT_METHODS.join(', ')}`);
  }
  if (offeredMethods(paymentMode as 'coins' | 'money' | 'mixed', methods).length === 0) {
    throw new Error(`commerce.paymentMethods: [${methods.join(', ')}] leaves a '${paymentMode}' shop with no way to pay`);
  }
  // A help row the app cannot draw is a blank tile on a member's screen,
  // and a row that opens nothing is a dead end (RULES P12).
  for (const topic of config.support.topics) {
    if (!SUPPORT_TOPIC_KINDS.includes(topic.kind)) {
      throw new Error(`support.topics[${topic.id}].kind: '${topic.kind}' is not one of ${SUPPORT_TOPIC_KINDS.join(', ')}`);
    }
    if (!SUPPORT_ICONS.includes(topic.icon)) {
      throw new Error(`support.topics[${topic.id}].icon: '${topic.icon}' is not one of ${SUPPORT_ICONS.join(', ')}`);
    }
    if (!SUPPORT_TINTS.includes(topic.tint)) {
      throw new Error(`support.topics[${topic.id}].tint: '${topic.tint}' is not one of ${SUPPORT_TINTS.join(', ')}`);
    }
    if (topic.category !== null && !SUPPORT_CATEGORIES.includes(topic.category)) {
      throw new Error(`support.topics[${topic.id}].category: '${topic.category}' is not one of ${SUPPORT_CATEGORIES.join(', ')}`);
    }
  }
  const { returnWindowDays, trackingUrlTemplate } = config.commerce;
  if (!(Number.isInteger(returnWindowDays) && returnWindowDays >= 0)) {
    throw new Error(`commerce.returnWindowDays: ${returnWindowDays} is not a whole number of days`);
  }
  // A template without the reference would send every member to one page,
  // which reads as tracking and is not.
  if (trackingUrlTemplate !== null && !trackingUrlTemplate.includes('{ref}')) {
    throw new Error("commerce.trackingUrlTemplate: must hold '{ref}', the order's tracking reference");
  }
  validateDeliveryZones(config.commerce);
  validateAppIcon(config.app.icon);
  validateHome(config.home);
  validateProductPage(config.productPage);
  validateShopAds(config.shopAds);
}

/**
 * Delivery by PIN code (D-130). A zone has to say something a member can
 * be promised: a window that runs forwards, and prefixes that are digits.
 * The shop-wide window is checked with them, since it is the fallback.
 */
function validateDeliveryZones(commerce: AppConfig['commerce']): void {
  const days = (key: string, min: unknown, max: unknown) => {
    if (!(Number.isInteger(min) && Number.isInteger(max) && (min as number) >= 0 && (min as number) <= (max as number) && (max as number) <= 60)) {
      throw new Error(`${key}: ${String(min)}–${String(max)} days must be whole numbers from 0 to 60, the first not above the second`);
    }
  };
  days('commerce.deliveryDaysMin–deliveryDaysMax', commerce.deliveryDaysMin, commerce.deliveryDaysMax);
  if (!Array.isArray(commerce.deliveryZones)) throw new Error('commerce.deliveryZones must be a list');
  for (const [index, zone] of commerce.deliveryZones.entries()) {
    const at = `commerce.deliveryZones[${index}]`;
    if (typeof zone?.name !== 'string' || zone.name.trim().length === 0 || zone.name.length > 60) {
      throw new Error(`${at}.name must be a name of 1–60 characters`);
    }
    if (!Array.isArray(zone.pinPrefixes) || zone.pinPrefixes.length === 0 || zone.pinPrefixes.some(prefix => !/^\d{1,6}$/.test(String(prefix)))) {
      throw new Error(`${at}.pinPrefixes must list the starts of PIN codes — 1 to 6 digits each, at least one`);
    }
    days(at, zone.daysMin, zone.daysMax);
  }
  // The seller and the two lines under the delivery card: words or nothing.
  const words = (key: string, value: unknown, max: number) => {
    if (value !== null && (typeof value !== 'string' || value.length > max)) {
      throw new Error(`commerce.${key} must be words of at most ${max} characters, or empty`);
    }
  };
  words('sellerName', commerce.sellerName, 80);
  words('sellerNote', commerce.sellerNote, 120);
  words('noReturnNote', commerce.noReturnNote, 160);
}

/** The sponsored products' few figures (D-130). */
function validateShopAds(ads: AppConfig['shopAds']): void {
  if (typeof ads.label !== 'string' || ads.label.trim().length === 0 || ads.label.length > 20) {
    throw new Error('shopAds.label must be 1–20 characters — the tag on every ad');
  }
  if (!(Number.isInteger(ads.gridEvery) && ads.gridEvery >= 2 && ads.gridEvery <= 40 && ads.gridEvery % 2 === 0)) {
    throw new Error('shopAds.gridEvery must be an even whole number from 2 to 40, so an ad never splits a row of two');
  }
  if (!(Number.isInteger(ads.perList) && ads.perList >= 1 && ads.perList <= 10)) {
    throw new Error('shopAds.perList must be a whole number from 1 to 10');
  }
  if (!(Number.isInteger(ads.seconds) && ads.seconds >= 0 && ads.seconds <= 30)) {
    throw new Error('shopAds.seconds must be a whole number from 0 to 30');
  }
}

/** The longest heading a Home block may carry: one line on a small phone. */
export const HOME_TITLE_MAX = 40;

/**
 * Home's layout (RULES P23). A block no build can draw would be a gap the
 * operator cannot see from the panel, and the same block twice would draw
 * it twice — both refused. A block left out of the list is not an error: it
 * is a list saved before that block existed, and `homeLayoutOf` places it.
 *
 * Retiring a block means keeping its id in `APP_HOME_SECTION_IDS` (drawn by
 * nothing) until every stored list is rewritten, or this check fails every
 * read for the config that still names it.
 */
function validateHome(home: AppConfig['home']): void {
  validateSections('home.sections', 'a Home block', home.sections, APP_HOME_SECTION_IDS);
}

/** The product page's parts (RULES R21), checked as Home's blocks are, and its few figures. */
function validateProductPage(page: AppConfig['productPage']): void {
  validateSections('productPage.sections', 'a product page part', page.sections, PRODUCT_PAGE_SECTION_IDS);
  const whole = (key: keyof AppConfig['productPage'], min: number, max: number) => {
    const value = page[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new Error(`productPage.${key} must be a whole number from ${min} to ${max}`);
    }
  };
  whole('shelfLimit', 1, 20);
  whole('bannerSeconds', 0, 30);
  whole('questionsShown', 0, 10);
  whole('reviewsShown', 0, 10);
  whole('recentlyViewedDays', 1, 365);
  whole('reviewPhotosMax', 0, 10);
  whole('reviewPhotoMaxKb', 100, 5120);
  whole('reviewReportsToHide', 0, 50);
  if (typeof page.reviewPhotosNeedApproval !== 'boolean') {
    throw new Error('productPage.reviewPhotosNeedApproval must be true or false');
  }
}

/** An ordered list of `{ id, enabled, title }` naming parts a build can draw, each once. */
function validateSections(
  key: string,
  what: string,
  sections: readonly { id: string; enabled: boolean; title: string | null }[],
  ids: readonly string[],
): void {
  if (!Array.isArray(sections)) {
    throw new Error(`${key} must be a list`);
  }
  const seen = new Set<string>();
  for (const [index, row] of sections.entries()) {
    const where = `${key}[${index + 1}]`;
    if (row === null || typeof row !== 'object') {
      throw new Error(`${where} must be { id, enabled, title }`);
    }
    if (!ids.includes(row.id)) {
      throw new Error(`${where}.id: '${String(row.id)}' is not ${what}. One of ${ids.join(', ')}.`);
    }
    if (seen.has(row.id)) {
      throw new Error(`${where}.id: '${row.id}' is in the list twice`);
    }
    seen.add(row.id);
    if (typeof row.enabled !== 'boolean') {
      throw new Error(`${where}.enabled (${row.id}) must be true or false`);
    }
    if (row.title !== null && row.title !== undefined) {
      if (typeof row.title !== 'string') {
        throw new Error(`${where}.title (${row.id}) must be words or null`);
      }
      if (row.title.trim().length > HOME_TITLE_MAX) {
        throw new Error(`${where}.title (${row.id}) is longer than ${HOME_TITLE_MAX} characters — one line on a small phone`);
      }
    }
  }
}

/**
 * The launcher icon (RULES DV13). A key no build carries would leave every
 * phone on its base icon while the panel said otherwise, and two festive
 * windows that overlap would make the one on show depend on list order.
 */
function validateAppIcon(icon: AppConfig['app']['icon']): void {
  const bases = appIconKeys('base');
  const festive = appIconKeys('festive');
  if (!bases.includes(icon.base)) {
    throw new Error(`app.icon.base: '${icon.base}' is not a base icon. One of ${bases.join(', ')}.`);
  }
  if (icon.festive !== null && !festive.includes(icon.festive)) {
    throw new Error(`app.icon.festive: '${icon.festive}' is not a festive icon. One of ${festive.join(', ')}, or none.`);
  }
  const windows = icon.schedule.map(entry => ({ ...entry, from: Date.parse(entry.startsAt), to: Date.parse(entry.endsAt) }));
  for (const entry of windows) {
    if (!festive.includes(entry.icon)) {
      throw new Error(`app.icon.schedule[${entry.id}]: '${entry.icon}' is not a festive icon. One of ${festive.join(', ')}.`);
    }
    if (!Number.isFinite(entry.from) || !Number.isFinite(entry.to) || entry.to <= entry.from) {
      throw new Error(`app.icon.schedule[${entry.id}]: ${entry.startsAt} – ${entry.endsAt} is not a window that opens before it closes`);
    }
  }
  const sorted = [...windows].sort((a, b) => a.from - b.from);
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i].from < sorted[i - 1].to) {
      throw new Error(
        `app.icon.schedule: ${sorted[i - 1].icon} (until ${sorted[i - 1].endsAt}) and ${sorted[i].icon} (from ${sorted[i].startsAt}) overlap — one icon at a time`,
      );
    }
  }
}
