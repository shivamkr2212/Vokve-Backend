import { STARTER_TREE } from '../modules/commerce/starterTree.js';

/**
 * Catalogue fixtures, copied from the client's `seedData.workoutTemplates` so
 * a fresh database renders the same Workouts screen the mock did. Exercises
 * are flattened once — templates reference them by id.
 */
export const EXERCISES = [
  { _id: 'bench', name: 'Barbell Bench Press', muscleGroup: 'chest', equipment: 'barbell', isTimed: false },
  { _id: 'ohp', name: 'Overhead Press', muscleGroup: 'shoulders', equipment: 'barbell', isTimed: false },
  { _id: 'incline-db', name: 'Incline Dumbbell Press', muscleGroup: 'chest', equipment: 'dumbbell', isTimed: false },
  { _id: 'pushdown', name: 'Cable Tricep Pushdown', muscleGroup: 'triceps', equipment: 'cable', isTimed: false },
  { _id: 'deadlift', name: 'Deadlift', muscleGroup: 'back', equipment: 'barbell', isTimed: false },
  { _id: 'pullup', name: 'Pull-up', muscleGroup: 'back', equipment: 'bodyweight', isTimed: false },
  { _id: 'row', name: 'Barbell Row', muscleGroup: 'back', equipment: 'barbell', isTimed: false },
  { _id: 'curl', name: 'Dumbbell Curl', muscleGroup: 'biceps', equipment: 'dumbbell', isTimed: false },
  { _id: 'squat', name: 'Back Squat', muscleGroup: 'legs', equipment: 'barbell', isTimed: false },
  { _id: 'rdl', name: 'Romanian Deadlift', muscleGroup: 'glutes', equipment: 'barbell', isTimed: false },
  { _id: 'legpress', name: 'Leg Press', muscleGroup: 'legs', equipment: 'machine', isTimed: false },
  { _id: 'plank', name: 'Plank', muscleGroup: 'core', equipment: 'bodyweight', isTimed: true },
  { _id: 'row-erg', name: 'Rowing Intervals', muscleGroup: 'cardio', equipment: 'machine', isTimed: true },
  { _id: 'burpee', name: 'Burpees', muscleGroup: 'full_body', equipment: 'bodyweight', isTimed: true },
  { _id: 'goblet-squat', name: 'Goblet Squat', muscleGroup: 'legs', equipment: 'kettlebell', isTimed: false },
  { _id: 'band-pull-apart', name: 'Band Pull-Apart', muscleGroup: 'shoulders', equipment: 'band', isTimed: false },
  { _id: 'lat-pulldown', name: 'Lat Pulldown', muscleGroup: 'back', equipment: 'cable', isTimed: false },
  { _id: 'lunge', name: 'Walking Lunge', muscleGroup: 'legs', equipment: 'bodyweight', isTimed: false },
];

export const WORKOUT_TEMPLATES = [
  { _id: 'push-day', title: 'Push Day', description: 'Chest, shoulders and triceps. Heavy compounds first.', estimatedMinutes: 55,
    muscleGroups: ['chest', 'shoulders', 'triceps'], exerciseIds: ['bench', 'ohp', 'incline-db', 'pushdown'], sort: 1 },
  { _id: 'pull-day', title: 'Pull Day', description: 'Back and biceps, built around the deadlift.', estimatedMinutes: 60,
    muscleGroups: ['back', 'biceps'], exerciseIds: ['deadlift', 'pullup', 'row', 'curl'], sort: 2 },
  { _id: 'leg-day', title: 'Leg Day', description: 'Squat-focused lower body with posterior chain work.', estimatedMinutes: 65,
    muscleGroups: ['legs', 'glutes', 'core'], exerciseIds: ['squat', 'rdl', 'legpress', 'plank'], sort: 3 },
  { _id: 'conditioning', title: 'Conditioning', description: 'Twenty minutes of intervals to finish the week.', estimatedMinutes: 25,
    muscleGroups: ['cardio', 'full_body'], exerciseIds: ['row-erg', 'burpee'], sort: 4 },
];

export const APP_RELEASES = [
  { platform: 'ios', version: '1.0.0', build: '1', status: 'current', releasedAt: new Date('2026-09-01') },
  { platform: 'android', version: '1.0.0', build: '1', status: 'current', releasedAt: new Date('2026-09-01') },
];

/**
 * The catalogue: what you wear, what you train with, what you play with,
 * and the small things that go with any of them. Prices are paise (RULES
 * R11) with the list price they are struck against where there is one;
 * coins go towards them at the till (⚙ `commerce.coinShareMax` of the
 * goods, ⚙ `commerce.coinValuePaise` each), so at 30% and ₹0.25 a coin a
 * ₹799 tee takes up to 958 coins — about a fortnight of training.
 * `popularity` is a starting figure; every order adds to it.
 *
 * `paymentMode` is an item's own (RULES R11): the small rewards a member
 * walks their way to are `coins` and take nothing else, the heavy goods
 * are `money`, and everything without one follows ⚙ `commerce.paymentMode`
 * — coins towards part of the bill, money for the rest.
 */
const listed = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000);

/**
 * The shelves the shop opened with (RULES R9), and the subcategories the
 * items below are filed under.
 *
 * A row per shelf rather than the zod enum this used to be: an operator
 * adds a shelf in the panel and the app is told its label and icon, so the
 * seed owns these four and nothing else. A re-seed puts back a label
 * somebody renamed — these are the shop's own four — but it never touches
 * a shelf that was added after it.
 */
/**
 * The top of the tree (D-127): who it is for, or the sport. The four shelves
 * the shop opened with hang under Sports; Men, Women and Kids hold shelves
 * of the standard tree (`STARTER_TREE`) that the seeded items are *also*
 * listed on — the same tee on Sports › Sportswear, Men › Clothing and
 * Women › Clothing, one row and one stock count.
 */
export const SHOP_DEPARTMENTS = STARTER_TREE.map((department, index) => ({
  _id: department.slug,
  name: department.name,
  description: department.description,
  icon: department.icon,
  sort: index + 1,
  active: true,
}));

/** A shelf of the standard tree, as the seed writes it under its department. */
function starterShelf(slug: string, sort: number) {
  for (const department of STARTER_TREE) {
    const shelf = department.shelves.find(entry => entry.slug === slug);
    if (shelf) {
      return {
        _id: shelf.slug,
        name: shelf.name,
        description: '',
        icon: shelf.icon,
        sort,
        department: department.slug,
        subcategories: shelf.subcategories,
      };
    }
  }
  throw new Error(`No ${slug} in the standard tree`);
}

/** How many of `SHOP_CATEGORIES` are the four the shop opened with; the rest come from the standard tree. */
export const LEGACY_SHELVES = 4;

export const SHOP_CATEGORIES = [
  {
    _id: 'clothing',
    name: 'Sportswear',
    description: 'What you train in.',
    icon: 'shirt',
    sort: 1,
    department: 'sports',
    subcategories: ['T-shirts', 'Tops', 'Hoodies', 'Bottoms', 'Headwear', 'Socks'],
  },
  {
    _id: 'gym',
    name: 'Gym & Fitness',
    description: 'What you train with.',
    icon: 'dumbbell',
    sort: 2,
    department: 'sports',
    subcategories: ['Mats', 'Weights', 'Bands', 'Cardio', 'Support', 'Recovery'],
  },
  {
    _id: 'sports',
    name: 'Sports Gear',
    description: 'What you play with.',
    icon: 'trophy',
    sort: 3,
    department: 'sports',
    subcategories: ['Running', 'Cricket', 'Football', 'Badminton', 'Tennis', 'Swimming'],
  },
  {
    _id: 'accessories',
    name: 'Accessories',
    description: 'The small things that go with any of them.',
    icon: 'watch',
    sort: 4,
    department: 'sports',
    subcategories: ['Bottles', 'Bags', 'Towels', 'Wearables'],
  },
  starterShelf('men-clothing', 5),
  starterShelf('men-accessories', 6),
  starterShelf('women-clothing', 7),
  starterShelf('women-accessories', 8),
  starterShelf('kids-sports', 9),
];

/** Where each seeded item is also listed (D-127), by the item's slug. */
const ALSO_IN: Record<string, { category: string; subcategory: string }[]> = {
  tee: [{ category: 'men-clothing', subcategory: 'T-shirts' }, { category: 'women-clothing', subcategory: 'T-shirts & Tops' }],
  'tank-top': [{ category: 'men-clothing', subcategory: 'T-shirts' }],
  hoodie: [{ category: 'men-clothing', subcategory: 'Hoodies & Jackets' }, { category: 'women-clothing', subcategory: 'Hoodies & Jackets' }],
  shorts: [{ category: 'men-clothing', subcategory: 'Shorts & Joggers' }, { category: 'women-clothing', subcategory: 'Shorts & Joggers' }],
  joggers: [{ category: 'men-clothing', subcategory: 'Track Pants' }, { category: 'women-clothing', subcategory: 'Track Pants' }],
  'sports-bra': [{ category: 'women-clothing', subcategory: 'Sports Bras' }],
  cap: [{ category: 'men-clothing', subcategory: 'Caps' }, { category: 'women-clothing', subcategory: 'Caps' }],
  socks: [{ category: 'men-clothing', subcategory: 'Socks' }, { category: 'women-clothing', subcategory: 'Socks' }],
  'gym-gloves': [{ category: 'men-accessories', subcategory: 'Gloves' }, { category: 'women-accessories', subcategory: 'Gloves' }],
  'steel-bottle': [{ category: 'men-accessories', subcategory: 'Bottles' }, { category: 'women-accessories', subcategory: 'Bottles' }],
  shaker: [{ category: 'men-accessories', subcategory: 'Bottles' }, { category: 'women-accessories', subcategory: 'Bottles' }],
  'gym-bag': [{ category: 'men-accessories', subcategory: 'Bags' }, { category: 'women-accessories', subcategory: 'Bags' }],
  sweatbands: [
    { category: 'men-accessories', subcategory: 'Headbands & Wristbands' },
    { category: 'women-accessories', subcategory: 'Headbands & Wristbands' },
  ],
  football: [{ category: 'kids-sports', subcategory: 'Balls' }],
  'badminton-set': [{ category: 'kids-sports', subcategory: 'Rackets' }],
  'tennis-balls': [{ category: 'kids-sports', subcategory: 'Balls' }],
  'swim-goggles': [{ category: 'kids-sports', subcategory: 'Swimming' }],
};

/** The other places a seeded item is listed; empty for one listed only on its own shelf. */
export function seededAlsoIn(id: string): { category: string; subcategory: string }[] {
  return ALSO_IN[id] ?? [];
}

export const SHOP_ITEMS = [
  // ── Clothing ─────────────────────────────────────────────────────────────
  { _id: 'tee', title: 'VOKVE Training Tee', description: 'Breathable training tee with the wordmark across the chest. Sizes S–XXL.', price: 79900, mrp: 119900, category: 'clothing', subcategory: 'T-shirts', emoji: '👕', badge: 'bestseller', isDeal: false, featured: true, tags: ['tshirt', 't-shirt', 'top', 'gym wear'], sizes: ['S', 'M', 'L', 'XL', 'XXL'], popularity: 320, listedAt: listed(120), sort: 1 },
  { _id: 'tank-top', title: 'Mesh Tank Top', description: 'Lightweight mesh-back tank for leg day and summer runs.', price: 59900, mrp: 89900, category: 'clothing', subcategory: 'T-shirts', emoji: '🎽', badge: null, isDeal: false, featured: false, tags: ['vest', 'sleeveless', 'tank'], sizes: ['S', 'M', 'L', 'XL'], popularity: 140, listedAt: listed(60), sort: 2 },
  { _id: 'hoodie', title: 'VOKVE Hoodie', description: 'Heavyweight cotton hoodie for the walk to the gym.', price: 149900, mrp: 219900, category: 'clothing', subcategory: 'Hoodies', emoji: '🧥', badge: null, isDeal: false, featured: true, tags: ['sweatshirt', 'jumper', 'winter'], sizes: ['S', 'M', 'L', 'XL', 'XXL'], popularity: 210, listedAt: listed(90), sort: 3 },
  { _id: 'shorts', title: 'Training Shorts', description: 'Quick-dry shorts with a zipped phone pocket.', price: 69900, mrp: 99900, category: 'clothing', subcategory: 'Bottoms', emoji: '🩳', badge: null, isDeal: true, featured: true, tags: ['gym shorts', 'running'], sizes: ['S', 'M', 'L', 'XL'], popularity: 260, listedAt: listed(80), sort: 4 },
  { _id: 'joggers', title: 'Tapered Joggers', description: 'Four-way stretch joggers with a cuffed ankle.', price: 109900, mrp: null, category: 'clothing', subcategory: 'Bottoms', emoji: '👖', badge: 'new_arrival', isDeal: false, paymentMode: 'money', featured: false, tags: ['track pants', 'trousers', 'sweatpants'], sizes: ['S', 'M', 'L', 'XL'], popularity: 90, listedAt: listed(7), sort: 5 },
  { _id: 'sports-bra', title: 'Support Sports Bra', description: 'Medium-support bra with a racerback and wide underband.', price: 89900, mrp: 129900, category: 'clothing', subcategory: 'Tops', emoji: '🩱', badge: null, isDeal: false, featured: false, tags: ['bra', 'women', 'top'], sizes: ['S', 'M', 'L', 'XL'], popularity: 170, listedAt: listed(45), sort: 6 },
  { _id: 'cap', title: 'VOKVE Cap', description: 'Curved-peak cap, one size, embroidered logo.', price: 44900, mrp: 59900, category: 'clothing', subcategory: 'Headwear', emoji: '🧢', badge: 'limited', isDeal: false, featured: false, tags: ['hat', 'sun'], sizes: [], popularity: 180, listedAt: listed(100), sort: 7 },
  { _id: 'socks', title: 'Cushioned Socks · 3 pack', description: 'Ankle socks with a cushioned sole and arch band.', price: 29900, mrp: 44900, category: 'clothing', subcategory: 'Socks', emoji: '🧦', badge: null, isDeal: true, paymentMode: 'coins', featured: false, tags: ['ankle socks', 'pack'], sizes: [], popularity: 300, listedAt: listed(30), sort: 8 },

  // ── Gym ──────────────────────────────────────────────────────────────────
  { _id: 'yoga-mat', title: 'Yoga Mat', description: '6mm non-slip mat with a carry strap.', price: 99900, mrp: 149900, category: 'gym', subcategory: 'Mats', emoji: '🧘', badge: 'popular', isDeal: false, featured: true, tags: ['exercise mat', 'stretching', 'pilates'], sizes: [], popularity: 290, listedAt: listed(110), sort: 10 },
  { _id: 'resistance-bands', title: 'Resistance Band Set', description: 'Five loops, light through extra heavy.', price: 64900, mrp: 89900, category: 'gym', subcategory: 'Bands', emoji: '🔗', badge: null, isDeal: false, featured: true, tags: ['loop bands', 'booty bands', 'home workout'], sizes: [], popularity: 240, listedAt: listed(70), sort: 11 },
  { _id: 'wrist-wraps', title: 'Wrist Wraps', description: 'Elastic wraps for press days.', price: 34900, mrp: 49900, category: 'gym', subcategory: 'Support', emoji: '🧤', badge: null, isDeal: true, paymentMode: 'coins', featured: false, tags: ['lifting', 'bench', 'support'], sizes: [], popularity: 120, listedAt: listed(50), sort: 12 },
  { _id: 'lifting-straps', title: 'Lifting Straps', description: 'Padded cotton straps for deadlifts and rows.', price: 39900, mrp: null, category: 'gym', subcategory: 'Support', emoji: '🪢', badge: null, isDeal: false, featured: false, tags: ['deadlift', 'grip', 'straps'], sizes: [], popularity: 110, listedAt: listed(40), sort: 13 },
  { _id: 'gym-gloves', title: 'Grip Gym Gloves', description: 'Half-finger gloves with a silicone palm.', price: 49900, mrp: 69900, category: 'gym', subcategory: 'Support', emoji: '🥊', badge: null, isDeal: false, featured: false, tags: ['gloves', 'grip', 'weights'], sizes: ['S', 'M', 'L', 'XL'], popularity: 130, listedAt: listed(65), sort: 14 },
  { _id: 'foam-roller', title: 'Foam Roller', description: 'High-density 45cm roller for recovery days.', price: 69900, mrp: 99900, category: 'gym', subcategory: 'Recovery', emoji: '🧻', badge: null, isDeal: false, paymentMode: 'money', featured: false, tags: ['recovery', 'massage', 'mobility'], sizes: [], popularity: 150, listedAt: listed(55), sort: 15 },
  { _id: 'kettlebell-8', title: 'Kettlebell 8 kg', description: 'Cast-iron kettlebell with a powder-coat grip.', price: 179900, mrp: null, category: 'gym', subcategory: 'Weights', emoji: '🏋️', badge: 'new_arrival', isDeal: false, featured: false, tags: ['kettlebell', 'weights', 'strength'], sizes: [], popularity: 60, listedAt: listed(10), sort: 16 },
  { _id: 'jump-rope', title: 'Speed Rope', description: 'Ball-bearing speed rope, adjustable length.', price: 29900, mrp: 44900, category: 'gym', subcategory: 'Cardio', emoji: '➰', badge: null, isDeal: true, paymentMode: 'coins', featured: false, tags: ['skipping rope', 'jump rope', 'cardio'], sizes: [], popularity: 200, listedAt: listed(85), sort: 17 },

  // ── Sports ───────────────────────────────────────────────────────────────
  { _id: 'football', title: 'Match Football · Size 5', description: 'Machine-stitched size 5 ball for turf and grass.', price: 94900, mrp: 129900, category: 'sports', subcategory: 'Football', emoji: '⚽', badge: 'popular', isDeal: false, featured: true, tags: ['soccer', 'ball', 'football'], sizes: [], popularity: 230, listedAt: listed(75), sort: 20 },
  { _id: 'badminton-set', title: 'Badminton Racket Set', description: 'Two aluminium rackets with a carry sleeve.', price: 119900, mrp: 169900, category: 'sports', subcategory: 'Badminton', emoji: '🏸', badge: null, isDeal: false, featured: true, tags: ['racket', 'racquet', 'badminton'], sizes: [], popularity: 160, listedAt: listed(35), sort: 21 },
  { _id: 'shuttlecocks', title: 'Feather Shuttlecocks · 6', description: 'Tournament-grade feather shuttles, tube of six.', price: 39900, mrp: 54900, category: 'sports', subcategory: 'Badminton', emoji: '🪶', badge: null, isDeal: true, featured: false, tags: ['shuttle', 'birdie', 'badminton'], sizes: [], popularity: 190, listedAt: listed(20), sort: 22 },
  { _id: 'cricket-ball', title: 'Leather Cricket Ball', description: 'Four-piece leather ball, 156 g.', price: 54900, mrp: 69900, category: 'sports', subcategory: 'Cricket', emoji: '🏏', badge: null, isDeal: false, featured: false, tags: ['cricket', 'ball', 'leather'], sizes: [], popularity: 170, listedAt: listed(60), sort: 23 },
  { _id: 'tennis-balls', title: 'Tennis Balls · 3', description: 'Pressurised felt balls in a can of three.', price: 34900, mrp: null, category: 'sports', subcategory: 'Tennis', emoji: '🎾', badge: null, isDeal: false, featured: false, tags: ['tennis', 'ball', 'can'], sizes: [], popularity: 100, listedAt: listed(25), sort: 24 },
  { _id: 'swim-goggles', title: 'Anti-fog Swim Goggles', description: 'Mirrored lenses with a split silicone strap.', price: 49900, mrp: 74900, category: 'sports', subcategory: 'Swimming', emoji: '🥽', badge: null, isDeal: false, featured: false, tags: ['swimming', 'goggles', 'pool'], sizes: [], popularity: 80, listedAt: listed(15), sort: 25 },
  { _id: 'running-belt', title: 'Running Belt', description: 'Slim waist belt with a stretch pocket for a phone and keys.', price: 44900, mrp: 64900, category: 'sports', subcategory: 'Running', emoji: '🏃', badge: null, isDeal: true, featured: false, tags: ['running', 'waist bag', 'phone holder'], sizes: [], popularity: 140, listedAt: listed(28), sort: 26 },

  // ── Accessories ──────────────────────────────────────────────────────────
  { _id: 'steel-bottle', title: 'VOKVE Steel Bottle', description: '750ml double-wall steel — cold for 24 hours.', price: 59900, mrp: 89900, category: 'accessories', subcategory: 'Bottles', emoji: '🍶', badge: 'popular', isDeal: false, featured: true, tags: ['water bottle', 'flask', 'hydration'], sizes: [], popularity: 310, listedAt: listed(115), sort: 30 },
  { _id: 'shaker', title: 'Protein Shaker 600 ml', description: 'Leak-proof shaker with a mixing ball.', price: 24900, mrp: 34900, category: 'accessories', subcategory: 'Bottles', emoji: '🥤', badge: null, isDeal: false, featured: false, tags: ['shaker', 'protein', 'bottle'], sizes: [], popularity: 220, listedAt: listed(95), sort: 31 },
  { _id: 'gym-towel', title: 'Microfibre Towel', description: 'Quick-dry, with a clip for the rack.', price: 24900, mrp: null, category: 'accessories', subcategory: 'Towels', emoji: '🧺', badge: null, isDeal: false, featured: false, tags: ['towel', 'sweat'], sizes: [], popularity: 150, listedAt: listed(105), sort: 32 },
  { _id: 'gym-bag', title: 'Duffel Gym Bag', description: '30 L duffel with a shoe compartment and wet pocket.', price: 129900, mrp: 179900, category: 'accessories', subcategory: 'Bags', emoji: '🎒', badge: 'new_arrival', isDeal: false, featured: false, tags: ['bag', 'duffel', 'kit bag'], sizes: [], popularity: 70, listedAt: listed(5), sort: 33 },
  { _id: 'sweatbands', title: 'Sweatband Set', description: 'Headband and two wristbands in cotton terry.', price: 19900, mrp: 29900, category: 'accessories', subcategory: 'Wearables', emoji: '🎗️', badge: null, isDeal: true, featured: false, tags: ['headband', 'wristband', 'sweat'], sizes: [], popularity: 90, listedAt: listed(48), sort: 34 },
] as const;

/**
 * What a product page shows beyond the shelf card: the colours a line can
 * name (checked at the till like sizes), the fact or two by the price, the
 * key features, and the rest of the facts. Items with no entry show none of
 * those sections. No photos yet — the page draws the emoji until the
 * catalogue has them.
 */
const BLACK = { name: 'Black', hex: '#111111' };
const NAVY = { name: 'Navy', hex: '#1E2B5C' };
const GREY = { name: 'Grey', hex: '#8C8C8C' };
const CHARCOAL = { name: 'Charcoal', hex: '#2B2F38' };
const WHITE = { name: 'White', hex: '#F2F2F2' };
const CARE_COLD = { icon: 'care', label: 'Care Instructions', value: 'Machine wash cold, do not bleach' };

export const SHOP_ITEM_DETAILS: Record<string, {
  ribbon?: string;
  colors?: { name: string; hex: string }[];
  highlights?: { icon: string; label: string; value: string }[];
  features?: { icon: string; title: string; caption: string }[];
  specs?: { icon: string; label: string; value: string }[];
}> = {
  tee: {
    ribbon: 'Premium Quality',
    colors: [BLACK, NAVY, GREY, CHARCOAL],
    highlights: [{ icon: 'fabric', label: 'Fabric', value: 'Dry Fit Polyester' }],
    features: [
      { icon: 'breathable', title: 'Breathable', caption: 'Keeps you cool and dry' },
      { icon: 'lightweight', title: 'Lightweight', caption: 'Ultra light for maximum comfort' },
      { icon: 'stretch', title: 'Stretchable', caption: 'Flexible fabric for better movement' },
      { icon: 'durable', title: 'Durable', caption: 'Long lasting and strong' },
    ],
    specs: [
      { icon: 'category', label: 'Category', value: 'Unisex Activewear' },
      { icon: 'material', label: 'Material', value: '100% Polyester' },
      CARE_COLD,
    ],
  },
  'tank-top': {
    colors: [BLACK, WHITE, { name: 'Olive', hex: '#556B2F' }],
    highlights: [{ icon: 'fabric', label: 'Fabric', value: 'Mesh-back Polyester' }],
    features: [
      { icon: 'breathable', title: 'Breathable', caption: 'Mesh back lets heat out' },
      { icon: 'lightweight', title: 'Lightweight', caption: 'Barely there on a run' },
      { icon: 'quick_dry', title: 'Quick Dry', caption: 'Sweat dries off fast' },
    ],
    specs: [
      { icon: 'category', label: 'Category', value: 'Unisex Activewear' },
      { icon: 'material', label: 'Material', value: '92% Polyester, 8% Elastane' },
      CARE_COLD,
    ],
  },
  hoodie: {
    ribbon: 'Heavyweight Cotton',
    colors: [BLACK, { name: 'Grey Melange', hex: '#9A9A9A' }, NAVY],
    highlights: [{ icon: 'fabric', label: 'Fabric', value: '400 GSM Cotton Fleece' }],
    features: [
      { icon: 'insulated', title: 'Warm', caption: 'Brushed fleece inside' },
      { icon: 'durable', title: 'Durable', caption: 'Double-stitched seams' },
      { icon: 'check', title: 'Pocket', caption: 'Fits a phone and keys' },
    ],
    specs: [
      { icon: 'category', label: 'Category', value: 'Unisex Outerwear' },
      { icon: 'material', label: 'Material', value: '80% Cotton, 20% Polyester' },
      { icon: 'care', label: 'Care Instructions', value: 'Wash inside out, tumble dry low' },
    ],
  },
  shorts: {
    colors: [BLACK, NAVY],
    highlights: [{ icon: 'fabric', label: 'Fabric', value: 'Quick-dry Polyester' }],
    features: [
      { icon: 'quick_dry', title: 'Quick Dry', caption: 'Sweat dries off fast' },
      { icon: 'stretch', title: 'Stretchable', caption: 'Four-way stretch' },
      { icon: 'check', title: 'Zip Pocket', caption: 'Your phone stays put' },
    ],
    specs: [
      { icon: 'category', label: 'Category', value: 'Unisex Activewear' },
      { icon: 'material', label: 'Material', value: '88% Polyester, 12% Spandex' },
      CARE_COLD,
    ],
  },
  joggers: {
    colors: [BLACK, CHARCOAL],
    highlights: [{ icon: 'fabric', label: 'Fabric', value: 'Four-way Stretch Knit' }],
    features: [
      { icon: 'stretch', title: 'Stretchable', caption: 'Moves the way you do' },
      { icon: 'lightweight', title: 'Lightweight', caption: 'Warm without the weight' },
    ],
    specs: [
      { icon: 'category', label: 'Category', value: 'Unisex Activewear' },
      { icon: 'material', label: 'Material', value: '75% Polyester, 25% Elastane' },
      CARE_COLD,
    ],
  },
  'sports-bra': {
    colors: [BLACK, { name: 'Berry', hex: '#8E2C48' }],
    highlights: [{ icon: 'fit', label: 'Support', value: 'Medium' }],
    features: [
      { icon: 'breathable', title: 'Breathable', caption: 'Ventilated racerback' },
      { icon: 'stretch', title: 'Stretchable', caption: 'Moves with you' },
      { icon: 'quick_dry', title: 'Quick Dry', caption: 'Wicks sweat away' },
    ],
    specs: [
      { icon: 'category', label: 'Category', value: "Women's Activewear" },
      { icon: 'material', label: 'Material', value: '78% Nylon, 22% Spandex' },
      { icon: 'care', label: 'Care Instructions', value: 'Hand wash cold' },
    ],
  },
  cap: {
    highlights: [{ icon: 'fit', label: 'Fit', value: 'One size, adjustable strap' }],
    features: [
      { icon: 'breathable', title: 'Breathable', caption: 'Vented crown panels' },
      { icon: 'lightweight', title: 'Lightweight', caption: 'Unstructured crown' },
    ],
    specs: [
      { icon: 'material', label: 'Material', value: '100% Cotton twill' },
      { icon: 'care', label: 'Care Instructions', value: 'Spot clean only' },
    ],
  },
  socks: {
    highlights: [{ icon: 'material', label: 'Material', value: 'Cotton blend' }],
    features: [
      { icon: 'cushioned', title: 'Cushioned', caption: 'Padded sole' },
      { icon: 'breathable', title: 'Breathable', caption: 'Mesh top' },
    ],
    specs: [
      { icon: 'sizes', label: 'Fits', value: 'UK 6–11' },
      { icon: 'info', label: 'Pack', value: '3 pairs' },
      CARE_COLD,
    ],
  },
  'yoga-mat': {
    ribbon: 'Non-slip',
    highlights: [{ icon: 'dimensions', label: 'Size', value: '183 × 61 cm, 6 mm' }],
    features: [
      { icon: 'grip', title: 'Non-slip', caption: 'Grips on both sides' },
      { icon: 'cushioned', title: 'Cushioned', caption: '6 mm of padding' },
      { icon: 'lightweight', title: 'Lightweight', caption: '1 kg with strap' },
    ],
    specs: [
      { icon: 'material', label: 'Material', value: 'TPE, latex-free' },
      { icon: 'care', label: 'Care Instructions', value: 'Wipe clean with a damp cloth' },
    ],
  },
  'resistance-bands': {
    highlights: [{ icon: 'info', label: 'Set', value: '5 loops, 2–20 kg' }],
    features: [
      { icon: 'stretch', title: 'Five Levels', caption: 'Light to extra heavy' },
      { icon: 'durable', title: 'Durable', caption: 'Layered latex' },
    ],
    specs: [
      { icon: 'material', label: 'Material', value: 'Natural latex' },
      { icon: 'care', label: 'Care Instructions', value: 'Keep out of direct sun' },
    ],
  },
  'gym-gloves': {
    colors: [BLACK, GREY],
    features: [
      { icon: 'grip', title: 'Grip', caption: 'Silicone palm' },
      { icon: 'breathable', title: 'Breathable', caption: 'Mesh back' },
    ],
    specs: [
      { icon: 'material', label: 'Material', value: 'Neoprene and silicone' },
      { icon: 'care', label: 'Care Instructions', value: 'Hand wash, air dry' },
    ],
  },
  'foam-roller': {
    highlights: [{ icon: 'dimensions', label: 'Size', value: '45 × 15 cm' }],
    features: [
      { icon: 'durable', title: 'Firm', caption: 'Holds its shape' },
      { icon: 'lightweight', title: 'Lightweight', caption: 'Easy to carry' },
    ],
    specs: [{ icon: 'material', label: 'Material', value: 'High-density EVA foam' }],
  },
  'kettlebell-8': {
    highlights: [{ icon: 'weight', label: 'Weight', value: '8 kg' }],
    features: [
      { icon: 'durable', title: 'Durable', caption: 'Solid cast iron' },
      { icon: 'grip', title: 'Grip', caption: 'Powder-coat handle' },
    ],
    specs: [{ icon: 'material', label: 'Material', value: 'Cast iron, powder coat' }],
  },
  football: {
    highlights: [{ icon: 'sizes', label: 'Size', value: '5 (official)' }],
    features: [
      { icon: 'durable', title: 'Durable', caption: 'Machine-stitched panels' },
      { icon: 'check', title: 'All Surfaces', caption: 'Turf and grass' },
    ],
    specs: [
      { icon: 'material', label: 'Material', value: 'PU leather' },
      { icon: 'weight', label: 'Weight', value: '410–450 g' },
    ],
  },
  'steel-bottle': {
    ribbon: 'Cold for 24 hours',
    colors: [BLACK, { name: 'Steel', hex: '#A7ADB4' }, { name: 'Orange', hex: '#E8572A' }],
    highlights: [{ icon: 'capacity', label: 'Capacity', value: '750 ml' }],
    features: [
      { icon: 'insulated', title: 'Insulated', caption: 'Cold 24 h, hot 12 h' },
      { icon: 'waterproof', title: 'Leak-proof', caption: 'Screw-top seal' },
      { icon: 'durable', title: 'Durable', caption: 'Food-grade 18/8 steel' },
    ],
    specs: [
      { icon: 'material', label: 'Material', value: 'Stainless steel 18/8' },
      { icon: 'care', label: 'Care Instructions', value: 'Hand wash only' },
    ],
  },
  shaker: {
    highlights: [{ icon: 'capacity', label: 'Capacity', value: '600 ml' }],
    features: [{ icon: 'waterproof', title: 'Leak-proof', caption: 'Snap-lock lid' }],
    specs: [
      { icon: 'material', label: 'Material', value: 'BPA-free plastic' },
      { icon: 'care', label: 'Care Instructions', value: 'Dishwasher safe, top rack' },
    ],
  },
  'gym-bag': {
    colors: [BLACK, NAVY],
    highlights: [{ icon: 'capacity', label: 'Capacity', value: '30 L' }],
    features: [
      { icon: 'waterproof', title: 'Water-resistant', caption: 'Coated base' },
      { icon: 'durable', title: 'Durable', caption: 'Ripstop polyester' },
    ],
    specs: [
      { icon: 'material', label: 'Material', value: '600D Polyester' },
      { icon: 'dimensions', label: 'Size', value: '50 × 28 × 25 cm' },
    ],
  },
};

/**
 * Two starter coupons (RULES R16), so the basket's coupon box has something
 * to accept. Operators add and retire the rest in `coupons`; the seed only
 * inserts these if absent, so an edit — or a redemption count — survives a
 * re-seed.
 */
export const COUPONS = [
  { _id: 'WELCOME10', title: '10% off, up to ₹150', kind: 'percent', value: 10, maxDiscount: 15000, minSubtotal: 49900, perUserLimit: 1, maxRedemptions: null, startsAt: null, endsAt: null, active: true },
  { _id: 'FIT50', title: '₹50 off orders of ₹799 or more', kind: 'flat', value: 5000, maxDiscount: null, minSubtotal: 79900, perUserLimit: 3, maxRedemptions: null, startsAt: null, endsAt: null, active: true },
];

/** A demo quantity to start; the limited cap with three, and one sold-out line so that state can be seen. */
export const SHOP_STOCK = SHOP_ITEMS.map(item => ({
  _id: item._id,
  onHand: item._id === 'gym-towel' ? 0 : item.badge === 'limited' ? 3 : 25,
  lowStockAt: 5,
}));

/**
 * The help centre's starting articles. Written as answers to what a member
 * would actually type into the search box — "my coins are gone", "wrong
 * size" — rather than as headings from our own org chart.
 */
export const SUPPORT_FAQS = [
  { _id: 'faq-coins-earn', category: 'coins', question: 'How do I earn coins?', sort: 1,
    answer: 'Walking, finishing a workout, keeping a streak, winning a challenge and inviting friends all pay coins. Steps pay a little every 100 you walk, a workout pays a fixed amount, and streak milestones pay a bonus. There is a daily ceiling across everything so one big day cannot pay forever.',
    tags: ['earning', 'steps', 'rewards', 'points'] },
  { _id: 'faq-coins-missing', category: 'coins', question: 'My coins did not arrive. Where are they?', sort: 2,
    answer: 'Step coins are held briefly while we check the day looks real, and appear as "pending" in your wallet until then. If you have hit the daily cap, anything further that day pays nothing — the cap resets at midnight in your timezone. Coin History shows every credit with its reason.',
    tags: ['missing', 'pending', 'not credited', 'cap'] },
  { _id: 'faq-coins-expiry', category: 'coins', question: 'Do my coins expire?', sort: 3,
    answer: 'Coins expire after 90 days without a step sync. Every time your phone sends its steps the whole window starts again — however many steps were in it. Earning coins another way, and spending them, do not reset it. We warn you 14 days and 3 days before.',
    tags: ['expire', 'expiry', 'lost coins'] },
  { _id: 'faq-orders-pay', category: 'payments', question: 'How much can I pay with coins?', sort: 1,
    answer: 'Coins cover up to 30% of the items in an order, at ₹0.25 a coin; the rest, and delivery, is paid by card or UPI. The checkout shows the exact split before you pay and you can use fewer coins if you want to save them.',
    tags: ['discount', 'split', 'upi', 'card', 'price'] },
  { _id: 'faq-orders-track', category: 'orders', question: 'Where is my order?', sort: 1,
    answer: 'My Orders shows every order and where it is. Once it ships you get a tracking reference there and a notification. Most orders reach you in 2–4 working days.',
    tags: ['tracking', 'delivery', 'shipped', 'late'] },
  { _id: 'faq-orders-cancel', category: 'orders', question: 'Can I cancel or return an order?', sort: 2,
    answer: 'You can cancel from the order page any time before it ships — the coins go straight back to your wallet and any money is refunded to where it came from. After it ships, open a support ticket and we will sort out a return.',
    tags: ['cancel', 'return', 'refund'] },
  { _id: 'faq-tracking-steps', category: 'tracking', question: 'My steps are not being counted', sort: 1,
    answer: 'VOKVE reads steps from your phone\u2019s health service. Check that VOKVE still has permission, that battery optimisation is not stopping it in the background, and that you have opened the app at least once today. Steps sync when the app opens.',
    tags: ['steps', 'health connect', 'permission', 'not counting', 'pedometer'] },
  { _id: 'faq-account-email', category: 'account', question: 'How do I change my email or phone number?', sort: 1,
    answer: 'Account \u2192 Security. Enter your password and the new address or number; we send a code to the new one and it only moves once that code passes. The old one keeps working until then.',
    tags: ['email', 'phone', 'number', 'change', 'update'] },
  { _id: 'faq-account-delete', category: 'account', question: 'How do I delete my account?', sort: 2,
    answer: 'Account \u2192 Privacy \u2192 Delete account. Deletion is scheduled 14 days ahead so you can change your mind — cancel it from the same screen any time before then. After that your personal data is erased; order and payment records are kept anonymised for accounting.',
    tags: ['delete', 'close account', 'remove', 'gdpr'] },
  { _id: 'faq-account-data', category: 'account', question: 'Can I get a copy of my data?', sort: 3,
    answer: 'Yes \u2014 Account \u2192 Privacy \u2192 Download my data gives you a JSON file with your profile, activity, workouts, orders, addresses and notifications. You can ask for one once a day.',
    tags: ['export', 'download', 'copy', 'gdpr', 'data'] },
  { _id: 'faq-other-support', category: 'other', question: 'How do I reach a human?', sort: 1,
    answer: 'Open a ticket from Help & Support and we will reply inside the app. Tickets carry your app version and device automatically, so you do not have to describe your phone to us.',
    tags: ['contact', 'human', 'ticket', 'email us'] },
  { _id: 'faq-privacy-data', category: 'privacy', question: 'What data does VOKVE collect, and why?', sort: 1,
    answer: 'Your steps and workouts, so we can pay coins for them; your profile and address, so an order reaches you; and what you do in the app, so it keeps working. Health data never leaves your account and is never sold. Account \u2192 Privacy lists every switch and what turning it off stops.',
    tags: ['data', 'privacy', 'health', 'collect', 'sell', 'gdpr'] },
  { _id: 'faq-privacy-health', category: 'privacy', question: 'Who can see my health data?', sort: 2,
    answer: 'Only you. Steps and workouts are read from your phone\u2019s health service with your permission and are shown to nobody else; the leaderboard shows a rank and a first name, never the readings behind it. You can revoke the permission in your phone\u2019s settings at any time \u2014 the app keeps working, it just stops paying step coins.',
    tags: ['health connect', 'healthkit', 'who can see', 'leaderboard', 'share'] },
  { _id: 'faq-privacy-password', category: 'privacy', question: 'How do I keep my account safe?', sort: 3,
    answer: 'Use a password you do not use anywhere else, keep the email and phone on the account current \u2014 they are how we reach you if something looks wrong \u2014 and sign out of devices you no longer use from Account \u2192 Security. We ask for a code before anything sensitive.',
    tags: ['password', 'safety', 'security', 'hacked', 'sessions', 'login'] },
] as const;

/**
 * The app guide behind the "App Guide" row of the help centre: what a new
 * member should do, in the order they should do it. Written as steps rather
 * than prose because that is how it is read \u2014 phone in one hand, app
 * open in the other.
 */
export const SUPPORT_GUIDE_SECTIONS = [
  {
    _id: 'guide-start', title: 'Getting started', icon: 'guide', tint: 'primary', sort: 1,
    summary: 'Set the app up once and it keeps count for you.',
    steps: [
      { title: 'Create your account', body: 'Sign up with your phone and email. Both are verified with a code, because they are how we reach you about an order or a problem.' },
      { title: 'Allow step tracking', body: 'VOKVE reads steps from your phone\u2019s health service. Without that permission the app still works, but it cannot pay you for walking.' },
      { title: 'Set your daily goal', body: 'Home \u2192 your step card \u2192 the goal. Pick something you will actually hit; you can change it any day.' },
    ],
  },
  {
    _id: 'guide-earn', title: 'Earning coins', icon: 'coins', tint: 'gold', sort: 2,
    summary: 'Every coin comes from something you did.',
    steps: [
      { title: 'Walk', body: 'Steps pay a little for every 100 you walk, up to a daily ceiling. They are held briefly while we check the day looks real, then land in your wallet.' },
      { title: 'Keep a streak', body: 'Hitting your goal on consecutive days pays a bonus at each milestone. Miss a day and a freeze can save the run.' },
      { title: 'Finish a challenge', body: 'Challenges pay a fixed reward and some pay a badge. The board shows what is open and how far along you are.' },
      { title: 'Invite a friend', body: 'You both get coins once they join and walk their first day. Your code is on the Refer & Earn screen.' },
    ],
  },
  {
    _id: 'guide-spend', title: 'Spending coins', icon: 'package', tint: 'brandAccent', sort: 3,
    summary: 'Coins come off the bill at the till.',
    steps: [
      { title: 'Find something in the shop', body: 'Every product shows what it costs and how much of that coins can cover.' },
      { title: 'Choose how to pay', body: 'Some rewards are coins only; others take coins for part of the bill and card or UPI for the rest. The payment page shows the split before anything is taken.' },
      { title: 'Confirm', body: 'A coins-only order asks you to confirm the deduction, then it is placed. An order with money in it opens the payment sheet for exactly what is left.' },
    ],
  },
  {
    _id: 'guide-orders', title: 'Your orders', icon: 'package', tint: 'success', sort: 4,
    summary: 'Where it is, and what to do if something is wrong.',
    steps: [
      { title: 'Track it', body: 'My Orders shows every order and the stop it has reached. Once it ships you get a tracking link and a notification.' },
      { title: 'Change where it goes', body: 'Until it is packed you can send an order to another saved address from the order page.' },
      { title: 'Cancel or return', body: 'Cancel from the order page any time before it ships \u2014 coins go straight back. After it arrives, the returns window on the order page says how long you have.' },
    ],
  },
  {
    _id: 'guide-safe', title: 'Staying in control', icon: 'shield', tint: 'purple', sort: 5,
    summary: 'Your data, your notifications, your account.',
    steps: [
      { title: 'Choose what you hear about', body: 'Account \u2192 Notifications turns each kind of message on or off, and sets quiet hours.' },
      { title: 'See what we hold', body: 'Account \u2192 Privacy lists every switch, and will send you a copy of your data.' },
      { title: 'Keep the account yours', body: 'Account \u2192 Security shows every signed-in device and can sign the others out.' },
    ],
  },
] as const;

/**
 * The challenge catalogue (RULES §C), from the board the app was designed
 * around. The rewards are the inherited ones (D-32 — the owner rebalances
 * them in `challenge_definitions`; the daily ceiling applies regardless).
 * `startsInDays` sets a challenge's opening day the first time it is seeded,
 * relative to that day; a re-seed never moves it.
 */
export const CHALLENGES = [
  { _id: 'ch-10k-steps', title: '10K Steps Challenge', description: 'Walk 10,000 steps in a day', emoji: '👟', metric: 'steps', cadence: 'daily', goal: 10_000, rewardCoins: 200, rewardsBadge: true, badgeId: 'a-10k-steps', sort: 1, startsInDays: null },
  { _id: 'ch-burn-500', title: 'Burn 500 Calories', description: 'Burn 500 calories in a day', emoji: '🔥', metric: 'calories', cadence: 'daily', goal: 500, rewardCoins: 150, rewardsBadge: true, badgeId: 'a-cal-burner', sort: 2, startsInDays: null },
  { _id: 'ch-30-min-active', title: '30 Min Active Time', description: 'Be active for 30 minutes', emoji: '⏱️', metric: 'minutes', cadence: 'daily', goal: 30, rewardCoins: 100, rewardsBadge: true, badgeId: 'a-active-30', sort: 3, startsInDays: null },
  { _id: 'ch-week-step-master', title: 'Weekly Step Master', description: 'Walk 70,000 steps this week', emoji: '🚶', metric: 'steps', cadence: 'weekly', goal: 70_000, rewardCoins: 800, rewardsBadge: true, badgeId: 'a-step-master', sort: 4, startsInDays: null },
  { _id: 'ch-month-mover', title: 'Monthly Mover', description: 'Log 900 active minutes this month', emoji: '🗓️', metric: 'minutes', cadence: 'monthly', goal: 900, rewardCoins: 2_000, rewardsBadge: true, badgeId: 'a-month-mover', sort: 5, startsInDays: null },
  { _id: 'ch-15k-steps', title: '15K Steps Challenge', description: 'Walk 15,000 steps in a day', emoji: '🏃', metric: 'steps', cadence: 'daily', goal: 15_000, rewardCoins: 300, rewardsBadge: false, badgeId: null, sort: 6, startsInDays: 1 },
  { _id: 'ch-7-day-consistency', title: '7 Days Consistency', description: 'Hit your daily goal for 7 days', emoji: '⭐', metric: 'days', cadence: 'weekly', goal: 7, rewardCoins: 500, rewardsBadge: true, badgeId: 'a-7-day-streak', sort: 7, startsInDays: 2 },
  { _id: 'ch-weekend-warrior', title: 'Weekend Warrior', description: 'Finish two workouts this week', emoji: '🎯', metric: 'workouts', cadence: 'weekly', goal: 2, rewardCoins: 200, rewardsBadge: false, badgeId: null, sort: 8, startsInDays: 5 },
  { _id: 'ch-monthly-marathon', title: 'Monthly Marathon', description: 'Cover 300,000 steps in a month', emoji: '🏅', metric: 'steps', cadence: 'monthly', goal: 300_000, rewardCoins: 1_500, rewardsBadge: true, badgeId: 'a-marathon', sort: 9, startsInDays: 9 },
] as const;

/**
 * The achievement shelf (RULES C7). `rule`/`threshold` unlock a badge on its
 * own — the member's best day, longest streak or running total reaching it;
 * a badge with no rule is a challenge's to give.
 *
 * `title` is what the badge is called on its own screen, where there is room
 * for more than the label a 48pt ring sits under. `rewardCoins` is what it
 * pays once ⚙ `coins.achievements.enabled` is on — inherited figures the
 * owner rebalances here (D-32), and nothing is minted while the flag is off.
 */
export const ACHIEVEMENTS = [
  { _id: 'a-10k-steps', label: '10K Steps', title: '10K Steps Champion', value: 10_000, metric: 'steps', rule: 'best_day_steps', threshold: 10_000, rewardCoins: 50, sort: 1 },
  { _id: 'a-cal-burner', label: 'Cal Burner', title: 'Calorie Burner', value: 500, metric: 'calories', rule: 'best_day_calories', threshold: 500, rewardCoins: 50, sort: 2 },
  { _id: 'a-active-30', label: 'Active 30', title: 'Active 30 Achiever', value: 30, metric: 'minutes', rule: 'best_day_minutes', threshold: 30, rewardCoins: 50, sort: 3 },
  { _id: 'a-7-day-streak', label: '7 Days Streak', title: '7 Day Streaker', value: 7, metric: 'days', rule: 'longest_streak', threshold: 7, rewardCoins: 75, sort: 4 },
  { _id: 'a-first-challenge', label: 'First Challenge', title: 'First Challenge Finisher', value: 1, metric: 'workouts', rule: 'challenges_completed', threshold: 1, rewardCoins: 25, sort: 5 },
  { _id: 'a-15k-steps', label: '15K Steps', title: '15K Steps Champion', value: 15_000, metric: 'steps', rule: 'best_day_steps', threshold: 15_000, rewardCoins: 100, sort: 6 },
  { _id: 'a-cal-crusher', label: 'Cal Crusher', title: 'Calorie Crusher', value: 1_000, metric: 'calories', rule: 'best_day_calories', threshold: 1_000, rewardCoins: 100, sort: 7 },
  { _id: 'a-active-60', label: 'Active 60', title: 'Active 60 Achiever', value: 60, metric: 'minutes', rule: 'best_day_minutes', threshold: 60, rewardCoins: 100, sort: 8 },
  { _id: 'a-30-day-streak', label: '30 Days Streak', title: '30 Day Streaker', value: 30, metric: 'days', rule: 'longest_streak', threshold: 30, rewardCoins: 250, sort: 9 },
  { _id: 'a-ten-workouts', label: 'Ten Workouts', title: 'Ten Workouts Strong', value: 10, metric: 'workouts', rule: 'total_workouts', threshold: 10, rewardCoins: 150, sort: 10 },
  { _id: 'a-20k-steps', label: '20K Steps', title: '20K Steps Champion', value: 20_000, metric: 'steps', rule: 'best_day_steps', threshold: 20_000, rewardCoins: 200, sort: 11 },
  { _id: 'a-cal-machine', label: 'Cal Machine', title: 'Calorie Machine', value: 2_000, metric: 'calories', rule: 'best_day_calories', threshold: 2_000, rewardCoins: 200, sort: 12 },
  { _id: 'a-active-120', label: 'Active 120', title: 'Active 120 Achiever', value: 120, metric: 'minutes', rule: 'best_day_minutes', threshold: 120, rewardCoins: 200, sort: 13 },
  { _id: 'a-90-day-streak', label: '90 Days Streak', title: '90 Day Streaker', value: 90, metric: 'days', rule: 'longest_streak', threshold: 90, rewardCoins: 750, sort: 14 },
  { _id: 'a-fifty-workouts', label: 'Fifty Workouts', title: 'Fifty Workouts Strong', value: 50, metric: 'workouts', rule: 'total_workouts', threshold: 50, rewardCoins: 500, sort: 15 },
  { _id: 'a-step-master', label: 'Step Master', title: 'Weekly Step Master', value: 70_000, metric: 'steps', rule: null, threshold: null, rewardCoins: 150, sort: 16 },
  { _id: 'a-month-mover', label: 'Month Mover', title: 'Monthly Mover', value: 900, metric: 'minutes', rule: null, threshold: null, rewardCoins: 300, sort: 17 },
  { _id: 'a-marathon', label: 'Marathoner', title: 'Monthly Marathoner', value: 300_000, metric: 'steps', rule: null, threshold: null, rewardCoins: 500, sort: 18 },
] as const;

/**
 * The app's standing words, one shown per topic per day in rotation. The
 * seed keeps the wording current, like the help articles; an operator adds
 * or retires a tip in `content_tips` (`active`).
 */
export const CONTENT_TIPS = [
  { _id: 'motivation-1', topic: 'motivation', title: null, text: 'Small steps every day lead to big results.', sort: 1 },
  { _id: 'motivation-2', topic: 'motivation', title: null, text: 'You do not have to be fast. You only have to keep going.', sort: 2 },
  { _id: 'motivation-3', topic: 'motivation', title: null, text: 'Consistency beats intensity, every time.', sort: 3 },
  { _id: 'motivation-4', topic: 'motivation', title: null, text: 'Every step counts — the first one most of all.', sort: 4 },
  { _id: 'motivation-5', topic: 'motivation', title: null, text: 'A walk today is a better day tomorrow.', sort: 5 },
  { _id: 'hydration-1', topic: 'hydration', title: null, text: "Drink water regularly; don't wait until thirsty.", sort: 1 },
  { _id: 'hydration-2', topic: 'hydration', title: null, text: 'Start the day with a glass of water, before tea or coffee.', sort: 2 },
  { _id: 'hydration-3', topic: 'hydration', title: null, text: 'Keep a bottle in sight — you drink more of what you can see.', sort: 3 },
  { _id: 'hydration-4', topic: 'hydration', title: null, text: 'Add a glass for every hour of exercise.', sort: 4 },
  { _id: 'reminders-1', topic: 'reminders', title: 'Small sips, big difference', text: 'A glass every couple of hours beats a litre in one go — your body can only take in so much at a time.', sort: 1 },
  { _id: 'reminders-2', topic: 'reminders', title: 'Pair it with a habit', text: 'Tie a reminder to something you already do — a meeting, a meal — and it sticks.', sort: 2 },
  { _id: 'nutrition-1', topic: 'nutrition', title: null, text: 'Add more protein to your dinner for better muscle recovery.', sort: 1 },
  { _id: 'nutrition-2', topic: 'nutrition', title: null, text: 'Fill half your plate with vegetables at lunch and dinner.', sort: 2 },
  { _id: 'nutrition-3', topic: 'nutrition', title: null, text: 'Swap one sugary drink a day for water or buttermilk.', sort: 3 },
  { _id: 'health-1', topic: 'health', title: null, text: 'Drink enough water, eat balanced meals and sleep well.', sort: 1 },
  { _id: 'health-2', topic: 'health', title: null, text: 'Seven to nine hours of sleep does more for your numbers than any supplement.', sort: 2 },
  { _id: 'health-3', topic: 'health', title: null, text: 'Take readings at the same time of day so they compare fairly.', sort: 3 },
  { _id: 'heart-rate-1', topic: 'heart_rate', title: 'Keep Your Heart Healthy', text: 'Regular exercise, good sleep and a balanced diet', sort: 1 },
  { _id: 'heart-rate-2', topic: 'heart_rate', title: 'Measure at rest', text: 'Sit quietly for five minutes before you take a reading', sort: 2 },
  { _id: 'blood-pressure-1', topic: 'blood_pressure', title: 'Keep Your BP In Check', text: 'Stay active, sleep well and monitor regularly', sort: 1 },
  { _id: 'blood-pressure-2', topic: 'blood_pressure', title: 'Watch the salt', text: 'Less salt in cooking and fewer packaged snacks help keep pressure down', sort: 2 },
] as const;

/**
 * The food library everyone sees (RULES N8), from the add-meal screen's
 * catalogue; `quickAdd` marks its shortcuts. Members' own foods live in the
 * same collection with an owner and are never seeded.
 */
export const FOOD_ITEMS = [
  {"_id": "fl-oats", "name": "Oats (Cooked)", "portion": "1 Cup (150 g)", "emoji": "🥣", "dietTypes": [], "calories": 150, "proteinG": 5, "carbsG": 27, "fatsG": 3, "fiberG": 4, "quickAdd": true, "sort": 1},
  {"_id": "fl-banana", "name": "Banana", "portion": "1 Medium (118 g)", "emoji": "🍌", "dietTypes": [], "calories": 89, "proteinG": 1, "carbsG": 23, "fatsG": 0.3, "fiberG": 2.6, "quickAdd": true, "sort": 2},
  {"_id": "fl-egg", "name": "Boiled Egg", "portion": "1 Large (50 g)", "emoji": "🥚", "dietTypes": ["eggetarian", "non_vegetarian"], "calories": 78, "proteinG": 6, "carbsG": 0.6, "fatsG": 5, "fiberG": 0, "quickAdd": true, "sort": 3},
  {"_id": "fl-peanut-butter", "name": "Peanut Butter", "portion": "1 Tbsp (16 g)", "emoji": "🥜", "dietTypes": [], "calories": 94, "proteinG": 4, "carbsG": 3, "fatsG": 8, "fiberG": 1, "quickAdd": true, "sort": 4},
  {"_id": "fl-brown-rice", "name": "Brown Rice", "portion": "1 Cup (150 g)", "emoji": "🍚", "dietTypes": [], "calories": 215, "proteinG": 5, "carbsG": 45, "fatsG": 1.8, "fiberG": 3.5, "quickAdd": false, "sort": 5},
  {"_id": "fl-dal", "name": "Dal", "portion": "1 Bowl (150 g)", "emoji": "🍲", "dietTypes": [], "calories": 180, "proteinG": 10, "carbsG": 22, "fatsG": 5, "fiberG": 6, "quickAdd": false, "sort": 6},
  {"_id": "fl-paneer", "name": "Paneer", "portion": "100 g", "emoji": "🧀", "dietTypes": ["vegetarian", "eggetarian", "non_vegetarian"], "calories": 265, "proteinG": 18, "carbsG": 6, "fatsG": 20, "fiberG": 0, "quickAdd": false, "sort": 7},
  {"_id": "fl-curd", "name": "Curd", "portion": "1 Bowl (150 g)", "emoji": "🥛", "dietTypes": ["vegetarian", "eggetarian", "non_vegetarian"], "calories": 98, "proteinG": 6, "carbsG": 8, "fatsG": 4, "fiberG": 0, "quickAdd": false, "sort": 8},
  {"_id": "fl-roti", "name": "Roti", "portion": "1 Piece (40 g)", "emoji": "🫓", "dietTypes": [], "calories": 104, "proteinG": 3, "carbsG": 20, "fatsG": 1.5, "fiberG": 2, "quickAdd": false, "sort": 9},
  {"_id": "fl-chicken", "name": "Grilled Chicken", "portion": "100 g", "emoji": "🍗", "dietTypes": ["non_vegetarian"], "calories": 165, "proteinG": 31, "carbsG": 0, "fatsG": 3.6, "fiberG": 0, "quickAdd": false, "sort": 10},
  {"_id": "fl-salad", "name": "Mixed Salad", "portion": "1 Bowl (120 g)", "emoji": "🥗", "dietTypes": [], "calories": 45, "proteinG": 2, "carbsG": 8, "fatsG": 0.5, "fiberG": 3, "quickAdd": false, "sort": 11},
  {"_id": "fl-almonds", "name": "Almonds", "portion": "10 pieces (12 g)", "emoji": "🌰", "dietTypes": [], "calories": 70, "proteinG": 3, "carbsG": 2.5, "fatsG": 6, "fiberG": 1.5, "quickAdd": false, "sort": 12},
  {"_id": "fl-apple", "name": "Apple", "portion": "1 Medium (180 g)", "emoji": "🍎", "dietTypes": [], "calories": 95, "proteinG": 0.5, "carbsG": 25, "fatsG": 0.3, "fiberG": 4.4, "quickAdd": false, "sort": 13},
  {"_id": "fl-coffee", "name": "Black Coffee", "portion": "1 Cup", "emoji": "☕", "dietTypes": [], "calories": 5, "proteinG": 0.3, "carbsG": 0, "fatsG": 0, "fiberG": 0, "quickAdd": false, "sort": 14},
  {"_id": "fl-protein-shake", "name": "Protein Shake", "portion": "1 Scoop (30 g)", "emoji": "🥤", "dietTypes": ["vegetarian", "eggetarian", "non_vegetarian"], "calories": 120, "proteinG": 24, "carbsG": 3, "fatsG": 1.5, "fiberG": 0, "quickAdd": false, "sort": 15},
] as const;

/**
 * The diet plan's curated days (RULES N7): the app's three-day rotation and
 * variants of it for each diet type. A member's plan cycles through the
 * days that suit their preferences — the placeholder for plan generation.
 */
/**
 * The diet plan library (RULES N7, N10): named programmes of several days,
 * each tagged with the diet types and meal plans it is written for. A member
 * either picks one by name or lets the server pick from the ones that suit
 * their preferences; either way the days run in rotation.
 *
 * An operator adds, edits and retires these through `/v1/admin/diet-plans`;
 * a re-seed only puts these three back as they shipped.
 */
export const DIET_PLANS = [
  {"_id": "plan-everyday-veg", "name": "Everyday Veg", "description": "A three-day vegetarian rotation built around dal, paneer and whole grains.", "emoji": "🥗", "dietTypes": ["vegetarian", "eggetarian"], "mealPlans": ["balanced", "high_protein"], "sort": 1, "days": [{"label": "", "meals": [{"slot": "breakfast", "time": "08:00", "calories": 330, "proteinG": 22, "carbsG": 38, "fatsG": 10, "items": [{"name": "Besan chilla", "quantity": "2"}, {"name": "Mint chutney", "quantity": "2 tbsp"}, {"name": "Buttermilk", "quantity": "1 glass"}]}, {"slot": "lunch", "time": "13:00", "calories": 440, "proteinG": 25, "carbsG": 56, "fatsG": 12, "items": [{"name": "Vegetable pulao", "quantity": "1 bowl (180g)"}, {"name": "Soya chunk curry", "quantity": "100g"}, {"name": "Raita", "quantity": "1 bowl"}]}, {"slot": "snack", "time": "17:00", "calories": 170, "proteinG": 8, "carbsG": 20, "fatsG": 7, "items": [{"name": "Roasted chana", "quantity": "40g"}, {"name": "Orange", "quantity": "1 medium"}]}, {"slot": "dinner", "time": "20:00", "calories": 310, "proteinG": 28, "carbsG": 34, "fatsG": 10, "items": [{"name": "Paneer tikka", "quantity": "120g"}, {"name": "Stir-fried veggies", "quantity": "1 bowl"}, {"name": "Jowar roti", "quantity": "2"}]}]}, {"label": "", "meals": [{"slot": "breakfast", "time": "08:00", "calories": 320, "proteinG": 18, "carbsG": 42, "fatsG": 9, "items": [{"name": "Oats with banana", "quantity": "1 bowl (200g)"}, {"name": "Sprouts salad", "quantity": "1 bowl"}, {"name": "Green tea", "quantity": "1 cup"}]}, {"slot": "lunch", "time": "13:00", "calories": 450, "proteinG": 26, "carbsG": 58, "fatsG": 14, "items": [{"name": "Brown rice", "quantity": "1 cup (150g)"}, {"name": "Dal", "quantity": "1 bowl (150g)"}, {"name": "Mixed salad", "quantity": "1 bowl"}, {"name": "Paneer curry", "quantity": "100g"}]}, {"slot": "snack", "time": "17:00", "calories": 180, "proteinG": 6, "carbsG": 18, "fatsG": 11, "items": [{"name": "Mixed nuts", "quantity": "30g"}, {"name": "Apple", "quantity": "1 medium"}, {"name": "Black coffee", "quantity": "1 cup"}]}, {"slot": "dinner", "time": "20:00", "calories": 300, "proteinG": 32, "carbsG": 32, "fatsG": 11, "items": [{"name": "Grilled paneer", "quantity": "100g"}, {"name": "Steamed veggies", "quantity": "1 bowl"}, {"name": "Quinoa", "quantity": "1 cup (100g)"}]}]}, {"label": "", "meals": [{"slot": "breakfast", "time": "08:00", "calories": 350, "proteinG": 20, "carbsG": 44, "fatsG": 10, "items": [{"name": "Poha with peanuts", "quantity": "1 plate (200g)"}, {"name": "Curd", "quantity": "1 bowl"}, {"name": "Black coffee", "quantity": "1 cup"}]}, {"slot": "lunch", "time": "13:00", "calories": 470, "proteinG": 28, "carbsG": 60, "fatsG": 13, "items": [{"name": "Roti", "quantity": "3"}, {"name": "Rajma", "quantity": "1 bowl (150g)"}, {"name": "Cucumber salad", "quantity": "1 bowl"}]}, {"slot": "snack", "time": "17:00", "calories": 160, "proteinG": 12, "carbsG": 14, "fatsG": 5, "items": [{"name": "Sprouts chaat", "quantity": "1 bowl"}, {"name": "Green tea", "quantity": "1 cup"}]}, {"slot": "dinner", "time": "20:00", "calories": 320, "proteinG": 30, "carbsG": 30, "fatsG": 12, "items": [{"name": "Tofu stir-fry", "quantity": "120g"}, {"name": "Sautéed spinach", "quantity": "1 bowl"}, {"name": "Millet khichdi", "quantity": "1 cup"}]}]}]},
  {"_id": "plan-high-protein-nonveg", "name": "High-Protein Non-Veg", "description": "Two days with eggs, chicken or fish at the main meals, and protein in every slot.", "emoji": "🍗", "dietTypes": ["non_vegetarian"], "mealPlans": ["balanced", "high_protein", "low_carb"], "sort": 2, "days": [{"label": "", "meals": [{"slot": "breakfast", "time": "08:00", "calories": 320, "proteinG": 18, "carbsG": 42, "fatsG": 9, "items": [{"name": "Oats with banana", "quantity": "1 bowl (200g)"}, {"name": "Boiled eggs", "quantity": "2 eggs"}, {"name": "Green tea", "quantity": "1 cup"}]}, {"slot": "lunch", "time": "13:00", "calories": 450, "proteinG": 26, "carbsG": 58, "fatsG": 14, "items": [{"name": "Brown rice", "quantity": "1 cup (150g)"}, {"name": "Dal", "quantity": "1 bowl (150g)"}, {"name": "Mixed salad", "quantity": "1 bowl"}, {"name": "Paneer curry", "quantity": "100g"}]}, {"slot": "snack", "time": "17:00", "calories": 180, "proteinG": 6, "carbsG": 18, "fatsG": 11, "items": [{"name": "Mixed nuts", "quantity": "30g"}, {"name": "Apple", "quantity": "1 medium"}, {"name": "Black coffee", "quantity": "1 cup"}]}, {"slot": "dinner", "time": "20:00", "calories": 300, "proteinG": 32, "carbsG": 32, "fatsG": 11, "items": [{"name": "Grilled chicken", "quantity": "100g"}, {"name": "Steamed veggies", "quantity": "1 bowl"}, {"name": "Quinoa", "quantity": "1 cup (100g)"}]}]}, {"label": "", "meals": [{"slot": "breakfast", "time": "08:00", "calories": 350, "proteinG": 20, "carbsG": 44, "fatsG": 10, "items": [{"name": "Poha with peanuts", "quantity": "1 plate (200g)"}, {"name": "Curd", "quantity": "1 bowl"}, {"name": "Black coffee", "quantity": "1 cup"}]}, {"slot": "lunch", "time": "13:00", "calories": 470, "proteinG": 28, "carbsG": 60, "fatsG": 13, "items": [{"name": "Roti", "quantity": "3"}, {"name": "Rajma", "quantity": "1 bowl (150g)"}, {"name": "Cucumber salad", "quantity": "1 bowl"}]}, {"slot": "snack", "time": "17:00", "calories": 160, "proteinG": 12, "carbsG": 14, "fatsG": 5, "items": [{"name": "Sprouts chaat", "quantity": "1 bowl"}, {"name": "Green tea", "quantity": "1 cup"}]}, {"slot": "dinner", "time": "20:00", "calories": 320, "proteinG": 30, "carbsG": 30, "fatsG": 12, "items": [{"name": "Grilled fish", "quantity": "120g"}, {"name": "Sautéed spinach", "quantity": "1 bowl"}, {"name": "Millet khichdi", "quantity": "1 cup"}]}]}]},
  {"_id": "plan-plant-based", "name": "Plant-Based", "description": "Two fully plant-based days — tofu, soya and millets, with no dairy.", "emoji": "🌱", "dietTypes": ["vegan"], "mealPlans": ["balanced", "low_carb"], "sort": 3, "days": [{"label": "", "meals": [{"slot": "breakfast", "time": "08:00", "calories": 330, "proteinG": 22, "carbsG": 38, "fatsG": 10, "items": [{"name": "Besan chilla", "quantity": "2"}, {"name": "Mint chutney", "quantity": "2 tbsp"}, {"name": "Lemon water", "quantity": "1 glass"}]}, {"slot": "lunch", "time": "13:00", "calories": 440, "proteinG": 25, "carbsG": 56, "fatsG": 12, "items": [{"name": "Vegetable pulao", "quantity": "1 bowl (180g)"}, {"name": "Soya chunk curry", "quantity": "100g"}, {"name": "Cucumber salad", "quantity": "1 bowl"}]}, {"slot": "snack", "time": "17:00", "calories": 170, "proteinG": 8, "carbsG": 20, "fatsG": 7, "items": [{"name": "Roasted chana", "quantity": "40g"}, {"name": "Orange", "quantity": "1 medium"}]}, {"slot": "dinner", "time": "20:00", "calories": 310, "proteinG": 28, "carbsG": 34, "fatsG": 10, "items": [{"name": "Tofu tikka", "quantity": "120g"}, {"name": "Stir-fried veggies", "quantity": "1 bowl"}, {"name": "Jowar roti", "quantity": "2"}]}]}, {"label": "", "meals": [{"slot": "breakfast", "time": "08:00", "calories": 350, "proteinG": 20, "carbsG": 44, "fatsG": 10, "items": [{"name": "Poha with peanuts", "quantity": "1 plate (200g)"}, {"name": "Soy yogurt", "quantity": "1 bowl"}, {"name": "Black coffee", "quantity": "1 cup"}]}, {"slot": "lunch", "time": "13:00", "calories": 470, "proteinG": 28, "carbsG": 60, "fatsG": 13, "items": [{"name": "Roti", "quantity": "3"}, {"name": "Rajma", "quantity": "1 bowl (150g)"}, {"name": "Cucumber salad", "quantity": "1 bowl"}]}, {"slot": "snack", "time": "17:00", "calories": 160, "proteinG": 12, "carbsG": 14, "fatsG": 5, "items": [{"name": "Sprouts chaat", "quantity": "1 bowl"}, {"name": "Green tea", "quantity": "1 cup"}]}, {"slot": "dinner", "time": "20:00", "calories": 320, "proteinG": 30, "carbsG": 30, "fatsG": 12, "items": [{"name": "Tofu stir-fry", "quantity": "120g"}, {"name": "Sautéed spinach", "quantity": "1 bowl"}, {"name": "Millet khichdi", "quantity": "1 cup"}]}]}]},
];

/**
 * The invite card each screen opens with.
 *
 * One per screen so every place that earns coins carries the invite from day
 * one; the wording, the colour and the glyph are the seed's to start and the
 * operator's to own from there (`/v1/admin/referral-cards`). `{coins}` and
 * `{friendCoins}` are filled by the server from `coins.referral` as it is
 * paying, which is why no number is written out here.
 *
 * The positions vary on purpose. A banner always at the foot of the scroll is
 * a banner nobody reaches, and one always under the headline is in the way of
 * the figures somebody opened the screen for — so each of these starts where
 * it reads best on that screen, and the operator moves it from there.
 */
export const REFERRAL_PROMOS = [
  {
    _id: 'home-invite-1',
    screen: 'home',
    title: 'Walk together, earn together',
    message: 'Invite a friend and you each get {coins} coins once they log their first workout.',
    ctaLabel: 'Invite friends',
    accent: 'brand',
    position: 'middle',
    emoji: '\u{1F91D}',
    sort: 1,
  },
  {
    _id: 'wallet-invite-1',
    screen: 'wallet',
    title: 'The quickest {coins} coins here',
    message: 'No walking needed. Share your code and collect {coins} coins for every friend who joins.',
    ctaLabel: 'Share your code',
    accent: 'gold',
    position: 'middle',
    emoji: '\u{1FA99}',
    sort: 1,
  },
  {
    _id: 'shop-invite-1',
    screen: 'shop',
    title: 'Short of coins?',
    message: 'Every friend who joins is {coins} coins towards whatever is in your basket.',
    ctaLabel: 'Invite friends',
    accent: 'primary',
    position: 'middle',
    emoji: '\u{1F6CD}',
    sort: 1,
  },
  {
    _id: 'challenges-invite-1',
    screen: 'challenges',
    title: 'Challenges are better with company',
    message: 'Bring a friend in and you both pick up {coins} coins before the week even starts.',
    ctaLabel: 'Invite friends',
    accent: 'brand',
    position: 'bottom',
    emoji: '\u{1F3C6}',
    sort: 1,
  },
  {
    _id: 'nutrition-invite-1',
    screen: 'nutrition',
    title: 'Eating well is easier shared',
    message: 'Invite a friend to track theirs too and you each earn {coins} coins.',
    ctaLabel: 'Invite friends',
    accent: 'success',
    position: 'bottom',
    emoji: '\u{1F96C}',
    sort: 1,
  },
  {
    _id: 'health-invite-1',
    screen: 'health',
    title: 'Keep each other honest',
    message: 'A friend logging their own numbers earns you both {coins} coins.',
    ctaLabel: 'Invite friends',
    accent: 'primary',
    position: 'middle',
    emoji: '\u{1FAC2}',
    sort: 1,
  },
  {
    _id: 'hydration-invite-1',
    screen: 'hydration',
    title: 'Drink up, and bring a friend',
    message: 'Invite someone to Vokve and {coins} coins land in both wallets.',
    ctaLabel: 'Invite friends',
    accent: 'primary',
    position: 'bottom',
    emoji: '\u{1F4A7}',
    sort: 1,
  },
  {
    _id: 'streak-invite-1',
    screen: 'streak',
    title: 'Streaks love a rival',
    message: 'Invite a friend, earn {coins} coins each, then see who breaks first.',
    ctaLabel: 'Invite friends',
    accent: 'brand',
    position: 'bottom',
    emoji: '\u{1F525}',
    sort: 1,
  },
  {
    _id: 'analytics-invite-1',
    screen: 'analytics',
    title: 'Numbers worth comparing',
    message: 'Get a friend on board and you each collect {coins} coins to start with.',
    ctaLabel: 'Invite friends',
    accent: 'brand',
    position: 'bottom',
    emoji: '\u{1F4C8}',
    sort: 1,
  },
  {
    _id: 'account-invite-1',
    screen: 'account',
    title: 'Invite friends, earn {coins} coins',
    message: 'They get {friendCoins} coins to start and you get {coins} once they log a workout.',
    ctaLabel: 'Share your code',
    accent: 'gold',
    position: 'top',
    emoji: '\u{1F381}',
    sort: 1,
  },
] as const;
