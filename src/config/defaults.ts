/**
 * Every ⚙ value from RULES.md lives here as a default and can be overridden
 * from the `app_config` collection without a deploy (see remote.ts).
 *
 * Coin amounts are written in coins (decimals); the economy module converts to
 * milli-coins at the boundary (D-27).
 */
export const CONFIG_DEFAULTS = {
  coins: {
    /** Hard per-user per-local-day ceiling across every source (RULES E8). */
    dailyCap: 300,
    /** Optional second ceiling over the calendar month; null = off. */
    monthlyCap: null as number | null,
    /**
     * Per-source ceilings; each must be ≤ dailyCap (RULES E8c).
     *
     * `steps` is sized to the rate it caps. At 0.095 per 100 the most a day
     * can mint from walking is the trust tier's step ceiling — 30,000 steps
     * → 300 units → **28.5 coins** — so the 200 this inherited from the old
     * 10-per-1,000 rate could never be reached, and the cap that looked like
     * the step ceiling was really `trust.stepCaps`. At 30 it binds just
     * above a full day's walk, which is what makes the 300 daily budget
     * readable: steps take at most 30 of it and the other sources keep 270.
     * A rate change (D-32) has to come back here — this number is only
     * meaningful next to `coins.steps.coinsPerUnit`.
     */
    sourceCaps: { steps: 30, workout: 100, streak: 300, challenge: 300, referral: 300 },
    /**
     * 0.095 coins per 100 verified steps (D-26). Both knobs are config.
     * `enabled` is what lets a scored day mint at all: off through Phase 2,
     * while steps are ingested and scored in shadow mode (D-05) — the rollup
     * then records the day and holds nothing.
     *
     * `instant` (D-150, RULES E15a): a day that passes its checks pays into
     * the wallet with the upload that walked it, the way Sweatcoin pays,
     * instead of waiting out the tier's `trust.holdHours` in escrow. What the
     * wait used to catch is still caught: for those same hours a day that is
     * later found wanting has its coins taken back (`clawbackStepDay`). A
     * day waiting for a person (`motion_shaken`), a `watch` or `restricted`
     * tier, and a day already taken back are still held. Off puts every step
     * coin back in escrow, as before.
     */
    steps: { enabled: false, unitSteps: 100, coinsPerUnit: 0.095, instant: true },
    /**
     * Whether unlocking a badge pays its `rewardCoins` (RULES C7). Off like
     * step coins are, and for the same reason: the amounts in
     * `achievement_definitions` are the owner's to settle before anything is
     * minted (D-32). While it is off the badge is still unlocked and the app
     * still shows what it will be worth.
     */
    achievements: { enabled: false },
    /** Inherited from the client's rate card — see D-32 for rebalancing. */
    workout: 100,
    /**
     * Plausible workouts a local day counts for the leaderboard, challenges
     * and badges (RULES W5). The coins are held to one workout's worth a day
     * by `sourceCaps.workout`; this keeps the counts honest too.
     */
    workoutDailyCount: 2,
    workoutMinMinutes: 10,
    /**
     * A workout is only plausible — pays, earns its day, counts — when it
     * started within this many hours of the server first hearing of it, and
     * neither started nor finished in the future (RULES W4). The client
     * names the day, so without this every invented date was a fresh daily
     * cap (security audit 2026-11-27, C-1). Long enough for a session
     * logged offline and synced the next day.
     */
    workoutMaxAgeHours: 48,
    /** Longer than this is not one session (RULES W4); calories grow with it. */
    workoutMaxMinutes: 360,
    /** Judged against the longest streak, paid once each (RULES S8). */
    streakMilestones: [
      { days: 7, coins: 50 },
      { days: 15, coins: 150 },
      { days: 30, coins: 300 },
      { days: 90, coins: 1000 },
      { days: 180, coins: 2000 },
    ],
    /** 20 to each side, on the invitee's phone + email verification (C2). */
    /**
     * 20 to each side once the invitee's first plausible workout is saved
     * (RULES F3, C2). The invitee may apply a code for `applyWindowDays`
     * after sign-up (F2); the inviter is paid for at most
     * `monthlyInviterCap` referrals a calendar month (F4).
     */
    referral: { inviter: 20, invitee: 20, monthlyInviterCap: 10, applyWindowDays: 7 },
    /**
     * Which sources the coin history offers as filter chips, in this order.
     *
     * A presentation list, not a rule: filtering by source has always been
     * the server's job (`GET /wallet/transactions?source=`) and every source
     * still answers. This is only *which chips the app draws*, which used to
     * be the whole `CoinSource` enum hardcoded in the app — so taking one
     * off the row meant a release.
     *
     * `workout` is deliberately absent: workouts still pay and their rows
     * still show under "All", they are simply not worth a chip of their own.
     * Put it back by adding it here.
     */
    historyFilters: ['steps', 'streak', 'challenge', 'referral', 'purchase', 'refund'],
    /** Idle window; resets on every step sync, and on nothing else (RULES E9). */
    expiryDays: 90,
    expiryWarnDays: [14, 3],
    stepUpThreshold: 1000,
  },
  trust: {
    tiers: { trusted: 80, normal: 50, watch: 30 },
    holdHours: { trusted: 24, normal: 72, watch: 168, restricted: null as number | null },
    stepCaps: { trusted: 30000, normal: 30000, watch: 15000, restricted: 5000, banned: 0 },
    newAccountScore: 60,
    /**
     * The score's arithmetic (RULES T1): an EWMA of daily plausibility, less
     * a penalty per open flag of the last 30 days (capped), plus bonuses. A
     * tier moves down at once and up only after `upgradeCleanDays` without
     * a new flag (T6).
     */
    ewmaAlpha: 0.3,
    flagPenalty: 5,
    maxFlagPenalty: 30,
    upgradeCleanDays: 7,
    /**
     * L7, the economic layer (RULES A19). Coins minted and spent inside
     * this many minutes is the shape of a farm — mint, spend, abandon — and
     * one street address behind this many accounts is a shared drop-off.
     * Both raise a soft flag at checkout; neither refuses an order on its
     * own, because a keen new member really does spend their first coins
     * the day they earn them and a family really does share a doorstep.
     */
    fastRedemptionMinutes: 60,
    flagAtAccountsPerAddress: 3,
    /** Shadow mode: score and tier are computed but never enforced (RULES T9). */
    shadow: true,
  },
  /** The streak (RULES §S). */
  streak: {
    /** Coins a restore costs, debited with `source: 'streak'` (S7, E13). */
    restoreCost: 50,
    /** A run that ended longer ago than this cannot be restored (S6). */
    restoreWindowDays: 7,
    /**
     * What earns a day (S1, S9). `stepGoal`: verified steps at or above the
     * user's own daily goal — on by default because the app's only way to
     * log a workout is not reachable yet, and a streak nothing can earn
     * would be a dead screen (D-44, owner to confirm D-07).
     */
    earnedBy: { workout: true, stepGoal: true },
    /** Freeze grants (S5): held on sign-up, one more per `everyDays` of an unbroken run, never more than `maxHeld`. */
    freezes: { initial: 1, everyDays: 30, maxHeld: 3 },
    /** Local hour at which a streak not yet covered today is warned about (S10). */
    atRiskHour: 19,
  },
  /** Vitals and the health score (RULES §V). */
  health: {
    /** What a reading may be (V2) — sanity bounds, not medical ranges. */
    bounds: {
      heart_rate: { min: 30, max: 220 },
      systolic: { min: 60, max: 250 },
      diastolic: { min: 30, max: 150 },
      weight: { min: 20, max: 350 },
    },
    /** The health score's parts and the points each is worth (V8, D-14). */
    scoreWeights: { activity: 30, hydration: 20, vitals: 20, bmi: 15, consistency: 15 },
    /** The line every vitals answer carries (V9). */
    disclaimer: 'VOKVE is not a medical device. These figures are for general wellness, not medical advice.',
  },
  /** Food (RULES §N). */
  nutrition: {
    /** A new member's targets and preferences (N4). */
    defaultGoals: { calories: 2200, proteinG: 120, carbsG: 300, fatsG: 70 },
    defaultPreferences: {
      dietType: 'vegetarian' as 'vegetarian' | 'vegan' | 'eggetarian' | 'non_vegetarian',
      mealPlan: 'balanced' as 'balanced' | 'high_protein' | 'low_carb' | 'keto',
      goal: 'gain_weight' as 'lose_weight' | 'maintain' | 'gain_weight' | 'build_muscle',
    },
    /** The most foods one save may log. */
    maxEntriesPerSave: 30,
    /** How far back food may still be logged, in days. */
    maxAgeDays: 30,
    /** How many search results `GET /foods` returns at most. */
    searchLimit: 25,
    /** How many foods one page of `GET /foods/library` holds at most. */
    libraryPageSize: 20,
  /**
   * What the server suggests a member eats next (RULES N12).
   *
   * Rules rather than a model, and every threshold here rather than in
   * code, because each one is a judgement only real plates can settle. A
   * suggestion engine is also the feature with the shortest patience: a
   * member who is shown chicken once, or a 900 kcal dessert against the
   * 200 they have left, does not give it a second chance.
   */
  recommend: {
    /** How many to offer. A shelf, not a catalogue. */
    limit: 6,
    /**
     * Calories left below which nothing is suggested. Under this the
     * honest answer is "the day is done", not a smaller biscuit.
     */
    minRemainingCalories: 120,
    /**
     * How far past the remaining calories one food may still go, as a
     * share. A little slack, because a plate is not an arithmetic puzzle
     * and refusing a 310 kcal food against 300 left is pedantry.
     */
    headroom: 0.1,
    /**
     * How far behind a macro has to be, as a share of its target, before
     * the suggestions start answering *it* rather than the calories.
     */
    macroGapShare: 0.25,
    /** The most of the library one read weighs up. A bill, bounded. */
    scanLimit: 300,
  },
  },
  /** Water (RULES §Y). */
  hydration: {
    /** The smallest and largest single drink the server accepts, ml (Y1, X9). */
    minMl: 10,
    maxMl: 3000,
    /**
     * How much water one day may hold, and where the app should start
     * asking (RULES Y1b).
     *
     * There are two different problems here and they need two different
     * answers. One is bad data: somebody taps +1 L a dozen times and the
     * day reads 15 L, which poisons the average, the goal-hit rate and the
     * streak for the next month. The other is real: the kidneys of a healthy
     * adult clear roughly 0.8–1.0 L an hour, and drinking far past that is
     * how water intoxication happens. An app that silently accepted 15 L
     * would be wrong about both.
     *
     * So: `maxDailyMl` is refused outright, because no genuine day looks
     * like that and the figure would be worth nothing anyway.
     * `confirmAboveMl` is not refused — an endurance athlete in summer
     * really does drink six litres — but the app asks first, which is
     * enough to stop a mis-tap becoming a month of bad averages.
     * `cautionAboveMl` is where the day's answers start carrying a health
     * note. `hourlyMl` over `hourlyMinutes` is the rate guard, and it is the
     * one with medicine behind it rather than tidiness.
     *
     * The rate sits at 1.5 L rather than at the litre an hour healthy
     * kidneys clear. That litre is the point where intake *starts* to
     * outpace excretion, not a cliff — and a guard set there would fire on
     * an ordinary gym hour, since the quick-add row offers a 1 L tile and
     * two 750 ml glasses is a normal workout. A warning that goes off on
     * ordinary behaviour is a warning people learn to dismiss, which would
     * cost exactly the attention the genuinely excessive case needs. At
     * 1.5 L a normal hour is quiet and somebody tapping 1 L twice is asked
     * on the second tap.
     *
     * Deliberately not percentages of the member's own goal: a goal is a
     * target somebody chose, and 300% of a small goal is a perfectly
     * ordinary day's water. Harm does not scale with intent.
     */
    maxDailyMl: 10_000,
    confirmAboveMl: 5_000,
    cautionAboveMl: 6_000,
    hourlyMl: 1_500,
    hourlyMinutes: 60,
    /**
     * The health notes the day's answer carries, worded here so they can be
     * changed without a release of the app. `{amount}` is the day's total.
     */
    cautionHighTitle: 'That is a lot of water today',
    cautionHighBody:
      'You have logged {amount} today. Most adults need 2–3 litres; well past that, water can dilute the salts your body runs on. Sip rather than gulp, and check with a doctor if you are often this thirsty.',
    cautionRateTitle: 'That is a lot of water very quickly',
    cautionRateBody:
      'You have logged {amount} in the last hour. Healthy kidneys clear about a litre an hour, so drinking faster than that for long can be harmful. Give it an hour before the next large glass.',
    /** How far back a drink may still be logged. */
    maxAgeDays: 7,
    /** The most times one reminder plan may hold. */
    maxReminders: 24,
    /**
     * The most times one block of the plan may hold — morning, afternoon,
     * evening or custom (Y5).
     *
     * Five is a reminder every two or three hours inside the part of the day
     * the block covers; past that another one stops being a reminder and
     * becomes a stream, and every one of them is an alarm the phone has to
     * keep. The app holds the same number (`constants/reminderSlots`) and
     * says it on each block — "3 of 5 times" — so nobody meets the cap as a
     * refusal. Custom times are bounded by `maxReminders` alone: they are
     * the way out of the blocks, and capping them at five would close it.
     */
    maxRemindersPerSlot: 5,
    /**
     * Which half of the clock each block of the plan takes (Y5b).
     *
     * A block is a part of the day, so its times belong to that part of the
     * day: the app pins each block's time picker to the half named here
     * rather than accepting a 20:00 "morning" reminder and correcting it
     * afterwards. `any` is the way out of the rule, which is what custom
     * times are for. Here rather than in the app so the three blocks can be
     * re-cut — an operator who wants a late-night block makes `evening`
     * `any` — without a release, and the app ships the same three as its
     * offline fallback.
     */
    reminderSlotPeriods: {
      morning: 'am',
      afternoon: 'pm',
      evening: 'pm',
      custom: 'any',
    } as Record<'morning' | 'afternoon' | 'evening' | 'custom', 'am' | 'pm' | 'any'>,
    /**
     * The sounds a reminder may arrive with (Y5).
     *
     * The id is what the plan stores, what the app names its audio file
     * after, and what its Android notification channel is keyed on — so it
     * is a slug, not a label, and renaming the label never moves anybody's
     * plan. The first entry is the fallback: a plan naming a sound that is
     * not on this list gets it.
     *
     * Server-driven so the list can grow with a release of the app that
     * carries the new file, without a release of the one that picks it: an
     * app that does not have the audio for an id falls back to its own
     * default, which is why `default` is the system sound rather than a file.
     */
    sounds: [
      { id: 'default', label: 'Default', description: 'Your phone\u2019s notification sound' },
      { id: 'water_drop', label: 'Water Drop', description: 'A single drop' },
      { id: 'chime', label: 'Chime', description: 'Two soft notes' },
      { id: 'bell', label: 'Bell', description: 'A short bell' },
      { id: 'silent', label: 'Silent', description: 'No sound \u2014 vibration only' },
    ] as { id: string; label: string; description: string }[],
    /** What a reminder says when the server sends it (Y6). */
    reminderTitle: 'Time for water \ud83d\udca7',
    /**
     * The body, with `{remaining}` and `{goal}` filled in from the day so
     * far. Picked by the reminder's own minute rather than at random, so
     * two phones on one account word the same reminder the same way.
     */
    reminderBodies: [
      'A glass now and you are {remaining} from your {goal} goal.',
      '{remaining} left today. A glass now keeps you on track.',
      'Time for a drink \u2014 {remaining} to go.',
    ],
    /**
     * How long a reminder's push is worth delivering, in seconds.
     *
     * A reminder is a promise about a minute, so a push that could not be
     * delivered within a few of them should be dropped rather than held:
     * FCM and APNs will both keep an undeliverable message for hours and
     * hand it over the moment the phone comes back, which is how somebody
     * gets "time for water" at midnight for a 7 pm reminder — next to the
     * one that was actually due. Five minutes is long enough to ride out a
     * lift, a tunnel or a slow network and short enough that nothing
     * arrives for a time that has gone.
     */
    reminderPushTtlSeconds: 300,
    /**
     * How many missed minutes the sweep will go back and send, at most.
     *
     * The tick is a timer, and a timer that is held up — a slow query, a
     * deploy, a restart — skips the minute it was supposed to run in, and
     * nobody due in that minute is ever told. So each tick sends the minutes
     * since the last one as well as its own, bounded by this: inside the
     * bound a reminder is a minute or two late, past it it is a reminder for
     * a time that has gone and is dropped (the same rule quiet hours follow).
     */
    reminderCatchUpMinutes: 3,
    /**
     * How long a device's claim that it schedules reminders itself is
     * trusted for, in days. Past it the server sends the push again: an
     * install that has not been near the app in a week may have been wiped,
     * had its notifications turned off, or simply stopped.
     */
    localScheduleTrustDays: 7,
    /** The body once the day's goal is already met. */
    reminderGoalMetBody: 'You have already hit your {goal} goal today \u2014 keep it up.',
    /** A new member's reminder plan (Y5): presets by block, every day, on. */
    defaultPlan: {
      enabled: true,
      sound: 'default',
      vibration: true,
      repeatDays: [0, 1, 2, 3, 4, 5, 6],
      times: {
        morning: ['07:00', '08:30', '10:00'],
        afternoon: ['13:00', '15:30'],
        evening: ['18:00', '20:00'],
      } as Record<'morning' | 'afternoon' | 'evening', string[]>,
    },
  },
  /** The weekly country board (RULES §L). */
  leaderboard: {
    /** The zone each country's week runs in, Monday to Sunday (L1); a country not listed uses `locale.timezone`. */
    timezones: { IN: 'Asia/Kolkata' } as Record<string, string>,
    /** What a country is called on its board. */
    countryNames: { IN: 'India' } as Record<string, string>,
    /** Score = ⌊verified steps ÷ stepsPerPoint⌋ + workouts × perWorkout + challenges × perChallenge (L3, D-10). */
    score: { stepsPerPoint: 100, perWorkout: 50, perChallenge: 100 },
    /**
     * What each place pays (L7). Leaderboard coins are exempt from the daily
     * ceiling (E8d).
     *
     * `label` is what the app writes above the rung. Left out, the server
     * derives one from the ranks ("Rank 1", "Rank 2 – 3"), which is correct
     * and never what marketing would have written — so it is a field rather
     * than a sentence in the code.
     */
    tiers: [
      { fromRank: 1, toRank: 1, coins: 5000, perks: ['Premium T-Shirt', 'Water Bottle'], label: '1st Place' },
      { fromRank: 2, toRank: 3, coins: 3000, perks: ['Premium T-Shirt', 'Fitness Mat'], label: 'Top 3' },
      { fromRank: 4, toRank: 10, coins: 1000, perks: ['Fitness Mat'], label: 'Top 10' },
    ] as { fromRank: number; toRank: number; coins: number; perks: string[]; label?: string }[],
    /**
     * The words the leaderboard screen says, worded here so a prize, a
     * promise or a piece of marketing never needs an app release (D-89).
     *
     * Every string may carry placeholders, filled in per reader by
     * `getRules` — the same pattern the hydration reminder bodies follow:
     *
     *   `{scope}`          the board's country, for people — "India"
     *   `{stepsPerPoint}`  steps to a point, `{perWorkout}`, `{perChallenge}`
     *   `{lastPaid}`       the last place that is paid anything
     *   `{prizes}`         every rung as a sentence, from `tiers`
     *   `{tierCount}`      how many rungs there are
     *
     * A placeholder nothing fills is left alone rather than blanked, so a
     * typo reads as a typo instead of as a missing figure.
     */
    banner: {
      kicker: 'Climb the leaderboard',
      title: 'Win Amazing Rewards!',
      subtitle: 'Perform. Compete. Earn.',
    },
    /** The line under the reward ladder. */
    note: 'Rewards are given every week based on leaderboard ranking.',
    /**
     * What a closed week's outcome is called, and why (D-90).
     *
     * A member has to be able to tell "the coins are in my wallet" from
     * "the place was won and nothing was paid", and the second needs a
     * reason — otherwise the only honest reading of a zero is that we kept
     * it. One line per outcome, worded here so the reason can be corrected
     * the same day:
     *
     *   `paid`    the coins are in the wallet
     *   `held`    the place pays, and prizes were not running at the close
     *             (⚙ `coins.steps.enabled`, D-46). Deliberately not a
     *             promise: nothing is paid retroactively, and an answer
     *             that does not say must never read as one.
     *   `skipped` the place was held by an account with an open hard fraud
     *             flag that week (L9); nobody moved up into it
     *   `none`    the place is below the last one that pays
     *
     * `{coins}`, `{rank}`, `{perks}`, `{lastPaid}` and `{week}` are filled
     * in per row.
     */
    outcomes: {
      paid: '{coins} coins are in your wallet.',
      held: 'Place {rank} pays {coins} coins, and leaderboard prizes were not running when this week closed. Your place is on record.',
      skipped: 'This place is under review, so nothing was paid for it.',
      none: 'Only the top {lastPaid} places win coins — you finished {rank}.',
    } as Record<'paid' | 'held' | 'skipped' | 'none', string>,
    /** How a place is won, in the order it happens to the member. */
    howItWorks: [
      {
        title: 'Compete every week',
        detail:
          'Verified steps, workouts and completed challenges all count: a point for every {stepsPerPoint} steps, {perWorkout} for a workout and {perChallenge} for a challenge. The week runs Monday to Sunday.',
      },
      {
        title: 'Climb your country board',
        detail:
          'You are ranked against everyone in {scope}, so a place is won against people in the same week as you. A tie goes to whoever reached the score first.',
      },
      {
        title: 'Finish in the top {lastPaid}',
        detail: '{prizes}.',
      },
      {
        title: 'Rewards land on Monday',
        detail:
          'Coins are credited to your wallet automatically once the week closes. We will be in touch about any gear.',
      },
      {
        title: 'Every week starts over',
        detail:
          'Scores reset on Monday and each week is paid on its own. Finish first again next week and the prize is paid again — and a quiet week costs you nothing you have already been paid.',
      },
    ] as { title: string; detail: string }[],
    /** Hours into Monday before last week is closed and paid, so Sunday's late syncs count (L6, L10). */
    closeAfterHours: 6,
    /** How many places `GET /leaderboard` serves. */
    boardSize: 50,
  },
  /** The challenge board (RULES §C). */
  challenges: {
    /** How far ahead the board lists challenges that have not opened yet. */
    upcomingDays: 30,
    /**
     * How many places `GET /challenges/:id` serves. A challenge's standings
     * are worked out from activity rather than read from stored scores, so
     * this is also what bounds the work that read does.
     */
    boardSize: 20,
    /**
     * How long after a period closes its completion can still be paid
     * (RULES C4). A day's steps reach the server late all the time — the
     * phone closes the day at midnight and syncs the last count the next
     * morning — so a daily challenge has to outlive its own day or every
     * member loses the walk they took after their last sync.
     *
     * It must not outlive it by much. The phone re-offers every day inside
     * ⚙ `activity.maxAgeDays` (21) on each foreground, and a day that only
     * now crosses a goal completes and pays like any other: a member who
     * installs the app, or whose watch backfills a fortnight, would collect
     * three weeks of every daily challenge in one evening. Past this the
     * completion is still recorded — the badge, the count, the leaderboard
     * — and nothing is credited.
     *
     * 36 hours covers the late-night walk synced at breakfast and a day
     * spent offline; it does not cover a backfill.
     */
    payGraceHours: 36,
  },
  /**
   * The shop's money side (RULES R1, R11–R13). Prices are paise and a coin
   * is worth `coinValuePaise` at the till. `paymentMode` says how an order
   * is paid:
   * - `mixed` — coins cover between `coinShareMin` and `coinShareMax` of the
   *   goods (0.2 = 20%); the rest, and the delivery, is money. Equal shares
   *   fix the split ("always 20% coins"); a zero minimum lets the member
   *   choose how many.
   * - `coins` — coins alone, the delivery too; no money is taken and the
   *   shares are not read.
   * - `money` — money alone; coins cannot be spent in the shop.
   * Changed from `app_config` without a deploy, like every ⚙.
   */
  commerce: {
    currency: 'INR',
    coinValuePaise: 25,
    paymentMode: 'mixed' as 'coins' | 'money' | 'mixed',
    coinShareMin: 0,
    coinShareMax: 0.3,
    shippingFeePaise: 4900,
    freeShippingAbovePaise: 99900,
    maxQuantityPerLine: 5,
    /** How long an unpaid order holds its stock and coins before it is released. */
    paymentWindowMinutes: 30,
    /**
     * The ways the payment page offers to pay, in the order it lists them
     * (RULES R12). `coins` is the wallet alone, `coins_upi` the wallet and
     * then the gateway for the rest, and `upi` / `card` / `netbanking` the
     * gateway alone, each opening its own tab. The mode narrows the list —
     * a coins-only shop keeps only `coins`, a money-only one drops both
     * coin methods — so this is the owner's menu, not the final one.
     */
    paymentMethods: ['coins', 'coins_upi', 'upi', 'card', 'netbanking'] as string[],
    /**
     * The delivery and returns lines on a product page, worded for the
     * member. Null hides the row. They are promises, so they say what
     * support actually does (FAQ "Can I cancel or return an order?").
     */
    deliveryEstimate: '2–4 working days' as string | null,
    returnPolicy: 'Free cancellation until it ships' as string | null,
    /** Offers the coupon box in the basket (RULES R16). Off, any coupon on a basket is ignored. */
    couponsEnabled: true,
    /**
     * How long delivery takes, as a window the order promises when it is
     * placed (RULES R5): `placedAt` plus these many days, both ends shown.
     * `deliveryEstimate` is the same promise in words for a product page.
     */
    deliveryDaysMin: 4,
    deliveryDaysMax: 7,
    /**
     * Delivery times by where it goes (D-130): a PIN code that starts with
     * one of a zone's prefixes is promised that zone's window instead of the
     * two figures above — the product page's "Delivery by …" for the member's
     * address and the window an order to it is placed with. First match
     * wins; an empty list is one window for the whole country.
     */
    deliveryZones: [] as { name: string; pinPrefixes: string[]; daysMin: number; daysMax: number }[],
    /**
     * Who sells it, on the product page (D-130). Null is the company named on
     * the panel's Contact & links (⚙ `support.company`); a product can name
     * its own seller. The note is the line under the name.
     */
    sellerName: null as string | null,
    sellerNote: 'Packed and shipped by VOKVE' as string | null,
    /**
     * What a product that cannot be returned says about it (D-130) — a
     * product whose own return days are 0. Null leaves the line off and
     * keeps the "No return" label.
     */
    noReturnNote: 'This item cannot be returned once delivered.' as string | null,
    /** The line under the shipping page's delivery preferences. Null hides it. */
    deliveryNotice: 'Delivery partners may call you for verification if needed.' as string | null,
    /**
     * How long after delivery an order may be sent back, and the line the
     * order page promises it in (RULES R5). Zero days, or a null note,
     * hides the returns row rather than promising nothing in words.
     */
    returnWindowDays: 7,
    returnsNote: 'Easy returns within 7 days (as per policy).' as string | null,
    /**
     * Where the courier shows a parcel live. `{ref}` is replaced with the
     * order's tracking reference, and null — or an order with no reference
     * yet — leaves the app with nothing to open, which is why "Track Live"
     * is drawn from this rather than guessed at.
     */
    trackingUrlTemplate: 'https://track.vokve.com/{ref}' as string | null,
    /**
     * Offers "Notify me on WhatsApp" on the shipping page (RULES R17) —
     * and only where WhatsApp can be delivered: outside production the
     * messages are logged; in production it waits for a provider in
     * `lib/whatsapp.ts`, and the option stays hidden until then.
     */
    whatsappUpdates: true,
  /**
   * What the shop puts in front of one member (RULES R19).
   *
   * Weights rather than a ranking written into code, because the right
   * order between "they buy from this shelf" and "they can afford it
   * today" is a merchandising judgement, not an engineering one — and it
   * is the sort of thing the owner will want to move on a Friday.
   */
  recommend: {
    limit: 8,
    /** How many of their most recent orders are read for affinity. */
    ordersRead: 20,
    /** The most candidates scored. A shop this size is well inside it. */
    scanLimit: 300,
    categoryWeight: 3,
    affordableWeight: 2,
    dealWeight: 1.5,
    featuredWeight: 1,
  },
  },
  otp: {
    /**
     * Where the sign-up code goes. Email while there is no SMS provider
     * (owner's call, 2026-09-14); flip to 'sms' the day one lands. The other
     * channel is asked for right after, if it can be delivered.
     */
    signupChannel: 'email' as 'email' | 'sms',
    length: 6,
    ttlSeconds: 300,
    maxAttempts: 5,
    resendCooldownSeconds: 30,
    maxResendsPerHour: 3,
    maxSendsPerDay: 10,
  },
  devices: { maxPerAccount: 5, flagAtAccountsPerDevice: 3 },
  /**
   * Step ingestion and the fraud layers (BACKEND §7, RULES A1–A21). Every
   * threshold, weight and list is a starting point to tune on shadow data;
   * a change in production is dated in MEMORY.md §5 (RULES A21).
   */
  activity: {
    /**
     * How the phone's step tracker (react-native-step-tracker-pro) is set
     * up, served by `GET /activity/config` and passed to it as they are —
     * so counting, Health Connect and the on-phone checks change without an
     * app release. Health Connect is read for a watch's steps and written
     * with the phone's own; checks flag and remove nothing.
     */
    tracker: {
      healthConnectReadTypes: ['steps', 'distance'] as ('steps' | 'distance' | 'totalCalories')[],
      /**
       * Write the steps this phone counts into Health Connect (D-57), so the
       * user's other fitness apps see them. Steps only — the app declares
       * `WRITE_STEPS` and nothing else, since distance and calories here are
       * estimates. Only this phone's own count goes in: never a watch's
       * steps read back out, nor the user's other phones', and nothing from
       * before the sign-in (D-56). A day a watch already answers for is not
       * written, so other apps never see the same walk twice.
       */
      healthConnectWriteEnabled: true,
      /** A record per minute with steps, as Health Connect's guidance for steps asks; `day` writes one per day. */
      healthConnectWriteGranularity: 'minute' as 'day' | 'minute',
      healthConnectIgnoreManualEntries: true,
      wearableTrust: 'catalog' as 'metadata' | 'catalog',
      /**
       * Apps the tracker trusts as a watch's relay on top of its own catalog
       * (D-51). Google Fit carries Wear OS and many budget watches into
       * Health Connect, but the catalog files it as a phone-side app, so
       * under `catalog` it could only fill the hours before the phone began
       * counting — a walk with the watch never showed. Listed, it is used
       * whenever it counted more than the phone. This is what is shown;
       * what verifies is still `provenance` below.
       */
      wearableAllowlist: ['com.google.android.apps.fitness'],
      gapRecovery: 'split' as 'split' | 'today' | 'today_capped' | 'drop',
      /** A year for the analytics year view, and a month to spare. */
      historyRetentionDays: 400,
      /** Three days of windows at five minutes, so a day that waited offline still goes up with its evidence. */
      motionWindowRetention: 864,
      fraudDetection: { enabled: true, mode: 'flag' as 'flag' | 'exclude' },
      motionSampling: { enabled: true, windowSeconds: 10, intervalMinutes: 5 },
      /**
       * **Steps a vehicle shook out of the phone are not steps** (A29).
       * Android's step counter is a pedometer inside the sensor hub, and a
       * bus seat, a car's floor or a motorbike feeds it a rhythm it reports
       * as walking. From tracker 2.9 the phone holds those steps back the
       * way Google Fit does: only while Google's Activity Recognition says
       * it is in a vehicle or on a bicycle (the app ships
       * play-services-location for this), giving back the walk away from
       * the ride when it ends. Held steps stay in the snapshot's raw
       * `deviceSteps` and arrive as `gatedSteps`, which the scoring takes
       * off before a day is shown, verified or paid. The first minute of a
       * ride is counted - Activity Recognition's latency.
       *
       * **On a 2.8.x tracker this gate loses real steps**: it held steps on
       * the accelerometer's word alone, which measured 15% (2.8.0) and 3.5%
       * (2.8.2) of real walking thrown away, most of a walk with the phone
       * in a back pocket. This switch is one for every build, so a build
       * still on 2.8.x (the app moved to 2.9 on 2026-11-14, before any
       * public release) has to be updated, not configured around. Off
       * turns the whole thing off without an app release.
       *
       * Only `enabled` and `stillVariance` are read from 2.9; the other
       * thresholds tuned the 2.8 classifier and are accepted and ignored.
       * They stay in the shape so a stored override and an older app's
       * schema both still parse.
       */
      motionGate: {
        enabled: true,
        /** Unused from tracker 2.9 (was: seconds of accelerometer behind one verdict; 1–15). */
        windowSeconds: 3,
        /** (m/s²)² below which the phone is still; five still minutes end a ride nobody reported the end of. */
        stillVariance: 0.02,
        /** Unused from tracker 2.9 (was: the gait peak's share of the band's energy). */
        minPeakRatio: 0.12,
        /** Unused from tracker 2.9 (was: crossings a second above which it is engine buzz). */
        maxZeroCrossingRate: 9,
        /** Unused from tracker 2.9 (was: seconds of vibration before a step was held back). */
        engageSeconds: 2,
      },
      /**
       * When the phone sends with the app closed (A28f, tracker 2.14,
       * Android): the counting service is awake anyway, and says when there
       * is something new. It is how much of a walk goes with the app's data
       * or a lost phone, against an upload per phone each time.
       */
      stepsDueBroadcast: {
        enabled: true,
        /** New steps that make an upload due. */
        everySteps: 500,
        /** Minutes after which any new step does. */
        everyMinutes: 30,
        /** The least minutes between two made due by `everySteps`. */
        minGapMinutes: 10,
      },
    },
    /** When and what the phone sends (BACKEND §7.3). */
    sync: {
      /** Minutes between syncs of today while the app is open. */
      intervalMinutes: 5,
      /** The least seconds between two syncs of today nobody asked for. */
      minGapSeconds: 120,
      /** The evidence each signed snapshot carries. */
      include: ['minutes', 'motionWindows', 'healthConnectRecords'] as ('minutes' | 'motionWindows' | 'healthConnectRecords')[],
      healthConnectRecordTypes: ['steps', 'distance'] as ('steps' | 'distance')[],
    },
    /**
     * Whether `GET /activity/sources` also shows the fraud layers' scores
     * and flags. They tell a cheater exactly which check caught them, so
     * null — the default — means "outside production only"; set true or
     * false to decide it.
     */
    inspector: { showChecks: null as boolean | null },
    /**
     * The daily step goal (D-55): the range a member may set it in, the step
     * the goal screen's − and + move by, and how `GET /activity/goal`
     * suggests one — where the member walks now (their recent days, or the
     * activity level in their profile until there are enough of those), one
     * stretch further, up to where the benefit levels off for their age and
     * BMI. A member already past that keeps what they walk.
     */
    goal: {
      min: 3000,
      max: 20_000,
      increment: 500,
      recommend: {
        /** Days read for where the member walks now — today left out — and how many must have steps. */
        historyDays: 14,
        minDaysWithSteps: 5,
        /** A day's steps typical of each activity level, used until there are enough days. */
        typicalByLevel: { sedentary: 4000, light: 6000, moderate: 8500, active: 11_000, athlete: 13_000 },
        /** How far past where the member walks now a suggestion goes. */
        stretch: 2000,
        /** Where the benefit levels off, by age: the last band whose `from` the member has reached. */
        targetByAge: [
          { from: 0, steps: 12_000 },
          { from: 18, steps: 10_000 },
          { from: 60, steps: 8000 },
          { from: 70, steps: 7000 },
        ],
        /** The target without a date of birth. */
        defaultTarget: 10_000,
        /** Added to the target by BMI band: more walking where weight is the thing to work on. */
        bmiAdjust: { underweight: 0, healthy: 0, overweight: 1000, obese: 1000 },
      },
    },
    /**
     * A day older than this, in the phone's own zone, is refused (RULES A8).
     *
     * Three weeks rather than two: the phone keeps its own history for
     * over a year, so this window is the only thing that decides what is
     * still recoverable, and a fortnight was short enough to lose real
     * walking from the installs that have the most of it to send — one
     * whose attestation never completed, one whose pushes never landed,
     * one an OEM had been killing. Those phones are fixed by an app
     * update or by the member opening the app, and both of those happen on
     * their own schedule, not ours. The window is still bounded because
     * stale evidence is weaker evidence: a day signed three weeks ago
     * cannot be checked against anything that has happened since.
     * `syncNudge` and the phone's own nightly run are the other half of
     * this — they keep the ordinary case uploading daily, so the window
     * stays a recovery path rather than the normal one.
     */
    maxAgeDays: 21,
    /**
     * The upload floor (RULES A28). Steps are counted natively with the app
     * closed, and the phone has triggers of its own — a foreground, the
     * nightly run that closes the day (A28e) and the daily worker under it
     * (A28d) — but each of those is something an OEM can kill, and a day
     * past `maxAgeDays` is gone for good. Sweatcoin solves this by telling
     * people to open the app every twelve hours. The server asking is
     * better than the member remembering.
     *
     * A silent data push (`type: 'activity_sync'`) wakes the app's
     * background handler on an install whose newest accepted snapshot is
     * older than `silentAfterHours`, and it syncs with no screen involved.
     * It is a ping, not a message: no feed row is written and quiet hours
     * do not apply, because nothing rings.
     *
     * A push can go undelivered — a force-stopped app, no network, FCM not
     * configured — so after `remindAfterHours` the member is told in as
     * many words, through the ordinary notification path, where quiet hours
     * and the activity switch do apply. That one is a message: opening the
     * app is the only fix left.
     */
    syncNudge: {
      enabled: true,
      /**
       * Hours since the newest accepted snapshot before the silent push
       * goes.
       *
       * Eight rather than a day: the phone's own nightly run closes the
       * day (A28e), so what is left for the push to cover is the hours in
       * between — a member who walks in the morning has it verified by
       * midday instead of at midnight, and a day that will be refused for
       * some other reason is found out while there is still time to fix
       * it. The cost is bounded three ways: `cooldownHours` per install,
       * `batch` per tick, and `shouldSend` on the phone, which answers a
       * push with local reads and no request at all when the server
       * already has today's figures.
       */
      silentAfterHours: 8,
      /** And before the same install is pushed again. */
      cooldownHours: 4,
      /** Hours of silence before the member is told, at most once a day. */
      remindAfterHours: 48,
      /**
       * Installs this far behind are left alone: a phone that has not
       * uploaded in a month has stopped being used, and what is still
       * recoverable there is a retention question rather than a sync one.
       */
      giveUpAfterDays: 30,
      /** Installs handled per run; the hourly tick takes the rest next time. */
      batch: 500,
    },
    /** A snapshot signed further ahead of the server's clock than this is flagged (A8). */
    futureSkewMinutes: 5,
    /** Timed steps in one minute that make it an active minute. */
    activeMinuteSteps: 60,
    /** How long the latest signed snapshot of a device-day is kept verbatim. */
    rawSnapshotRetentionDays: 30,
    /** At or above this day score, and with no hard reject, a day is verified (A20). */
    verifiedMinScore: 50,
    /** Layer weights for the day score (A20); a layer with no data drops out. */
    weights: { L0: 25, L1: 20, L2: 20, L3: 15, L4: 10, L5: 5, L6: 5 },
    provenance: {
      /**
       * Health Connect origins whose steps count (A14). A trailing `*`
       * matches a prefix — Android's own counter writes as `android` or as
       * `com.android.healthconnect.phone.<hash>`.
       */
      allow: [
        'android',
        'com.android.healthconnect.phone.*',
        'com.google.android.apps.fitness',
        'com.fitbit.FitbitMobile',
        'com.sec.android.app.shealth',
        'com.garmin.android.apps.connectmobile',
        'com.huawei.health',
        'com.xiaomi.wearable',
        'com.huami.watch.hmwatchmanager',
        'com.ouraring.oura',
        'com.withings.wiscale2',
        'fi.polar.polarflow',
        'com.stt.android.suunto',
        /**
         * Apple Health's own sources on iOS (react-native-step-tracker-pro-ios):
         * the iPhone and a paired Apple Watch, each `com.apple.health.<UUID>`.
         * Typed-in entries are kept apart by the tracker as `manualSteps`.
         */
        'com.apple.health.*',
      ],
      /** Known step-fabrication packages (A14): never counted, and their presence is flagged. */
      deny: [] as string[],
      /** Also count a source the tracker's own wearable catalog trusts (`trustedWearable`). */
      trustTrackerCatalog: true,
      /** Count steps whose recording method is unstated. Off: unknown is unverified (BACKEND §7.4). */
      countUnknownMethod: false,
    },
    thresholds: {
      /** A5. */
      maxDailySteps: 45_000,
      /** Share of a day's steps the phone could not place in a minute before it reads as low confidence. */
      untimedShare: 0.5,
      /** Steps the phone's own checks must doubt in a day before a person is asked about it; fewer are left out and noted (D-155). */
      suspectMinSteps: 50,
      /** A15: external ÷ phone outside min–max flags (below min, a watch only — D-155); above `hard` the external count is not trusted. */
      pedometerRatio: { min: 0.7, max: 1.3, hard: 2.0 },
      /**
       * A16: how a motion sample is read, and what a bad one costs (D-139).
       *
       * - Dominant frequency bands, Hz: walking, shaking, still.
       * - `strideMinVariance`: a phone on one leg (a trouser pocket) feels
       *   each stride rather than each step, so a real walk can beat at
       *   half the walking band (0.6–1.2 Hz). With at least this much
       *   movement ((m/s²)²) behind it, that is walking; a phone that is
       *   really still sits near 0.
       * - `minWindowSteps`: a sample with fewer steps in it says nothing
       *   about how the phone moved (it was picked up, or a walk ended), so
       *   it is not read at all.
       * - A shaken or still sample costs **the minutes around it**, never
       *   the day (Sweatcoin's way, D-145): the steps of the sampling
       *   interval it stood for are left out and the rest verifies.
       * - At least `shakeHardShare` of at least `hardMinWindows` samples
       *   shaken sends the day to a person (A27) before its coins are paid
       *   (out of shadow mode); the shaken minutes are already out.
       * - Shaken samples on `shakeRepeatDays` of the last 7 days that no
       *   reviewer dismissed are put on the member's record, and cost
       *   nothing more. (Until D-145 both of these refused the whole day —
       *   three days with one sample each, a run for a bus, did that.)
       *
       * `absentScore` is what the layer is worth when the server asked for
       * motion sampling and the snapshot carries none: without it, switching
       * the sampling off dropped the layer out of the mean, which scored
       * *better* than an honest phone with a few shaken windows in it.
       */
      motion: {
        walkMinHz: 1.2,
        walkMaxHz: 2.8,
        shakeMinHz: 3,
        shakeMinVariance: 15,
        stillMaxHz: 1,
        strideMinVariance: 4,
        minWindowSteps: 3,
        shakeHardShare: 0.5,
        hardMinWindows: 4,
        shakeRepeatDays: 3,
        absentScore: 40,
      },
      /** A17: share of steps between 01:00 and 05:00 local. */
      nightShare: 0.2,
      /** A17: steps within 24 h of a device's first registration that read as farming. */
      newInstallSteps: 20_000,
      /** A17: round thousands on this many of the last 7 days. */
      roundTotalDays: 3,
      /** A7: metres per step a measured distance must fall within. */
      strideMeters: { min: 0.35, max: 1.2 },
      /** A clock moved by more than this, in minutes, is logged as a jump. */
      clockJumpMinutes: 5,
      /**
       * A6, as the server can check it: steps in a single minute that no
       * human produces. Elite running cadence is about 3.5 steps a second
       * (210 a minute) and nobody holds it for a whole minute, so 240 is
       * past anything a body does and only a fabricated count reaches it.
       * A minute above this is left out; the rest of the day stands (D-145).
       */
      maxStepsPerMinute: 240,
      /**
       * A day's steps that cannot be walked at all. A 24-hour race walker
       * covers roughly 100,000 steps; `maxDailySteps` (45,000) is where a
       * day stops being credited and starts being flagged, and this is where
       * it stops being believed.
       */
      impossibleDailySteps: 120_000,
      /**
       * A5/A6 together: the share of a day's own count that no minute of
       * the day accounts for. The phone reports what it counted *and* the
       * minutes it counted them in, and the simplest tamper there is — hold
       * the minutes, raise the total — shows up here and nowhere else.
       * Steps the counter handed over in a backlog are taken off first, so
       * an honest recovery is not this.
       */
      unaccountedShare: 0.25,
      /**
       * The same share, past which the steps no minute holds are left out
       * rather than doubted, and what the minutes hold verifies (D-145; it
       * refused the whole day before). Null until the shadow period says
       * what honest phones really send (A12, D-05) — it is turned on from
       * data, not from first principles.
       */
      unaccountedShareHard: null as number | null,
      /**
       * A day with **no** evidence behind its count — no minutes, no motion
       * windows and no allowed Health Connect source — verifies this many
       * steps and no more (D-145; the whole day was refused before). A phone
       * that could not sample a short walk is ordinary, while one that
       * claims a marathon with nothing to show for it is not.
       */
      uncorroboratedSteps: 2_000,
    },
  },
  /**
   * What a device has to prove before its steps are trusted (RULES A2, DV9):
   * a hardware-attested Keystore key for every snapshot, and a fresh Play
   * Integrity verdict now and then.
   */
  integrity: {
    android: {
      /**
       * The package the attestation and the Play verdict must name: the
       * Gradle `applicationId`, which is what a phone reports — not the
       * Kotlin `namespace`, which stays `com.vokve`. It was `com.vokve`
       * here until the app moved to `com.vokve.fitness` (2026-11-22), which
       * marked every real phone's key `wrong_package`.
       */
      packageName: 'com.vokve.fitness',
      /** SHA-256 (hex) of the release signing certificate(s). Empty skips the check — dev builds. */
      signingCertSha256: [] as string[],
    },
    /**
     * Apple App Attest (react-native-step-tracker-pro-ios): what a genuine
     * install's attestation must name. `teamId` is the developer team the
     * app is signed by — `APPLE_TEAM_ID` overrides it — and with neither set
     * an iPhone's key is kept as unattested rather than refused.
     * `environments`: the aaguids accepted. The app ships the `production`
     * entitlement for every build; `development` is accepted outside
     * production as well, for a build run with the sandbox entitlement.
     */
    ios: {
      bundleId: 'com.vokve.fitness',
      teamId: 'ZL38K343UT' as string | null,
      environments: ['production'] as ('development' | 'production')[],
    },
    playIntegrity: {
      /**
       * The Cloud project linked to the app in Play Console. Null, with no
       * `PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER` either, means a verdict is
       * never asked for.
       */
      cloudProjectNumber: null as number | null,
      /** A device's last verdict older than this is refreshed on its next upload. */
      freshHours: 6,
      /** How old a token may be when it arrives. */
      maxTokenAgeMinutes: 10,
    },
    /** How long an attestation challenge and an ingest nonce stay live. */
    challengeTtlSeconds: 600,
    nonceTtlSeconds: 600,
    /**
     * What a day must have proved about the phone before it can be verified.
     * Both start off, and both are meant to be turned on for the rollout
     * (A12, T9): until then the flags say what they would have cost, which
     * is the only honest way to pick a threshold.
     *
     * `requireAttested` — a Keystore key that could not be attested stops
     * being a 40-point penalty and becomes a refusal. Turn it on once the
     * shadow data shows how many genuine phones cannot attest at all.
     *
     * `requireVerdict` — a day that carried no Play Integrity verdict, on a
     * server that asks for one, stops being a 70-point penalty and becomes a
     * refusal. Turn it on once `cloudProjectNumber` is set and the fleet is
     * on a build that sends tokens.
     */
    requireAttested: false,
    requireVerdict: false,
  },
  app: {
    /**
     * The line a build must reach to be served at all (RULES DV6): below
     * it every request answers 426 and the app shows the wall. Raising this
     * is how an update is made mandatory — one config write, no deploy.
     */
    minVersion: { ios: '1.0.0', android: '1.0.0' },
    storeUrl: {
      ios: 'https://apps.apple.com/app/vokve',
      android: 'https://play.google.com/store/apps/details?id=com.vokve.fitness',
    },
    /**
     * Whether each store listing is live (RULES P21). The update wall sends
     * a build to `storeUrl` either way — that build came from the store —
     * but the website only draws a download button for a listing that is
     * up, and says "Coming soon" for one that is not.
     */
    storeListed: { ios: false, android: true },
    /**
     * What `GET /app/update` tells a build about its own version (RULES
     * DV12). Every word here is the server's, so a wall can go up, come
     * down or be reworded without shipping an app to say it; `{version}`,
     * `{latest}` and `{min}` are filled in.
     *
     * `nudgeOnNewer` is the difference between telling members about every
     * release and only about the ones that matter. On, a newer `current`
     * release in `app_releases` knocks once a day; off, only a build marked
     * `deprecated` does — which is the quieter default for an app that
     * ships often.
     */
    update: {
      nudgeOnNewer: true,
      /** How long a dismissed soft prompt stays quiet. */
      remindAfterHours: 24,
      hardTitle: 'Update VOKVE to continue',
      hardMessage:
        'This version of VOKVE ({version}) is no longer supported. Update to {latest} to carry on — your steps, coins and streak are safe.',
      softTitle: 'A new VOKVE is out',
      softMessage: 'Version {latest} is ready. Updating takes a moment and your place is kept.',
      actionLabel: 'Update now',
      laterLabel: 'Later',
    },
    /**
     * Which launcher icon phones show (RULES DV13), set from the panel's
     * App icon page — `PUT /admin/app-icon`, which checks every key against
     * `devices/appIcons.ts`; the generic config page leaves it alone.
     *
     * `base` is the everyday icon. `festive` is one switched on by hand and
     * wins over the schedule; `schedule` turns festive icons on and off by
     * itself, one window at a time (windows may not overlap). A member who
     * has turned festive icons off in the app keeps the base.
     */
    icon: {
      base: 'classic' as string,
      festive: null as string | null,
      schedule: [] as { id: string; icon: string; startsAt: string; endsAt: string; note: string | null }[],
    },
    /**
     * Maintenance mode (RULES DV14), switched from the panel's Maintenance
     * page — `PUT /admin/maintenance`; the generic config page leaves it
     * alone.
     *
     * While `enabled`, every member request answers `503 MAINTENANCE` and
     * the app draws the maintenance screen with `title` and `message`;
     * testers and staff carry on, with a strip that says it is on.
     * `endsAt` is when the team expects to be back (an ISO instant, or null
     * for "not said") — shown to members, never acted on: maintenance ends
     * when somebody switches it off. `startedAt`/`startedBy` are written by
     * the panel when it goes on.
     */
    maintenance: {
      enabled: false,
      title: "We'll be right back",
      message:
        'VOKVE is getting some upkeep and will be back shortly. Your steps keep counting on your phone and sync as soon as we are back.',
      endsAt: null as string | null,
      startedAt: null as string | null,
      startedBy: null as string | null,
    },
  },
  /**
   * The account's own knobs: how long a deletion can be called off for
   * (RULES P5), and how often a member may ask for their data.
   */
  account: {
    deletionGraceDays: 14,
    exportCooldownHours: 24,
    /**
     * The biggest avatar the API will store, in kilobytes, measured on the
     * decoded image. The app downscales to 512px before it uploads, which
     * lands well under this; the cap is what stops a hand-rolled client
     * posting a 12-megapixel photo.
     */
    avatarMaxKb: 512,
  },
  /**
   * How to reach the company and where its pages live (RULES P21): the
   * app's About and Help screens, the invite links it shares, and the
   * public website (`GET /site/company`) all read this one section, and
   * the panel's Contact & links page edits it — so an address or a number
   * changes everywhere at once, without a deploy or an app release.
   */
  support: {
    email: 'support@vokve.com',
    company: 'VOKVE Fitness',
    links: {
      privacy: 'https://vokve.com/privacy',
      terms: 'https://vokve.com/terms',
      licenses: 'https://vokve.com/licenses',
      website: 'https://vokve.com',
    },
    /**
     * Where a member's invite link points (RULES F6) — `{base}/{code}`. The
     * website's `/r/:code` page answers it and sends the visitor on to the
     * store until deep links exist.
     */
    inviteUrlBase: 'https://vokve.com/r',
    /** E.164. Null drops that way of reaching support from the page. */
    phone: '+918000000000' as string | null,
    /** The WhatsApp number, E.164; null until a business account exists. */
    whatsapp: null as string | null,
    /** The postal address the website prints under the company's name, one line per entry. */
    address: ['VOKVE Fitness', 'India'] as string[],
    /**
     * The Grievance Officer India's IT and data-protection rules ask the
     * site and the privacy policy to name. A null name leaves the title on
     * its own; a null email means "write to the support address".
     */
    grievanceOfficer: {
      name: null as string | null,
      email: null as string | null,
    },
    /** The company's social profiles, each a full https link; null leaves that one off the website. */
    social: {
      instagram: null as string | null,
      facebook: null as string | null,
      x: null as string | null,
      youtube: null as string | null,
      linkedin: null as string | null,
    },
    /** When support is at their desks; null when the line is always open. */
    hours: 'Mon–Sat, 9 am – 7 pm IST' as string | null,
    /**
     * What the help page promises about answering. A commitment, so it is
     * the server's to word and to change — never the app's.
     */
    responseTime: 'We usually reply within 24 hours.',
    chatTitle: 'Chat with our Support Team',
    chatLead: 'Still need help?',
    /**
     * The rows of the help centre, in the order it lists them (RULES P12).
     * `kind` says what a row opens — a shelf of articles (`faq`, narrowed
     * by `category`), the ways to reach us (`contact`), the form that opens
     * a ticket (`report`), or the step-by-step guide (`guide`). The icon
     * and the tint are names the app can draw; anything else is refused at
     * load, because an unknown glyph is a blank tile on a member's screen.
     */
    topics: [
      { id: 'faq', title: 'Frequently Asked Questions', subtitle: 'Find quick answers to common questions', kind: 'faq', category: null, icon: 'question', tint: 'destructive' },
      { id: 'contact', title: 'Contact Us', subtitle: 'Get in touch with our support team', kind: 'contact', category: null, icon: 'mail', tint: 'primary' },
      { id: 'report', title: 'Report an Issue', subtitle: 'Facing a problem? Let us know', kind: 'report', category: null, icon: 'alert', tint: 'success' },
      { id: 'orders', title: 'Orders & Shipping', subtitle: 'Track orders, returns and replacements', kind: 'faq', category: 'orders', icon: 'package', tint: 'brandAccent' },
      { id: 'coins', title: 'Coins & Rewards', subtitle: 'Learn about earning, redemption and expiry', kind: 'faq', category: 'coins', icon: 'coins', tint: 'gold' },
      { id: 'account', title: 'Account & Login', subtitle: 'Manage your account, login issues', kind: 'faq', category: 'account', icon: 'user', tint: 'destructive' },
      { id: 'privacy', title: 'Privacy & Security', subtitle: 'Your data and account safety', kind: 'faq', category: 'privacy', icon: 'shield', tint: 'purple' },
      { id: 'guide', title: 'App Guide', subtitle: 'How to use VOKVE (step by step)', kind: 'guide', category: null, icon: 'guide', tint: 'success' },
    ] as { id: string; title: string; subtitle: string; kind: string; category: string | null; icon: string; tint: string }[],
  },
  locale: { country: 'IN', timezone: 'Asia/Kolkata' },
  /**
   * The member area of the website (RULES WB1–WB4, D-151): signing in on
   * vokve.com and seeing the account there, shopping with the same coins,
   * and the links a product is shared by.
   */
  web: {
    /** Off: the website's sign-in says it is closed; sessions already open end at their next refresh. */
    enabled: true,
    /** The longest a website session lasts, however active (a refresh never takes it past this). */
    sessionDays: 30,
    /** A session nobody has used for this long ends at its next refresh. */
    idleDays: 7,
    /** Browsers one account may be signed in on at once; the oldest is signed out to make room. */
    maxSessions: 5,
    /** Tell the member, on their phone and in the feed, each time a browser signs in. */
    newSignInAlert: true,
    /**
     * Where a shared product link points — `{base}/{itemId}`. The website's
     * `/p/:id` answers it, and a phone with the app opens the product in the
     * app instead (Android App Links, iOS Universal Links).
     */
    productUrlBase: 'https://vokve.com/p',
  },
  /**
   * What the phones tell us about themselves (RULES P17). The trail's own
   * retention is the TTL on `events`; these are the limits on the two
   * operational feeds.
   */
  telemetry: {
    errors: {
      /**
       * New fault *groups* one install may open in a day. A build in a
       * crash loop whose message changes every time — an index in it, a
       * timestamp — would otherwise write a row a second; at this ceiling
       * the first fifty tell the story and the rest are dropped.
       */
      maxGroupsPerDevicePerDay: 50,
    },
    health: {
      /**
       * A health report older than this is not current state any more, and
       * the operator's read says so rather than showing a week-old verdict
       * as though it were now.
       */
      staleHours: 36,
    },
    /**
     * Where the diagnosis draws its lines (RULES P18). Thresholds rather
     * than code, because every one of them is a product judgement that only
     * a few weeks of real phones can settle: a fortnight in, these are
     * where the owner tunes "this is a problem" without a deploy.
     */
    problems: {
      /** Counting on and nothing reported for this long is a finding. */
      noUploadHours: 36,
      /** How far back the fault list is read. */
      errorDays: 7,
      /** How many *kinds* of handled error make it worth saying. */
      errorGroupsForFinding: 3,
      /** How many days back the unverified ones are counted. */
      unverifiedDays: 7,
    },
    /**
     * When the fleet is unwell enough to wake somebody (RULES P17).
     *
     * Everything the panel can show about a broken release, it could
     * already show — what it could not do is make anybody look. A tracker
     * that stops counting on one OEM does not announce itself: the members
     * walk, lose their days, and some of them leave, and support hears it
     * in words a week later.
     *
     * Shares rather than counts, so a threshold set on a thousand installs
     * still means the same thing on ten thousand. Each check also has a
     * floor: a fleet of four installs where one is unwell is 25% and means
     * nothing, and an alarm that cries at noise is an alarm people learn to
     * ignore — which is worse than having none.
     */
    alerts: {
      enabled: true,
      /** Installs a check needs to have looked at before it will speak. */
      minInstalls: 25,
      /** Fatal faults from one build in an hour before it is a crash wave. */
      fatalErrorsPerVersion: 25,
      /** Share of reporting installs whose step service is dead. */
      deadTrackerShare: 0.15,
      /** Share of signed-in, pushable installs that have stopped uploading. */
      staleSyncShare: 0.25,
      /** Share of pushed installs that never acknowledged the push. */
      undeliveredPushShare: 0.5,
      /** A phone's clock this far out makes its days and its reminders wrong. */
      clockSkewMs: 300_000,
      /** Installs out by that much before it is the fleet's problem. */
      clockSkewInstalls: 10,
      /** A route whose p95 is this slow, in milliseconds, is worth an alarm (RULES P24). */
      apiP95Ms: 1_500,
      /** Share of a route's requests answered with a server error. */
      apiErrorShare: 0.05,
      /** Requests a route needs in about twenty minutes before it is judged. */
      apiMinRequests: 50,
    },
  },
  /**
   * The automated messages (RULES M11): the built-in check-ins, summaries
   * and tips, and the operator's scheduled messages. Each automation's own
   * hour, days and words live in `notification_automations` and are edited
   * from the panel; these are the rules over all of them.
   */
  automations: {
    /** Off stops every automation and scheduled message at once; nothing else is touched. */
    enabled: true,
    /**
     * The most automated messages one member gets in their own day. The
     * member's own news — a goal reached, a saved reward now affordable —
     * is not counted, and is never held back by it.
     */
    maxPerDay: 3,
    /**
     * Only members whose phone has talked to us inside this many days get
     * the daily ones; past it they are the win-back's, not the morning
     * message's.
     */
    activeWithinDays: 30,
  },
  /**
   * The app-open pop-ups (RULES M14): the banner in a window over Home when
   * the app opens. Each pop-up's picture, schedule, audience and frequency
   * live in `app_popups`; these are the rules over all of them.
   */
  popups: {
    /** Off stops every pop-up at once; nothing else is touched. */
    enabled: true,
    /**
     * How several live pop-ups share one open: `single` shows the first by
     * priority, `carousel` shows up to `maxPerOpen` to swipe through, and
     * `rotate` shows one a time, the next one on the next open.
     */
    mode: 'carousel' as 'single' | 'carousel' | 'rotate',
    /** The most one carousel holds. */
    maxPerOpen: 3,
    /** Seconds a carousel stays on one before moving on by itself; 0 waits for a swipe. */
    autoAdvanceSeconds: 5,
    /**
     * The least time between two pop-up windows for one member, in minutes,
     * whatever each pop-up's own frequency says — so somebody opening the
     * app ten times an hour is not shown ten windows.
     */
    minMinutesBetween: 30,
    /**
     * A return from the background after at least this many minutes away
     * counts as an app open. 0 is cold starts only.
     */
    resumeAfterMinutes: 30,
    /** No pop-up in a member's first hours, while they are finding their way around. 0 is none. */
    newMemberQuietHours: 0,
  },
  /**
   * Home, top to bottom (RULES P23): which blocks the app draws and in what
   * order, and the heading over the ones that have one. Edited on the
   * panel's App home page; no release moves a block.
   *
   * `title` is null for a block that carries its own heading (the step ring,
   * the chart, the shortcuts, the water card); for a titled block, null means
   * the heading shipped here. The ids are `APP_HOME_SECTION_IDS`, checked on
   * every read — a list saved before a block existed is given it on read, in
   * the place this list puts it (`homeLayoutOf`).
   */
  home: {
    sections: [
      { id: 'stepGoal', enabled: true, title: null },
      { id: 'activity', enabled: true, title: null },
      { id: 'savingFor', enabled: true, title: null },
      { id: 'weeklySteps', enabled: true, title: null },
      { id: 'quickActions', enabled: true, title: null },
      { id: 'challenges', enabled: true, title: 'Your challenges' },
      { id: 'foods', enabled: true, title: 'Recommended food' },
      { id: 'hydration', enabled: true, title: null },
      { id: 'products', enabled: true, title: 'Recommended products' },
      { id: 'leaderboard', enabled: true, title: 'This week’s leaderboard' },
      { id: 'motivation', enabled: true, title: null },
    ] as { id: string; enabled: boolean; title: string | null }[],
  },
  /**
   * A product page below the photos, the price and the pickers (RULES R21,
   * D-128): which parts are drawn, in what order, under which headings —
   * edited on the panel's Product page like Home's blocks are on App home.
   * The ids are `PRODUCT_PAGE_SECTION_IDS`; a list saved before a part
   * existed is given it on read, where this list puts it.
   */
  productPage: {
    sections: [
      { id: 'offers', enabled: true, title: null },
      { id: 'delivery', enabled: true, title: 'Delivery details' },
      { id: 'details', enabled: true, title: 'Product highlights' },
      { id: 'priceDetails', enabled: true, title: 'Price details' },
      { id: 'similar', enabled: true, title: 'Similar products' },
      { id: 'ads', enabled: true, title: null },
      { id: 'reviews', enabled: true, title: 'Ratings & reviews' },
      { id: 'questions', enabled: true, title: 'Questions & answers' },
      { id: 'promotions', enabled: true, title: null },
      { id: 'moreForYou', enabled: true, title: 'More products for you' },
      { id: 'recommended', enabled: true, title: 'Recommended for you' },
      { id: 'recentlyViewed', enabled: true, title: 'Recently viewed' },
    ] as { id: string; enabled: boolean; title: string | null }[],
    /** The most products one shelf on the page carries. */
    shelfLimit: 10,
    /** Seconds a banner stays before the row moves on; 0 leaves it to the thumb. */
    bannerSeconds: 4,
    /** Answered questions and reviews shown before "See all". */
    questionsShown: 3,
    reviewsShown: 2,
    /** How far back "Recently viewed" reaches. Views older than this are deleted. */
    recentlyViewedDays: 90,
    /**
     * Photos with a review (D-130): how many one review may carry, how big
     * each may be, and whether the team approves them on the panel's
     * Reviews page before anyone else sees them. The writer always sees
     * their own, marked as waiting.
     */
    reviewPhotosMax: 5,
    reviewPhotoMaxKb: 1024,
    reviewPhotosNeedApproval: true,
    /**
     * Reported reviews (D-140): this many members reporting a review takes
     * it off the product page for everyone but its writer until the team
     * looks on the panel's Reviews page. 0 leaves every review up until the
     * team acts. A member who reports one never sees it again either way.
     */
    reviewReportsToHide: 3,
  },
  /**
   * Sponsored products in the shop (D-130): ad banners between the shop's
   * rows, every few products in a list or a search, and as a part of the
   * product page. Each ad is made on the panel's Product page — a picture,
   * or a product drawn as its own ad — with where it shows. `gridEvery` is
   * how many products a list shows between two ads (even, so a row of two
   * is never split); `perList` the most ads one list or row turns through.
   */
  shopAds: {
    enabled: true,
    label: 'Sponsored',
    gridEvery: 6,
    perList: 3,
    seconds: 5,
  },
};

export type AppConfig = typeof CONFIG_DEFAULTS;
