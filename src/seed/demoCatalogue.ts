import type { ShopBadge } from '../contracts/index.js';
import { ShopCategoryModel, ShopItemModel } from '../modules/commerce/models.js';
import { STARTER_TREE } from '../modules/commerce/starterTree.js';
import { applyStarterTree } from '../modules/admin/categories.service.js';
import { deleteItem, importItems, itemImportRow, retireItem, type ItemImportRow } from '../modules/admin/catalogue.service.js';
import { mediaByName } from '../modules/admin/media.service.js';

/**
 * A hundred made-up products for testing the shop (D-129): every
 * department, most shelves, a few subcategories with several products in
 * them so "Similar products" has something to compare, discounts, sizes,
 * colours, low stock and two sold out.
 *
 * **Not part of the seed.** The seed runs on every deploy, production
 * included, and nobody should find a demo cycle in the live shop. This is
 * written only by `npm run shop:demo -- --apply`, against whichever
 * database the environment names, and `--remove` takes exactly these ids
 * back out.
 *
 * Prices are rupees here and paise in the database. The photos are not in
 * the repo: they are uploaded on the panel's Images page as
 * `<id>-1.jpg`, `<id>-2.jpg` … and found by name when the products are
 * written (RULES R18) — so upload them first, or run `--apply` again after.
 */

type Colour = { name: string; hex: string };
type Facet = { icon: string; label: string; value: string };
type Feature = { icon: string; title: string; caption: string };

export type DemoProduct = {
  id: string;
  title: string;
  /**
   * The shelf's slug in the standard tree and the subcategory. `a|b` reads
   * "a where the shelf lists it, else b": the shop's first Gym & Fitness
   * shelf says Weights where the standard one says Dumbbells & Weights.
   */
  at: [shelf: string, subcategory: string];
  also?: [shelf: string, subcategory: string][];
  price: number;
  mrp?: number;
  emoji: string;
  description: string;
  sizes?: string[];
  colors?: Colour[];
  badge?: ShopBadge;
  ribbon?: string;
  deal?: boolean;
  featured?: boolean;
  tags: string[];
  highlights?: Facet[];
  features?: Feature[];
  specs?: Facet[];
  /** Units on hand when the product is first written; a re-run leaves stock alone. */
  stock: number;
  popularity: number;
  /** How long ago it went on sale, for the "newest" sort. */
  daysAgo: number;
};

// ─── Shared values ─────────────────────────────────────────────────────────

const C = {
  black: { name: 'Black', hex: '#111111' },
  white: { name: 'White', hex: '#F4F4F4' },
  navy: { name: 'Navy', hex: '#1E2B5C' },
  grey: { name: 'Grey', hex: '#8C8C8C' },
  charcoal: { name: 'Charcoal', hex: '#2B2F38' },
  red: { name: 'Red', hex: '#D7263D' },
  blue: { name: 'Blue', hex: '#1F6FEB' },
  teal: { name: 'Teal', hex: '#0F9D8F' },
  green: { name: 'Neon Green', hex: '#7ED321' },
  olive: { name: 'Olive', hex: '#556B2F' },
  pink: { name: 'Pink', hex: '#E85D9A' },
  lilac: { name: 'Lilac', hex: '#B39DDB' },
  coral: { name: 'Coral', hex: '#FF6F61' },
  yellow: { name: 'Yellow', hex: '#F5C518' },
  orange: { name: 'Orange', hex: '#F57C00' },
  beige: { name: 'Beige', hex: '#D8C3A5' },
  maroon: { name: 'Maroon', hex: '#7B1E3A' },
  sky: { name: 'Sky Blue', hex: '#5DADE2' },
} satisfies Record<string, Colour>;

const MEN = ['S', 'M', 'L', 'XL', 'XXL'];
const WOMEN = ['XS', 'S', 'M', 'L', 'XL'];
const KIDS = ['4-5Y', '6-7Y', '8-9Y', '10-11Y', '12-13Y'];
const MEN_SHOES = ['UK 6', 'UK 7', 'UK 8', 'UK 9', 'UK 10', 'UK 11'];
const WOMEN_SHOES = ['UK 3', 'UK 4', 'UK 5', 'UK 6', 'UK 7', 'UK 8'];
const KIDS_SHOES = ['UK 10K', 'UK 11K', 'UK 12K', 'UK 13K', 'UK 1', 'UK 2'];

const spec = {
  category: (value: string): Facet => ({ icon: 'category', label: 'Category', value }),
  fabric: (value: string): Facet => ({ icon: 'fabric', label: 'Fabric', value }),
  material: (value: string): Facet => ({ icon: 'material', label: 'Material', value }),
  care: (value = 'Machine wash cold, do not bleach'): Facet => ({ icon: 'care', label: 'Care Instructions', value }),
  fit: (value: string): Facet => ({ icon: 'fit', label: 'Fit', value }),
  weight: (value: string): Facet => ({ icon: 'weight', label: 'Weight', value }),
  size: (value: string): Facet => ({ icon: 'dimensions', label: 'Dimensions', value }),
  capacity: (value: string): Facet => ({ icon: 'capacity', label: 'Capacity', value }),
  warranty: (value: string): Facet => ({ icon: 'warranty', label: 'Warranty', value }),
  info: (label: string, value: string): Facet => ({ icon: 'info', label, value }),
};

const f = (icon: string, title: string, caption: string): Feature => ({ icon, title, caption });

// ─── The products ──────────────────────────────────────────────────────────

export const DEMO_PRODUCTS: readonly DemoProduct[] = [
  // ── Men › Clothing ───────────────────────────────────────────────────────
  {
    id: 'men-dryfit-running-tee', title: "Men's DryFit Running Tee", at: ['men-clothing', 'T-shirts'], also: [['running', 'Clothing']],
    price: 599, mrp: 999, emoji: '👕', badge: 'bestseller', featured: true, ribbon: 'Premium Quality',
    description: 'A light, fast-drying tee for runs and gym days. The mesh panel across the back lets heat out, and flat seams stop it rubbing on long runs.',
    sizes: MEN, colors: [C.black, C.navy, C.green], tags: ['tshirt', 't-shirt', 'running tee', 'dry fit', 'gym wear'],
    highlights: [spec.fabric('Dry-fit Polyester')],
    features: [f('breathable', 'Breathable', 'Mesh back panel'), f('quick_dry', 'Quick Dry', 'Sweat dries off fast'), f('lightweight', 'Lightweight', 'Only 120 g'), f('stretch', 'Stretchable', 'Moves with you')],
    specs: [spec.category("Men's Activewear"), spec.material('100% Polyester'), spec.fit('Regular'), spec.care()],
    stock: 140, popularity: 380, daysAgo: 120,
  },
  {
    id: 'men-graphic-training-tee', title: "Men's Graphic Training Tee", at: ['men-clothing', 'T-shirts'],
    price: 449, mrp: 699, emoji: '👕', deal: true,
    description: 'Soft cotton-rich training tee with a bold chest print. Easy to wear to the gym and after it.',
    sizes: MEN, colors: [C.white, C.charcoal, C.maroon], tags: ['tshirt', 't-shirt', 'printed', 'cotton'],
    highlights: [spec.fabric('Cotton Blend')],
    features: [f('breathable', 'Breathable', 'Cotton-rich knit'), f('durable', 'Durable', 'Print lasts wash after wash')],
    specs: [spec.category("Men's Activewear"), spec.material('60% Cotton, 40% Polyester'), spec.fit('Regular'), spec.care()],
    stock: 90, popularity: 210, daysAgo: 75,
  },
  {
    id: 'men-compression-tee', title: "Men's Compression Full-Sleeve Tee", at: ['men-clothing', 'Tights & Innerwear'], also: [['men-clothing', 'T-shirts']],
    price: 799, mrp: 1299, emoji: '👕',
    description: 'A close-fitting full-sleeve base layer that supports the muscles and keeps you warm on early runs.',
    sizes: MEN, colors: [C.black, C.blue], tags: ['compression', 'base layer', 'full sleeve', 'skins'],
    highlights: [spec.fabric('Compression Knit')],
    features: [f('stretch', 'Four-way Stretch', 'Fits like a second skin'), f('quick_dry', 'Quick Dry', 'Wicks sweat away'), f('insulated', 'Warm', 'For cold mornings')],
    specs: [spec.category("Men's Base Layer"), spec.material('82% Polyester, 18% Elastane'), spec.fit('Compression'), spec.care()],
    stock: 60, popularity: 150, daysAgo: 60,
  },
  {
    id: 'men-sports-polo', title: "Men's Quick-Dry Sports Polo", at: ['men-clothing', 'Polos'],
    price: 699, mrp: 1099, emoji: '👕',
    description: 'A smart polo in quick-dry piqué — for golf, tennis or the office walk.',
    sizes: MEN, colors: [C.navy, C.white, C.olive], tags: ['polo', 'collar tshirt', 'golf', 'tennis'],
    highlights: [spec.fabric('Quick-dry Piqué')],
    features: [f('quick_dry', 'Quick Dry', 'Stays fresh all day'), f('breathable', 'Breathable', 'Open piqué weave')],
    specs: [spec.category("Men's Activewear"), spec.material('100% Polyester Piqué'), spec.fit('Regular'), spec.care()],
    stock: 70, popularity: 120, daysAgo: 90,
  },
  {
    id: 'men-stringer-tank', title: "Men's Gym Stringer Tank", at: ['men-clothing', 'Tank Tops'],
    price: 399, mrp: 599, emoji: '🎽', badge: 'new_arrival',
    description: 'Deep-cut stringer for lifting days. Lets the shoulders move and the air in.',
    sizes: MEN, colors: [C.black, C.grey, C.red], tags: ['vest', 'stringer', 'sleeveless', 'tank'],
    features: [f('breathable', 'Breathable', 'Open sides'), f('lightweight', 'Lightweight', 'Barely there')],
    specs: [spec.category("Men's Activewear"), spec.material('95% Cotton, 5% Elastane'), spec.fit('Slim'), spec.care()],
    stock: 80, popularity: 95, daysAgo: 6,
  },
  {
    id: 'men-running-shorts', title: 'Men\'s 7" Running Shorts with Liner', at: ['men-clothing', 'Shorts & Joggers'], also: [['running', 'Clothing']],
    price: 549, mrp: 899, emoji: '🩳', badge: 'popular',
    description: 'Light running shorts with a built-in brief liner, a zipped back pocket and reflective details.',
    sizes: MEN, colors: [C.black, C.navy, C.teal], tags: ['running shorts', 'gym shorts', 'liner'],
    highlights: [spec.fabric('Woven Polyester')],
    features: [f('quick_dry', 'Quick Dry', 'Dries in minutes'), f('check', 'Zip Pocket', 'Keys and cards stay put'), f('lightweight', 'Lightweight', 'You forget you wear them')],
    specs: [spec.category("Men's Running"), spec.material('100% Polyester'), spec.info('Inseam', '7 inch'), spec.care()],
    stock: 110, popularity: 260, daysAgo: 85,
  },
  {
    id: 'men-slim-joggers', title: "Men's Slim-Fit Joggers", at: ['men-clothing', 'Shorts & Joggers'], also: [['men-clothing', 'Track Pants']],
    price: 999, mrp: 1599, emoji: '👖', featured: true,
    description: 'Tapered joggers with a cuffed ankle, zip pockets and a soft brushed inside.',
    sizes: MEN, colors: [C.black, C.charcoal, C.olive], tags: ['joggers', 'track pants', 'sweatpants', 'trousers'],
    highlights: [spec.fabric('Brushed Cotton Blend')],
    features: [f('stretch', 'Stretchable', 'Room to squat'), f('check', 'Zip Pockets', 'Two side, one back')],
    specs: [spec.category("Men's Activewear"), spec.material('65% Cotton, 35% Polyester'), spec.fit('Slim tapered'), spec.care()],
    stock: 75, popularity: 240, daysAgo: 70,
  },
  {
    id: 'men-track-pants', title: "Men's Training Track Pants", at: ['men-clothing', 'Track Pants'],
    price: 849, mrp: 1299, emoji: '👖', deal: true,
    description: 'Classic straight-leg track pants with side stripes and an elastic drawcord waist.',
    sizes: MEN, colors: [C.navy, C.black], tags: ['track pants', 'lowers', 'trackpants'],
    features: [f('lightweight', 'Lightweight', 'Easy over shorts'), f('durable', 'Durable', 'Reinforced knees')],
    specs: [spec.category("Men's Activewear"), spec.material('100% Polyester'), spec.fit('Regular'), spec.care()],
    stock: 85, popularity: 180, daysAgo: 100,
  },
  {
    id: 'men-windcheater', title: "Men's Packable Windcheater", at: ['men-clothing', 'Hoodies & Jackets'], also: [['hiking', 'Jackets'], ['running', 'Clothing']],
    price: 1499, mrp: 2499, emoji: '🧥',
    description: 'A wind- and shower-proof shell that packs into its own pocket. For early runs and hill walks.',
    sizes: MEN, colors: [C.blue, C.black, C.orange], tags: ['jacket', 'windcheater', 'rain jacket', 'shell'],
    highlights: [spec.info('Weather', 'Wind & light rain')],
    features: [f('waterproof', 'Shower Proof', 'Light rain runs off'), f('lightweight', 'Packable', 'Folds into its pocket'), f('breathable', 'Vented', 'Mesh-lined back')],
    specs: [spec.category("Men's Outerwear"), spec.material('100% Nylon Ripstop'), spec.weight('190 g'), spec.care('Hand wash cold')],
    stock: 45, popularity: 130, daysAgo: 40,
  },
  {
    id: 'men-zip-hoodie', title: "Men's Fleece Zip Hoodie", at: ['men-clothing', 'Hoodies & Jackets'],
    price: 1299, mrp: 1999, emoji: '🧥', badge: 'popular',
    description: 'Warm brushed-fleece hoodie with a full zip, a lined hood and a phone-size pouch pocket.',
    sizes: MEN, colors: [C.grey, C.black, C.navy], tags: ['hoodie', 'sweatshirt', 'zipper', 'winter'],
    highlights: [spec.fabric('320 GSM Fleece')],
    features: [f('insulated', 'Warm', 'Brushed fleece inside'), f('durable', 'Durable', 'Metal zip, double seams')],
    specs: [spec.category("Men's Outerwear"), spec.material('70% Cotton, 30% Polyester'), spec.fit('Regular'), spec.care('Wash inside out, tumble dry low')],
    stock: 65, popularity: 220, daysAgo: 95,
  },
  {
    id: 'performance-socks-5', title: 'Performance No-Show Socks · 5 pack', at: ['men-clothing', 'Socks'], also: [['women-clothing', 'Socks']],
    price: 399, mrp: 599, emoji: '🧦', deal: true,
    description: 'Low-cut socks with a cushioned sole, a heel tab that stops them slipping and a mesh top.',
    sizes: ['UK 3-6', 'UK 7-10', 'UK 11-13'], colors: [C.white, C.black], tags: ['socks', 'ankle socks', 'pack'],
    features: [f('cushioned', 'Cushioned', 'Padded sole'), f('breathable', 'Breathable', 'Mesh on top'), f('grip', 'No Slip', 'Heel tab')],
    specs: [spec.category('Unisex Socks'), spec.material('75% Cotton, 22% Nylon, 3% Elastane'), spec.info('In the pack', '5 pairs'), spec.care()],
    stock: 200, popularity: 330, daysAgo: 110,
  },

  // ── Men › Footwear ───────────────────────────────────────────────────────
  {
    id: 'men-cloudrun-running-shoes', title: "Men's CloudRun Running Shoes", at: ['men-footwear', 'Running Shoes'], also: [['running', 'Shoes']],
    price: 2999, mrp: 4999, emoji: '👟', badge: 'bestseller', featured: true, ribbon: 'Runner’s Choice',
    description: 'Soft, springy running shoes for everyday miles. A thick foam midsole, a breathable knit upper and a grippy rubber outsole.',
    sizes: MEN_SHOES, colors: [C.black, C.blue, C.white], tags: ['running shoes', 'sports shoes', 'sneakers', 'jogging'],
    highlights: [spec.weight('280 g (UK 8)')],
    features: [f('cushioned', 'Cushioned', 'Thick foam midsole'), f('breathable', 'Breathable', 'Knit upper'), f('grip', 'Grip', 'Rubber outsole'), f('lightweight', 'Lightweight', '280 g a shoe')],
    specs: [spec.category("Men's Running Shoes"), spec.material('Knit upper, EVA midsole, rubber outsole'), spec.info('Drop', '8 mm'), spec.warranty('3 months')],
    stock: 90, popularity: 410, daysAgo: 130,
  },
  {
    id: 'men-walking-shoes', title: "Men's Everyday Walking Shoes", at: ['men-footwear', 'Walking Shoes'],
    price: 1799, mrp: 2499, emoji: '👟', badge: 'popular', featured: true,
    description: 'Made for 10,000 steps a day: a cushioned heel, a flexible forefoot and a slip-resistant sole.',
    sizes: MEN_SHOES, colors: [C.grey, C.navy, C.black], tags: ['walking shoes', 'casual shoes', 'daily wear', 'steps'],
    highlights: [spec.info('Best for', 'Daily walking')],
    features: [f('cushioned', 'Cushioned Heel', 'Soft on every step'), f('grip', 'Slip Resistant', 'Holds on wet floors'), f('lightweight', 'Lightweight', 'All-day comfort')],
    specs: [spec.category("Men's Walking Shoes"), spec.material('Mesh upper, EVA sole'), spec.weight('260 g (UK 8)'), spec.warranty('3 months')],
    stock: 120, popularity: 350, daysAgo: 115,
  },
  {
    id: 'men-crosstrain-shoes', title: "Men's CrossTrain Gym Shoes", at: ['men-footwear', 'Training Shoes'],
    price: 2499, mrp: 3499, emoji: '👟',
    description: 'A flat, stable shoe for lifting and HIIT, with a wide toe box and a wrap-up sole for rope climbs.',
    sizes: MEN_SHOES, colors: [C.black, C.red], tags: ['training shoes', 'gym shoes', 'crossfit', 'hiit'],
    features: [f('grip', 'Stable', 'Flat, firm heel'), f('durable', 'Durable', 'Wrap-up rubber'), f('breathable', 'Breathable', 'Mesh upper')],
    specs: [spec.category("Men's Training Shoes"), spec.material('Mesh and TPU upper, rubber sole'), spec.info('Drop', '4 mm'), spec.warranty('3 months')],
    stock: 50, popularity: 140, daysAgo: 55,
  },
  {
    id: 'men-court-shoes', title: "Men's Court Pro Badminton Shoes", at: ['men-footwear', 'Sports Shoes'], also: [['badminton', 'Shoes']],
    price: 2199, mrp: 3199, emoji: '👟',
    description: 'Non-marking gum soles and a padded collar for quick footwork on indoor courts.',
    sizes: MEN_SHOES, colors: [C.white, C.blue], tags: ['badminton shoes', 'court shoes', 'indoor', 'non marking'],
    features: [f('grip', 'Court Grip', 'Gum rubber sole'), f('cushioned', 'Cushioned', 'Absorbs landings')],
    specs: [spec.category('Indoor Court Shoes'), spec.material('PU and mesh upper, gum rubber sole'), spec.warranty('3 months')],
    stock: 40, popularity: 110, daysAgo: 65,
  },
  {
    id: 'men-recovery-slides', title: "Men's Recovery Slides", at: ['men-footwear', 'Slides & Sandals'],
    price: 599, mrp: 899, emoji: '🩴', deal: true,
    description: 'Soft, contoured slides for after the gym and around the house.',
    sizes: MEN_SHOES, colors: [C.black, C.navy], tags: ['slides', 'flip flops', 'chappal', 'sliders'],
    features: [f('cushioned', 'Soft Foam', 'Rests tired feet'), f('waterproof', 'Waterproof', 'Shower-safe')],
    specs: [spec.category("Men's Slides"), spec.material('EVA foam'), spec.care('Rinse with water')],
    stock: 150, popularity: 200, daysAgo: 45,
  },

  // ── Men › Accessories ────────────────────────────────────────────────────
  {
    id: 'gym-backpack-25l', title: '25 L Gym Backpack with Shoe Pocket', at: ['men-accessories', 'Bags'], also: [['women-accessories', 'Bags']],
    price: 1299, mrp: 1999, emoji: '🎒', badge: 'popular',
    description: 'A 25-litre backpack with a ventilated shoe pocket, a padded laptop sleeve and a wet-kit pouch.',
    colors: [C.black, C.navy, C.grey], tags: ['backpack', 'bag', 'gym bag', 'laptop bag'],
    highlights: [spec.capacity('25 L')],
    features: [f('check', 'Shoe Pocket', 'Vented, separate'), f('waterproof', 'Water Resistant', 'Coated base'), f('durable', 'Durable', '600D polyester')],
    specs: [spec.category('Bags'), spec.capacity('25 L'), spec.size('48 × 30 × 17 cm'), spec.warranty('6 months')],
    stock: 60, popularity: 230, daysAgo: 80,
  },
  {
    id: 'sports-sunglasses', title: 'Polarised Sports Sunglasses', at: ['men-accessories', 'Sunglasses'], also: [['women-accessories', 'Sunglasses'], ['cycling', 'Accessories']],
    price: 899, mrp: 1499, emoji: '🕶️',
    description: 'Wraparound polarised lenses with UV400 protection and rubber nose pads that stay put on a run.',
    colors: [C.black, C.blue], tags: ['sunglasses', 'shades', 'goggles', 'uv'],
    features: [f('check', 'UV400', 'Blocks UVA and UVB'), f('grip', 'No Slip', 'Rubber nose pads'), f('lightweight', 'Lightweight', '26 g')],
    specs: [spec.category('Eyewear'), spec.material('TR90 frame, polycarbonate lens'), spec.weight('26 g'), spec.warranty('6 months')],
    stock: 70, popularity: 120, daysAgo: 35,
  },
  {
    id: 'cooling-towel', title: 'Instant Cooling Towel', at: ['men-accessories', 'Towels'], also: [['women-accessories', 'Towels']],
    price: 299, mrp: 449, emoji: '🧣', deal: true,
    description: 'Wet it, wring it, snap it: it stays cool for up to two hours on a hot day.',
    colors: [C.sky, C.green, C.pink], tags: ['towel', 'cooling', 'summer', 'sweat'],
    features: [f('quick_dry', 'Cooling', 'Up to 2 hours'), f('lightweight', 'Pocket Size', 'Comes in a tube')],
    specs: [spec.category('Towels'), spec.material('Microfibre'), spec.size('100 × 30 cm'), spec.care()],
    stock: 180, popularity: 160, daysAgo: 20,
  },
  {
    id: 'men-training-gloves', title: "Men's Padded Training Gloves", at: ['men-accessories', 'Gloves'], also: [['gym-fitness', 'Support|Gloves & Support']],
    price: 549, mrp: 799, emoji: '🧤',
    description: 'Half-finger gloves with a padded palm and a wrist strap for pressing days.',
    sizes: ['S', 'M', 'L', 'XL'], colors: [C.black, C.red], tags: ['gym gloves', 'lifting gloves', 'grip'],
    features: [f('grip', 'Grip', 'Silicone palm'), f('cushioned', 'Padded', 'Saves the hands'), f('check', 'Wrist Strap', 'Velcro support')],
    specs: [spec.category('Gym Accessories'), spec.material('Neoprene, PU leather'), spec.care('Hand wash')],
    stock: 95, popularity: 140, daysAgo: 50,
  },

  // ── Women › Clothing ─────────────────────────────────────────────────────
  {
    id: 'women-seamless-sports-bra', title: "Women's Seamless High-Support Sports Bra", at: ['women-clothing', 'Sports Bras'],
    price: 899, mrp: 1399, emoji: '🩱', badge: 'bestseller', featured: true,
    description: 'High-support bra for running and HIIT, with a seamless knit, removable pads and a wide underband.',
    sizes: WOMEN, colors: [C.black, C.pink, C.lilac], tags: ['sports bra', 'bra', 'high support', 'running'],
    highlights: [spec.info('Support', 'High')],
    features: [f('stretch', 'Seamless', 'No seams to rub'), f('breathable', 'Breathable', 'Vented back'), f('check', 'Removable Pads', 'Wear it your way')],
    specs: [spec.category("Women's Activewear"), spec.material('88% Nylon, 12% Elastane'), spec.fit('Snug'), spec.care('Hand wash cold')],
    stock: 100, popularity: 360, daysAgo: 105,
  },
  {
    id: 'women-padded-sports-bra', title: "Women's Padded Medium-Support Bra", at: ['women-clothing', 'Sports Bras'],
    price: 699, mrp: 999, emoji: '🩱', deal: true,
    description: 'Medium support for yoga, gym and walks — soft straps and a racerback.',
    sizes: WOMEN, colors: [C.coral, C.navy, C.black], tags: ['sports bra', 'padded bra', 'yoga'],
    highlights: [spec.info('Support', 'Medium')],
    features: [f('stretch', 'Stretchable', 'Soft on the skin'), f('quick_dry', 'Quick Dry', 'Wicks sweat')],
    specs: [spec.category("Women's Activewear"), spec.material('80% Polyester, 20% Spandex'), spec.fit('Regular'), spec.care('Hand wash cold')],
    stock: 85, popularity: 190, daysAgo: 70,
  },
  {
    id: 'women-high-waist-leggings', title: "Women's High-Waist Squat-Proof Leggings", at: ['women-clothing', 'Leggings & Tights'], also: [['yoga', 'Clothing']],
    price: 1099, mrp: 1799, emoji: '👖', badge: 'popular', featured: true, ribbon: 'Squat-proof',
    description: 'Opaque, buttery-soft leggings with a high waistband that stays up and a hidden key pocket.',
    sizes: WOMEN, colors: [C.black, C.maroon, C.olive, C.navy], tags: ['leggings', 'tights', 'yoga pants', 'gym'],
    highlights: [spec.fabric('Brushed Nylon-Spandex')],
    features: [f('stretch', 'Four-way Stretch', 'Squat-proof'), f('check', 'High Waist', 'Stays in place'), f('quick_dry', 'Quick Dry', 'Wicks sweat')],
    specs: [spec.category("Women's Activewear"), spec.material('75% Nylon, 25% Spandex'), spec.fit('Second skin'), spec.care('Machine wash cold, no tumble dry')],
    stock: 130, popularity: 400, daysAgo: 125,
  },
  {
    id: 'women-crop-top', title: "Women's Breathable Crop Top", at: ['women-clothing', 'T-shirts & Tops'],
    price: 499, mrp: 799, emoji: '👚', badge: 'new_arrival',
    description: 'A light, boxy crop top for studio classes and summer runs.',
    sizes: WOMEN, colors: [C.white, C.lilac, C.black], tags: ['crop top', 'top', 'tshirt'],
    features: [f('breathable', 'Breathable', 'Open knit'), f('lightweight', 'Lightweight', 'Feels like nothing')],
    specs: [spec.category("Women's Activewear"), spec.material('100% Polyester'), spec.fit('Relaxed crop'), spec.care()],
    stock: 75, popularity: 90, daysAgo: 4,
  },
  {
    id: 'women-racerback-tank', title: "Women's Racerback Tank", at: ['women-clothing', 'Tank Tops'], also: [['women-clothing', 'T-shirts & Tops']],
    price: 399, mrp: 649, emoji: '👚',
    description: 'A racerback tank that keeps the arms free — for lifting, spin and hot days.',
    sizes: WOMEN, colors: [C.coral, C.white, C.teal], tags: ['tank top', 'vest', 'sleeveless'],
    features: [f('breathable', 'Breathable', 'Racerback cut'), f('quick_dry', 'Quick Dry', 'Wicks sweat')],
    specs: [spec.category("Women's Activewear"), spec.material('92% Polyester, 8% Elastane'), spec.fit('Regular'), spec.care()],
    stock: 90, popularity: 130, daysAgo: 60,
  },
  {
    id: 'women-running-shorts', title: "Women's 2-in-1 Running Shorts", at: ['women-clothing', 'Shorts & Joggers'], also: [['running', 'Clothing']],
    price: 649, mrp: 999, emoji: '🩳',
    description: 'Loose shorts over inner tights, so nothing rides up — with a phone pocket on the thigh.',
    sizes: WOMEN, colors: [C.black, C.pink], tags: ['running shorts', 'shorts', '2 in 1'],
    features: [f('check', '2-in-1', 'Inner tights'), f('check', 'Phone Pocket', 'On the thigh'), f('quick_dry', 'Quick Dry', 'Wicks sweat')],
    specs: [spec.category("Women's Running"), spec.material('88% Polyester, 12% Elastane'), spec.care()],
    stock: 70, popularity: 150, daysAgo: 48,
  },
  {
    id: 'women-jogger-pants', title: "Women's Cuffed Jogger Pants", at: ['women-clothing', 'Track Pants'], also: [['women-clothing', 'Shorts & Joggers']],
    price: 899, mrp: 1399, emoji: '👖',
    description: 'Relaxed joggers with a soft waistband, cuffed ankles and deep pockets.',
    sizes: WOMEN, colors: [C.grey, C.black, C.beige], tags: ['joggers', 'track pants', 'lounge pants'],
    features: [f('stretch', 'Stretchable', 'Easy to move in'), f('check', 'Deep Pockets', 'Phone fits')],
    specs: [spec.category("Women's Activewear"), spec.material('65% Cotton, 35% Polyester'), spec.fit('Relaxed'), spec.care()],
    stock: 60, popularity: 120, daysAgo: 66,
  },
  {
    id: 'women-cropped-hoodie', title: "Women's Cropped Hoodie", at: ['women-clothing', 'Hoodies & Jackets'],
    price: 1199, mrp: 1799, emoji: '🧥',
    description: 'A soft fleece hoodie cut short at the waist — over leggings, after class.',
    sizes: WOMEN, colors: [C.lilac, C.grey, C.black], tags: ['hoodie', 'sweatshirt', 'crop'],
    features: [f('insulated', 'Warm', 'Brushed fleece'), f('stretch', 'Comfortable', 'Dropped shoulders')],
    specs: [spec.category("Women's Outerwear"), spec.material('80% Cotton, 20% Polyester'), spec.fit('Relaxed crop'), spec.care()],
    stock: 55, popularity: 140, daysAgo: 30,
  },
  {
    id: 'women-running-jacket', title: "Women's Lightweight Running Jacket", at: ['women-clothing', 'Hoodies & Jackets'], also: [['running', 'Clothing']],
    price: 1599, mrp: 2499, emoji: '🧥', badge: 'limited',
    description: 'Wind-resistant running jacket with thumb holes, reflective trims and a zip chest pocket.',
    sizes: WOMEN, colors: [C.coral, C.black], tags: ['jacket', 'windcheater', 'running jacket'],
    features: [f('waterproof', 'Wind Resistant', 'Keeps the chill out'), f('lightweight', 'Lightweight', '170 g'), f('check', 'Reflective', 'Seen at dawn')],
    specs: [spec.category("Women's Outerwear"), spec.material('100% Polyester'), spec.weight('170 g'), spec.care('Hand wash cold')],
    stock: 35, popularity: 85, daysAgo: 25,
  },

  // ── Women › Footwear ─────────────────────────────────────────────────────
  {
    id: 'women-airstep-running-shoes', title: "Women's AirStep Running Shoes", at: ['women-footwear', 'Running Shoes'], also: [['running', 'Shoes']],
    price: 2799, mrp: 4499, emoji: '👟', badge: 'bestseller', featured: true,
    description: 'Light, bouncy running shoes with a sock-like knit upper and a cushioned heel.',
    sizes: WOMEN_SHOES, colors: [C.pink, C.white, C.black], tags: ['running shoes', 'sports shoes', 'sneakers'],
    highlights: [spec.weight('230 g (UK 5)')],
    features: [f('cushioned', 'Cushioned', 'Soft landings'), f('breathable', 'Breathable', 'Knit upper'), f('lightweight', 'Lightweight', '230 g a shoe')],
    specs: [spec.category("Women's Running Shoes"), spec.material('Knit upper, EVA midsole, rubber outsole'), spec.info('Drop', '8 mm'), spec.warranty('3 months')],
    stock: 80, popularity: 340, daysAgo: 118,
  },
  {
    id: 'women-walking-shoes', title: "Women's Comfort Walking Shoes", at: ['women-footwear', 'Walking Shoes'],
    price: 1699, mrp: 2299, emoji: '👟', badge: 'popular',
    description: 'Slip-on walking shoes with memory-foam insoles — easy on, all-day comfort.',
    sizes: WOMEN_SHOES, colors: [C.grey, C.lilac, C.black], tags: ['walking shoes', 'slip on', 'daily wear', 'steps'],
    features: [f('cushioned', 'Memory Foam', 'Moulds to your foot'), f('lightweight', 'Slip On', 'No laces'), f('grip', 'Grip', 'Textured sole')],
    specs: [spec.category("Women's Walking Shoes"), spec.material('Mesh upper, EVA sole'), spec.warranty('3 months')],
    stock: 100, popularity: 290, daysAgo: 98,
  },
  {
    id: 'women-training-shoes', title: "Women's Studio Training Shoes", at: ['women-footwear', 'Training Shoes'],
    price: 2299, mrp: 3299, emoji: '👟',
    description: 'A low, stable shoe for gym classes, dance fitness and light lifting.',
    sizes: WOMEN_SHOES, colors: [C.white, C.teal], tags: ['training shoes', 'gym shoes', 'zumba'],
    features: [f('grip', 'Stable', 'Wide base'), f('breathable', 'Breathable', 'Mesh upper')],
    specs: [spec.category("Women's Training Shoes"), spec.material('Mesh upper, rubber sole'), spec.warranty('3 months')],
    stock: 45, popularity: 100, daysAgo: 52,
  },
  {
    id: 'women-slides', title: "Women's Cushioned Slides", at: ['women-footwear', 'Slides & Sandals'],
    price: 549, mrp: 799, emoji: '🩴',
    description: 'Cloud-soft slides with a contoured footbed.',
    sizes: WOMEN_SHOES, colors: [C.beige, C.pink, C.black], tags: ['slides', 'sliders', 'flip flops'],
    features: [f('cushioned', 'Soft Foam', 'Thick footbed'), f('waterproof', 'Waterproof', 'Shower-safe')],
    specs: [spec.category("Women's Slides"), spec.material('EVA foam'), spec.care('Rinse with water')],
    stock: 120, popularity: 170, daysAgo: 42,
  },

  // ── Women › Accessories ──────────────────────────────────────────────────
  {
    id: 'yoga-tote-bag', title: 'Yoga Tote Bag with Mat Strap', at: ['women-accessories', 'Bags'],
    price: 999, mrp: 1499, emoji: '👜',
    description: 'A roomy canvas tote with a strap that carries a rolled mat, and a zipped inner pocket.',
    colors: [C.beige, C.olive], tags: ['tote', 'yoga bag', 'bag'],
    features: [f('check', 'Mat Strap', 'Carries a rolled mat'), f('durable', 'Durable', 'Heavy canvas')],
    specs: [spec.category('Bags'), spec.material('Cotton canvas'), spec.size('45 × 38 × 14 cm')],
    stock: 50, popularity: 80, daysAgo: 33,
  },
  {
    id: 'hair-bands-6', title: 'Non-Slip Sports Hair Bands · 6 pack', at: ['women-accessories', 'Headbands & Wristbands'],
    price: 249, mrp: 399, emoji: '🎀', deal: true,
    description: 'Thin elastic bands with a silicone grip that stay put through a whole session.',
    colors: [C.pink, C.black], tags: ['hair band', 'headband', 'scrunchie'],
    features: [f('grip', 'Non Slip', 'Silicone grip line'), f('stretch', 'Stretchable', 'One size fits all')],
    specs: [spec.category('Hair Accessories'), spec.info('In the pack', '6 bands')],
    stock: 220, popularity: 150, daysAgo: 18,
  },
  {
    id: 'women-lifting-gloves', title: "Women's Ventilated Lifting Gloves", at: ['women-accessories', 'Gloves'], also: [['gym-fitness', 'Support|Gloves & Support']],
    price: 499, mrp: 749, emoji: '🧤',
    description: 'Light gloves with a padded palm and mesh back that keep the hands cool and calluses away.',
    sizes: ['XS', 'S', 'M', 'L'], colors: [C.pink, C.black], tags: ['gym gloves', 'lifting gloves'],
    features: [f('breathable', 'Breathable', 'Mesh back'), f('grip', 'Grip', 'Padded palm')],
    specs: [spec.category('Gym Accessories'), spec.material('Mesh, PU leather'), spec.care('Hand wash')],
    stock: 70, popularity: 90, daysAgo: 38,
  },

  // ── Kids ─────────────────────────────────────────────────────────────────
  {
    id: 'kids-printed-tee', title: "Kids' Printed Sports Tee", at: ['kids-clothing', 'T-shirts'],
    price: 349, mrp: 499, emoji: '👕', deal: true,
    description: 'A soft, breathable tee with a fun print — for school sports day and the park.',
    sizes: KIDS, colors: [C.sky, C.yellow, C.red], tags: ['kids tshirt', 'boys', 'girls', 't-shirt'],
    features: [f('breathable', 'Breathable', 'Soft cotton blend'), f('durable', 'Durable', 'Print lasts')],
    specs: [spec.category("Kids' Activewear"), spec.material('60% Cotton, 40% Polyester'), spec.care()],
    stock: 120, popularity: 160, daysAgo: 58,
  },
  {
    id: 'kids-sports-shorts', title: "Kids' Sports Shorts", at: ['kids-clothing', 'Shorts'],
    price: 299, mrp: 449, emoji: '🩳',
    description: 'Light shorts with an elastic waist and side pockets.',
    sizes: KIDS, colors: [C.navy, C.black, C.red], tags: ['kids shorts', 'boys', 'girls'],
    features: [f('quick_dry', 'Quick Dry', 'Dries fast'), f('stretch', 'Elastic Waist', 'Easy on')],
    specs: [spec.category("Kids' Activewear"), spec.material('100% Polyester'), spec.care()],
    stock: 110, popularity: 120, daysAgo: 62,
  },
  {
    id: 'kids-track-pants', title: "Kids' Track Pants", at: ['kids-clothing', 'Track Pants'],
    price: 499, mrp: 799, emoji: '👖',
    description: 'Comfortable track pants with reinforced knees for playground days.',
    sizes: KIDS, colors: [C.navy, C.grey], tags: ['kids track pants', 'lowers'],
    features: [f('durable', 'Tough Knees', 'Double-layered'), f('stretch', 'Comfortable', 'Elastic waist')],
    specs: [spec.category("Kids' Activewear"), spec.material('100% Polyester'), spec.care()],
    stock: 90, popularity: 100, daysAgo: 77,
  },
  {
    id: 'kids-puffer-jacket', title: "Kids' Light Puffer Jacket", at: ['kids-clothing', 'Jackets'],
    price: 1199, mrp: 1799, emoji: '🧥', badge: 'new_arrival',
    description: 'A warm, light puffer that packs into its own pocket — for winter mornings.',
    sizes: KIDS, colors: [C.red, C.navy, C.yellow], tags: ['kids jacket', 'winter jacket', 'puffer'],
    features: [f('insulated', 'Warm', 'Padded fill'), f('waterproof', 'Shower Proof', 'Light rain runs off'), f('lightweight', 'Packable', 'Folds small')],
    specs: [spec.category("Kids' Outerwear"), spec.material('Nylon shell, polyester fill'), spec.care('Hand wash cold')],
    stock: 40, popularity: 70, daysAgo: 8,
  },
  {
    id: 'kids-swimsuit', title: "Kids' Swimsuit with UV Protection", at: ['kids-clothing', 'Swimwear'], also: [['swimming', 'Swimwear'], ['kids-sports', 'Swimming']],
    price: 599, mrp: 899, emoji: '🩱',
    description: 'A chlorine-resistant swimsuit with UPF 50+ fabric for pool and beach.',
    sizes: KIDS, colors: [C.teal, C.pink], tags: ['kids swimwear', 'swimsuit', 'swimming costume'],
    features: [f('check', 'UPF 50+', 'Sun protection'), f('quick_dry', 'Quick Dry', 'Dries in the sun'), f('durable', 'Chlorine Proof', 'Keeps its colour')],
    specs: [spec.category("Kids' Swimwear"), spec.material('80% Polyamide, 20% Elastane'), spec.care('Rinse after use')],
    stock: 60, popularity: 90, daysAgo: 44,
  },
  {
    id: 'kids-sports-shoes', title: "Kids' Velcro Sports Shoes", at: ['kids-footwear', 'Sports Shoes'],
    price: 1099, mrp: 1599, emoji: '👟', badge: 'popular',
    description: 'Easy velcro straps, a cushioned sole and a toe cap that survives football at break time.',
    sizes: KIDS_SHOES, colors: [C.blue, C.pink, C.black], tags: ['kids shoes', 'school shoes', 'velcro'],
    features: [f('check', 'Velcro', 'On in seconds'), f('cushioned', 'Cushioned', 'Soft sole'), f('durable', 'Toe Cap', 'Tough front')],
    specs: [spec.category("Kids' Shoes"), spec.material('Synthetic upper, rubber sole'), spec.warranty('3 months')],
    stock: 85, popularity: 210, daysAgo: 88,
  },
  {
    id: 'kids-sandals', title: "Kids' Adventure Sandals", at: ['kids-footwear', 'Sandals'],
    price: 599, mrp: 899, emoji: '🩴',
    description: 'Sporty sandals with a closed toe and quick straps for the park and the beach.',
    sizes: KIDS_SHOES, colors: [C.navy, C.teal], tags: ['kids sandals', 'floaters'],
    features: [f('waterproof', 'Water Friendly', 'Dries fast'), f('grip', 'Grip', 'Textured sole')],
    specs: [spec.category("Kids' Sandals"), spec.material('EVA and webbing')],
    stock: 70, popularity: 90, daysAgo: 36,
  },
  {
    id: 'kids-bicycle-20', title: 'Kids\' Bicycle 20" · 6–9 years', at: ['kids-sports', 'Cycles & Scooters'], also: [['cycling', 'Cycles']],
    price: 7999, mrp: 10999, emoji: '🚲', featured: true,
    description: 'A light steel-frame bike with a chain guard, a kickstand and front and rear brakes.',
    colors: [C.red, C.blue], tags: ['kids cycle', 'bicycle', 'cycle', 'bike'],
    highlights: [spec.info('Age', '6–9 years')],
    features: [f('durable', 'Steel Frame', 'Built for knocks'), f('check', 'Chain Guard', 'No oily trousers'), f('grip', 'Two Brakes', 'Front and rear')],
    specs: [spec.category("Kids' Cycles"), spec.info('Wheel size', '20 inch'), spec.weight('11 kg'), spec.warranty('1 year on the frame')],
    stock: 15, popularity: 130, daysAgo: 70,
  },
  {
    id: 'kids-kick-scooter', title: "Kids' 3-Wheel Kick Scooter", at: ['kids-sports', 'Cycles & Scooters'],
    price: 2499, mrp: 3499, emoji: '🛴', badge: 'popular',
    description: 'Lean-to-steer scooter with light-up wheels and a height-adjustable handle.',
    colors: [C.pink, C.sky, C.green], tags: ['scooter', 'kids scooter', 'kick scooter'],
    highlights: [spec.info('Age', '3–8 years')],
    features: [f('check', 'Light-up Wheels', 'No batteries'), f('durable', 'Strong Deck', 'Holds 50 kg')],
    specs: [spec.category("Kids' Scooters"), spec.weight('2.6 kg'), spec.info('Max load', '50 kg'), spec.warranty('6 months')],
    stock: 30, popularity: 150, daysAgo: 28,
  },
  {
    id: 'kids-inline-skates', title: "Kids' Adjustable Inline Skates", at: ['kids-sports', 'Skates'],
    price: 2999, mrp: 4299, emoji: '🛼', badge: 'limited',
    description: 'Skates that grow with them — each pair adjusts across four sizes.',
    sizes: ['S (UK 10K-13K)', 'M (UK 1-4)'], colors: [C.blue, C.pink], tags: ['skates', 'roller skates', 'inline'],
    features: [f('check', 'Adjustable', 'Four sizes in one'), f('durable', 'ABEC-7', 'Smooth bearings')],
    specs: [spec.category("Kids' Skates"), spec.warranty('6 months')],
    stock: 0, popularity: 110, daysAgo: 22,
  },
  {
    id: 'kids-football', title: "Kids' Football · Size 3", at: ['kids-sports', 'Balls'], also: [['football', 'Balls']],
    price: 399, mrp: 599, emoji: '⚽',
    description: 'A soft-touch size 3 ball, light enough for young players.',
    colors: [C.yellow, C.white], tags: ['football', 'kids ball', 'soccer'],
    features: [f('lightweight', 'Light', 'Easy on small feet'), f('durable', 'Durable', 'Machine stitched')],
    specs: [spec.category('Balls'), spec.info('Size', '3 (ages 5–8)')],
    stock: 100, popularity: 120, daysAgo: 64,
  },

  // ── Sports › Running ─────────────────────────────────────────────────────
  {
    id: 'running-hydration-vest', title: 'Running Hydration Vest 5 L', at: ['running', 'Accessories'],
    price: 1799, mrp: 2799, emoji: '🎒',
    description: 'A close-fitting vest with two soft flasks up front and room for a jacket and keys behind.',
    sizes: ['S/M', 'L/XL'], colors: [C.black, C.orange], tags: ['hydration vest', 'running vest', 'trail running'],
    highlights: [spec.capacity('5 L + 2 × 500 ml')],
    features: [f('lightweight', 'Lightweight', 'No bounce'), f('breathable', 'Breathable', 'Mesh back'), f('check', '2 Soft Flasks', 'Included')],
    specs: [spec.category('Running Gear'), spec.capacity('5 L'), spec.weight('210 g')],
    stock: 25, popularity: 60, daysAgo: 14,
  },
  {
    id: 'running-phone-armband', title: 'Phone Armband for Running', at: ['running', 'Accessories'], also: [['smart-fitness', 'Phone Holders & Armbands']],
    price: 349, mrp: 549, emoji: '📱', deal: true,
    description: 'Fits phones up to 6.9". Touch-through window, key slot and a sweat-proof band.',
    colors: [C.black, C.grey], tags: ['armband', 'phone holder', 'running'],
    features: [f('check', 'Touch Window', 'Use the screen'), f('waterproof', 'Sweat Proof', 'Phone stays dry')],
    specs: [spec.category('Running Gear'), spec.info('Fits', 'Phones up to 6.9 inch')],
    stock: 160, popularity: 170, daysAgo: 57,
  },

  // ── Sports › Gym & Fitness ───────────────────────────────────────────────
  {
    id: 'hex-dumbbells-5kg', title: 'Hex Dumbbells · 2 × 5 kg', at: ['gym-fitness', 'Weights|Dumbbells & Weights'],
    price: 2299, mrp: 2999, emoji: '🏋️', badge: 'bestseller', featured: true,
    description: 'Rubber-coated hex dumbbells that do not roll, with knurled chrome handles.',
    tags: ['dumbbells', 'weights', 'home gym', 'hex'],
    highlights: [spec.weight('5 kg each, sold as a pair')],
    features: [f('grip', 'Knurled Grip', 'Chrome handle'), f('durable', 'Rubber Coated', 'Floor-friendly'), f('check', "Won't Roll", 'Hex heads')],
    specs: [spec.category('Strength Training'), spec.weight('2 × 5 kg'), spec.material('Cast iron, rubber coat'), spec.warranty('1 year')],
    stock: 40, popularity: 300, daysAgo: 112,
  },
  {
    id: 'adjustable-dumbbells-20kg', title: 'Adjustable Dumbbell Set 20 kg', at: ['gym-fitness', 'Weights|Dumbbells & Weights'],
    price: 3999, mrp: 5999, emoji: '🏋️', ribbon: 'Home Gym Pick',
    description: 'Two handles and plates that make any weight up to 10 kg a side, in a carry case.',
    tags: ['dumbbells', 'adjustable', 'weights', 'plates'],
    highlights: [spec.weight('20 kg total')],
    features: [f('check', 'Adjustable', '2.5–10 kg a side'), f('durable', 'Spin-lock Collars', 'Plates stay on')],
    specs: [spec.category('Strength Training'), spec.weight('20 kg'), spec.material('Cast iron, chrome'), spec.warranty('1 year')],
    stock: 20, popularity: 190, daysAgo: 84,
  },
  {
    id: 'kettlebell-12kg', title: 'Vinyl Kettlebell 12 kg', at: ['gym-fitness', 'Weights|Dumbbells & Weights'],
    price: 2199, mrp: 2799, emoji: '🏋️',
    description: 'A vinyl-coated kettlebell with a wide, smooth handle for swings and goblet squats.',
    colors: [C.yellow], tags: ['kettlebell', 'weights', 'swings'],
    features: [f('grip', 'Wide Handle', 'Two-hand swings'), f('durable', 'Vinyl Coated', 'Floor-friendly')],
    specs: [spec.category('Strength Training'), spec.weight('12 kg'), spec.warranty('1 year')],
    stock: 30, popularity: 110, daysAgo: 46,
  },
  {
    id: 'foldable-bench', title: 'Foldable Flat & Incline Bench', at: ['gym-fitness', 'Benches & Racks'],
    price: 6499, mrp: 8999, emoji: '🏋️', badge: 'new_arrival',
    description: 'Six back positions from flat to 85°, a leg hold-down for declines, and it folds flat to store.',
    colors: [C.black], tags: ['bench', 'gym bench', 'incline', 'home gym'],
    highlights: [spec.info('Max load', '250 kg')],
    features: [f('check', '6 Positions', 'Flat to upright'), f('durable', 'Steel Frame', 'Holds 250 kg'), f('lightweight', 'Folds Flat', 'Stores under a bed')],
    specs: [spec.category('Gym Equipment'), spec.size('130 × 50 × 45 cm'), spec.weight('14 kg'), spec.warranty('1 year')],
    stock: 12, popularity: 80, daysAgo: 9,
  },
  {
    id: 'doorway-pull-up-bar', title: 'Doorway Pull-Up Bar', at: ['gym-fitness', 'Benches & Racks'],
    price: 999, mrp: 1499, emoji: '💪', deal: true,
    description: 'Fits doorframes 62–100 cm, no screws, with foam grips for wide and narrow pull-ups.',
    tags: ['pull up bar', 'chin up', 'home gym'],
    features: [f('check', 'No Screws', 'Twist to lock'), f('grip', 'Foam Grips', 'Soft on hands')],
    specs: [spec.category('Gym Equipment'), spec.size('62–100 cm'), spec.info('Max load', '120 kg')],
    stock: 55, popularity: 160, daysAgo: 72,
  },
  {
    id: 'power-bands-4', title: 'Pull-Up Assist Power Bands · 4', at: ['gym-fitness', 'Bands|Resistance Bands'],
    price: 1199, mrp: 1699, emoji: '🪢',
    description: 'Four long latex bands, 5 to 45 kg of help, for assisted pull-ups, stretching and warm-ups.',
    tags: ['resistance bands', 'power bands', 'pull up bands'],
    features: [f('stretch', '4 Levels', '5–45 kg'), f('durable', 'Layered Latex', 'Will not snap')],
    specs: [spec.category('Strength Training'), spec.material('Natural latex'), spec.info('In the set', '4 bands and a bag')],
    stock: 75, popularity: 140, daysAgo: 54,
  },
  {
    id: 'exercise-mat-8mm', title: '8 mm TPE Exercise Mat', at: ['gym-fitness', 'Mats'], also: [['yoga', 'Mats']],
    price: 1299, mrp: 1899, emoji: '🧘', badge: 'popular',
    description: 'A thick, two-tone TPE mat — soft for the knees, grippy on both sides — with a carry strap.',
    colors: [C.teal, C.lilac, C.black], tags: ['yoga mat', 'exercise mat', 'gym mat'],
    highlights: [spec.info('Thickness', '8 mm')],
    features: [f('cushioned', 'Extra Thick', '8 mm'), f('grip', 'Grip Both Sides', 'Will not slide'), f('lightweight', 'Light', '1 kg')],
    specs: [spec.category('Mats'), spec.size('183 × 61 cm'), spec.material('TPE'), spec.care('Wipe clean')],
    stock: 95, popularity: 270, daysAgo: 93,
  },
  {
    id: 'ab-wheel-roller', title: 'Ab Wheel Roller with Knee Pad', at: ['gym-fitness', 'Core & Balance'],
    price: 499, mrp: 799, emoji: '🛞', deal: true,
    description: 'A wide double wheel that rolls straight, with a thick knee pad in the box.',
    tags: ['ab roller', 'core', 'abs wheel'],
    features: [f('grip', 'Steady', 'Double wheel'), f('cushioned', 'Knee Pad', 'Included')],
    specs: [spec.category('Core Training'), spec.info('Max load', '150 kg')],
    stock: 85, popularity: 130, daysAgo: 41,
  },
  {
    id: 'mini-massage-gun', title: 'Mini Massage Gun', at: ['gym-fitness', 'Recovery'], also: [['smart-fitness', 'Massage Guns']],
    price: 2999, mrp: 4999, emoji: '💆', badge: 'popular', featured: true,
    description: 'A pocket-size massager with four heads and five speeds for sore legs after a long walk.',
    colors: [C.black, C.grey], tags: ['massage gun', 'recovery', 'percussion massager'],
    highlights: [spec.info('Battery', 'Up to 6 hours')],
    features: [f('check', '5 Speeds', 'Gentle to deep'), f('lightweight', 'Pocket Size', '450 g'), f('check', 'USB-C', 'Charges fast')],
    specs: [spec.category('Recovery'), spec.weight('450 g'), spec.info('Heads', '4'), spec.warranty('1 year')],
    stock: 35, popularity: 250, daysAgo: 68,
  },
  {
    id: 'weighted-skipping-rope', title: 'Weighted Skipping Rope', at: ['gym-fitness', 'Cardio'],
    price: 449, mrp: 699, emoji: '➰',
    description: 'A tangle-free rope with weighted handles for a harder cardio session.',
    colors: [C.black, C.red], tags: ['skipping rope', 'jump rope', 'cardio'],
    features: [f('check', 'Weighted Handles', '250 g each'), f('durable', 'Tangle Free', 'PVC-coated cable')],
    specs: [spec.category('Cardio'), spec.info('Length', '3 m, adjustable')],
    stock: 120, popularity: 150, daysAgo: 49,
  },
  {
    id: 'knee-sleeves', title: 'Knee Compression Sleeves · Pair', at: ['gym-fitness', 'Support|Gloves & Support'],
    price: 799, mrp: 1199, emoji: '🦵',
    description: '7 mm neoprene sleeves that keep the knees warm and supported through squats.',
    sizes: ['S', 'M', 'L', 'XL'], colors: [C.black], tags: ['knee sleeves', 'knee support', 'squat'],
    features: [f('insulated', 'Warm', '7 mm neoprene'), f('stretch', 'Supportive', 'Snug fit')],
    specs: [spec.category('Supports'), spec.material('Neoprene'), spec.info('In the box', '1 pair')],
    stock: 60, popularity: 100, daysAgo: 37,
  },

  // ── Sports › Yoga ────────────────────────────────────────────────────────
  {
    id: 'cork-yoga-mat', title: 'Cork Yoga Mat 5 mm', at: ['yoga', 'Mats'],
    price: 1999, mrp: 2799, emoji: '🧘', ribbon: 'Eco Friendly',
    description: 'Natural cork on top for grip that improves as you sweat, on a soft rubber base.',
    colors: [C.beige], tags: ['yoga mat', 'cork mat', 'eco'],
    features: [f('grip', 'Grips Better Wet', 'Natural cork'), f('check', 'Eco Friendly', 'Cork and rubber'), f('cushioned', 'Cushioned', '5 mm')],
    specs: [spec.category('Yoga'), spec.size('183 × 61 cm'), spec.material('Cork, natural rubber'), spec.weight('2.3 kg')],
    stock: 2, popularity: 120, daysAgo: 31,
  },
  {
    id: 'yoga-blocks-strap', title: 'Yoga Blocks · 2 with Strap', at: ['yoga', 'Blocks & Straps'],
    price: 699, mrp: 999, emoji: '🧱',
    description: 'Two firm EVA blocks and a 2.5 m cotton strap for deeper, safer stretches.',
    colors: [C.lilac, C.teal], tags: ['yoga block', 'yoga strap', 'stretching'],
    features: [f('lightweight', 'Light', 'EVA foam'), f('grip', 'Non Slip', 'Bevelled edges')],
    specs: [spec.category('Yoga'), spec.size('23 × 15 × 7.5 cm'), spec.info('In the set', '2 blocks, 1 strap')],
    stock: 80, popularity: 110, daysAgo: 59,
  },
  {
    id: 'women-yoga-flare-pants', title: "Women's Yoga Flare Pants", at: ['yoga', 'Clothing'], also: [['women-clothing', 'Leggings & Tights']],
    price: 999, mrp: 1499, emoji: '👖',
    description: 'High-waisted, flared at the hem — soft, stretchy and opaque.',
    sizes: WOMEN, colors: [C.black, C.charcoal], tags: ['yoga pants', 'flare pants', 'leggings'],
    features: [f('stretch', 'Stretchable', 'Four-way stretch'), f('check', 'High Waist', 'Stays put')],
    specs: [spec.category("Women's Yoga Wear"), spec.material('75% Nylon, 25% Spandex'), spec.care()],
    stock: 50, popularity: 95, daysAgo: 26,
  },

  // ── Sports › Cycling ─────────────────────────────────────────────────────
  {
    id: 'hybrid-cycle-21s', title: 'Hybrid Cycle 21-Speed 700C', at: ['cycling', 'Cycles'],
    price: 14999, mrp: 19999, emoji: '🚲', badge: 'limited', featured: true,
    description: 'A light aluminium hybrid for city rides and weekend loops: 21 gears, disc brakes, front suspension.',
    sizes: ['S', 'M', 'L'], colors: [C.black, C.teal], tags: ['cycle', 'bicycle', 'hybrid', 'gear cycle'],
    highlights: [spec.info('Gears', '21 speed')],
    features: [f('lightweight', 'Aluminium Frame', '13.5 kg'), f('grip', 'Disc Brakes', 'Stops in the wet'), f('cushioned', 'Front Suspension', 'Smooths potholes')],
    specs: [spec.category('Cycles'), spec.info('Wheel size', '700C'), spec.weight('13.5 kg'), spec.warranty('5 years on the frame')],
    stock: 3, popularity: 170, daysAgo: 100,
  },
  {
    id: 'cycling-helmet', title: 'Ventilated Cycling Helmet', at: ['cycling', 'Helmets'],
    price: 1299, mrp: 1999, emoji: '🚴',
    description: 'A light in-mould helmet with 18 vents and a dial to fit it snug.',
    sizes: ['M 54-58 cm', 'L 58-62 cm'], colors: [C.white, C.black, C.red], tags: ['helmet', 'cycling helmet', 'bike helmet'],
    features: [f('breathable', '18 Vents', 'Cool on climbs'), f('lightweight', 'Light', '260 g'), f('check', 'Dial Fit', 'Snug in seconds')],
    specs: [spec.category('Cycling Safety'), spec.weight('260 g'), spec.material('EPS foam, PC shell')],
    stock: 45, popularity: 140, daysAgo: 81,
  },
  {
    id: 'bike-lights-set', title: 'USB Rechargeable Bike Lights Set', at: ['cycling', 'Accessories'],
    price: 699, mrp: 999, emoji: '🔦', deal: true,
    description: 'A bright front light and a red rear light, both charged by USB, with tool-free mounts.',
    tags: ['bike light', 'cycle light', 'safety'],
    features: [f('check', 'USB Charge', 'No batteries'), f('waterproof', 'Rain Proof', 'IPX4')],
    specs: [spec.category('Cycling Accessories'), spec.info('Battery', 'Up to 5 hours')],
    stock: 100, popularity: 120, daysAgo: 43,
  },

  // ── Sports › Swimming ────────────────────────────────────────────────────
  {
    id: 'racing-swim-goggles', title: 'Racing Swim Goggles', at: ['swimming', 'Goggles & Caps'],
    price: 699, mrp: 999, emoji: '🥽',
    description: 'Low-profile goggles with anti-fog mirrored lenses and four nose bridges in the box.',
    colors: [C.blue, C.black], tags: ['goggles', 'swimming goggles', 'anti fog'],
    features: [f('check', 'Anti Fog', 'Clear every lap'), f('check', 'UV Protection', 'Mirrored lens')],
    specs: [spec.category('Swimming'), spec.material('Silicone, polycarbonate')],
    stock: 70, popularity: 100, daysAgo: 53,
  },
  {
    id: 'men-swim-jammer', title: "Men's Swim Jammer", at: ['swimming', 'Swimwear'],
    price: 899, mrp: 1299, emoji: '🩳',
    description: 'Knee-length, chlorine-resistant jammers with a drawcord waist for training laps.',
    sizes: MEN, colors: [C.navy, C.black], tags: ['swimwear', 'jammer', 'swimming costume'],
    features: [f('durable', 'Chlorine Proof', 'Holds its shape'), f('stretch', 'Stretchable', 'Free strokes')],
    specs: [spec.category("Men's Swimwear"), spec.material('PBT polyester'), spec.care('Rinse after use')],
    stock: 50, popularity: 80, daysAgo: 47,
  },
  {
    id: 'women-swimsuit', title: "Women's One-Piece Swimsuit", at: ['swimming', 'Swimwear'],
    price: 1299, mrp: 1899, emoji: '🩱',
    description: 'A sporty one-piece with a racerback, a lined front and chlorine-resistant fabric.',
    sizes: WOMEN, colors: [C.navy, C.teal, C.black], tags: ['swimsuit', 'swimwear', 'swimming costume'],
    features: [f('durable', 'Chlorine Proof', 'Keeps its colour'), f('quick_dry', 'Quick Dry', 'Dries fast')],
    specs: [spec.category("Women's Swimwear"), spec.material('PBT polyester'), spec.care('Rinse after use')],
    stock: 45, popularity: 90, daysAgo: 51,
  },

  // ── Sports › Badminton ───────────────────────────────────────────────────
  {
    id: 'carbon-badminton-racket', title: 'Carbon Badminton Racket 85 g', at: ['badminton', 'Rackets'],
    price: 2499, mrp: 3499, emoji: '🏸', badge: 'popular',
    description: 'A full-carbon racket, head-light for fast defence, strung at 24 lbs with a cover.',
    colors: [C.red, C.blue], tags: ['badminton racket', 'racquet', 'carbon'],
    highlights: [spec.weight('85 g')],
    features: [f('lightweight', 'Light', '85 g'), f('durable', 'Full Carbon', 'Stiff and strong')],
    specs: [spec.category('Badminton'), spec.weight('85 g'), spec.info('String tension', '24 lbs'), spec.warranty('6 months')],
    stock: 40, popularity: 180, daysAgo: 87,
  },
  {
    id: 'nylon-shuttlecocks', title: 'Nylon Shuttlecocks · 6', at: ['badminton', 'Shuttlecocks'],
    price: 349, mrp: 499, emoji: '🏸', deal: true,
    description: 'Durable nylon shuttles that fly true — a tube of six for practice.',
    tags: ['shuttlecock', 'shuttle', 'nylon'],
    features: [f('durable', 'Lasts Longer', 'Nylon skirt'), f('check', 'Medium Speed', 'All-round play')],
    specs: [spec.category('Badminton'), spec.info('In the tube', '6 shuttles')],
    stock: 150, popularity: 200, daysAgo: 66,
  },

  // ── Sports › Cricket ─────────────────────────────────────────────────────
  {
    id: 'kashmir-willow-bat', title: 'Kashmir Willow Cricket Bat', at: ['cricket', 'Bats'],
    price: 1799, mrp: 2499, emoji: '🏏', badge: 'bestseller',
    description: 'A full-cane-handle Kashmir willow bat with a thick edge, pre-knocked for leather or tennis balls.',
    sizes: ['4', '5', '6', 'SH'], tags: ['cricket bat', 'bat', 'kashmir willow'],
    features: [f('durable', 'Thick Edges', 'Big sweet spot'), f('grip', 'Cane Handle', 'Absorbs shock')],
    specs: [spec.category('Cricket'), spec.material('Kashmir willow'), spec.weight('1.15–1.2 kg (SH)'), spec.warranty('3 months')],
    stock: 35, popularity: 220, daysAgo: 108,
  },
  {
    id: 'batting-gloves', title: 'Cricket Batting Gloves', at: ['cricket', 'Protective Gear'],
    price: 999, mrp: 1499, emoji: '🧤',
    description: 'Light batting gloves with split-finger protection and a towelling cuff.',
    sizes: ['Youth', 'Men'], colors: [C.white], tags: ['batting gloves', 'cricket gloves'],
    features: [f('check', 'Split Fingers', 'Flex with the grip'), f('breathable', 'Vented', 'Mesh gussets')],
    specs: [spec.category('Cricket'), spec.material('PU, foam')],
    stock: 40, popularity: 90, daysAgo: 74,
  },
  {
    id: 'cricket-shoes', title: 'Cricket Rubber-Stud Shoes', at: ['cricket', 'Shoes'],
    price: 2299, mrp: 3199, emoji: '👟',
    description: 'All-rounder shoes with rubber studs for grass and turf, and a padded toe cap.',
    sizes: MEN_SHOES, colors: [C.white], tags: ['cricket shoes', 'studs'],
    features: [f('grip', 'Rubber Studs', 'Grass and turf'), f('cushioned', 'Cushioned', 'Long days in the field')],
    specs: [spec.category('Cricket Shoes'), spec.material('Synthetic leather, rubber sole'), spec.warranty('3 months')],
    stock: 30, popularity: 80, daysAgo: 79,
  },

  // ── Sports › Football ────────────────────────────────────────────────────
  {
    id: 'turf-football-boots', title: 'Turf Football Boots', at: ['football', 'Boots'],
    price: 1999, mrp: 2999, emoji: '👟', badge: 'new_arrival',
    description: 'Boots with short rubber studs for artificial turf and hard ground.',
    sizes: MEN_SHOES, colors: [C.orange, C.black], tags: ['football boots', 'studs', 'turf shoes'],
    features: [f('grip', 'Turf Studs', 'Grips on astro'), f('lightweight', 'Light', 'Quick feet')],
    specs: [spec.category('Football Boots'), spec.material('Synthetic upper, rubber studs'), spec.warranty('3 months')],
    stock: 40, popularity: 100, daysAgo: 7,
  },
  {
    id: 'football-jersey', title: 'Breathable Football Jersey', at: ['football', 'Jerseys'], also: [['men-clothing', 'T-shirts']],
    price: 549, mrp: 799, emoji: '🎽',
    description: 'A light match jersey with a mesh back, ready for your team’s number.',
    sizes: MEN, colors: [C.red, C.blue, C.yellow], tags: ['jersey', 'football tshirt', 'team kit'],
    features: [f('breathable', 'Breathable', 'Mesh back'), f('quick_dry', 'Quick Dry', 'Wicks sweat')],
    specs: [spec.category('Football Clothing'), spec.material('100% Polyester'), spec.care()],
    stock: 90, popularity: 130, daysAgo: 63,
  },
  {
    id: 'shin-guards', title: 'Shin Guards with Ankle Sock', at: ['football', 'Shin Guards'],
    price: 399, mrp: 599, emoji: '🦵',
    description: 'Light shin guards with a built-in ankle sock that stays in place.',
    sizes: ['S', 'M', 'L'], colors: [C.black], tags: ['shin pads', 'shin guards', 'football'],
    features: [f('lightweight', 'Light', 'Barely there'), f('check', 'Ankle Sock', 'Stays put')],
    specs: [spec.category('Football Protection'), spec.material('PP shell, EVA foam')],
    stock: 60, popularity: 70, daysAgo: 69,
  },

  // ── Sports › Hiking & Trekking ───────────────────────────────────────────
  {
    id: 'trekking-backpack-40l', title: 'Trekking Backpack 40 L', at: ['hiking', 'Backpacks'],
    price: 2499, mrp: 3799, emoji: '🎒', badge: 'popular',
    description: 'A 40-litre pack with a ventilated back, hip-belt pockets and a rain cover.',
    colors: [C.olive, C.blue], tags: ['backpack', 'rucksack', 'trekking bag', 'hiking'],
    highlights: [spec.capacity('40 L')],
    features: [f('breathable', 'Vented Back', 'Less sweat'), f('waterproof', 'Rain Cover', 'In the base'), f('durable', 'Durable', 'Ripstop fabric')],
    specs: [spec.category('Hiking'), spec.capacity('40 L'), spec.weight('1.1 kg'), spec.warranty('1 year')],
    stock: 0, popularity: 160, daysAgo: 92,
  },
  {
    id: 'waterproof-hiking-shoes', title: 'Waterproof Hiking Shoes', at: ['hiking', 'Shoes'],
    price: 3499, mrp: 4999, emoji: '🥾', featured: true,
    description: 'Mid-cut hikers with a waterproof membrane and a lugged sole for muddy trails.',
    sizes: MEN_SHOES, colors: [C.olive, C.charcoal], tags: ['hiking shoes', 'trekking shoes', 'boots', 'waterproof'],
    features: [f('waterproof', 'Waterproof', 'Membrane lining'), f('grip', 'Lugged Sole', 'Bites into mud'), f('durable', 'Toe Guard', 'Rubber bumper')],
    specs: [spec.category('Hiking Shoes'), spec.material('Suede, mesh, rubber'), spec.warranty('6 months')],
    stock: 25, popularity: 150, daysAgo: 83,
  },
  {
    id: 'camping-tent-2p', title: '2-Person Camping Tent', at: ['hiking', 'Camping'],
    price: 3999, mrp: 5499, emoji: '⛺',
    description: 'A dome tent that pitches in five minutes, with a rainfly and a porch for boots.',
    colors: [C.green], tags: ['tent', 'camping', '2 person'],
    features: [f('waterproof', 'Rainfly', '2000 mm'), f('lightweight', 'Easy Pitch', 'Two poles'), f('breathable', 'Vents', 'Less condensation')],
    specs: [spec.category('Camping'), spec.size('210 × 140 × 110 cm'), spec.weight('2.4 kg'), spec.warranty('1 year')],
    stock: 18, popularity: 90, daysAgo: 39,
  },

  // ── Sports › Tennis, Table Tennis, Basketball, Boxing & MMA ──────────────
  {
    id: 'tennis-racket', title: 'Aluminium Tennis Racket', at: ['tennis', 'Rackets'],
    price: 1999, mrp: 2799, emoji: '🎾',
    description: 'A forgiving, oversize racket for starting out, pre-strung with a cover.',
    colors: [C.blue], tags: ['tennis racket', 'racquet'],
    features: [f('lightweight', 'Light', '275 g'), f('check', 'Oversize Head', 'Bigger sweet spot')],
    specs: [spec.category('Tennis'), spec.weight('275 g'), spec.info('Head size', '105 sq in')],
    stock: 30, popularity: 70, daysAgo: 56,
  },
  {
    id: 'tt-bat-pro', title: 'Table Tennis Bat · Pro Rubber', at: ['table-tennis', 'Bats'],
    price: 899, mrp: 1299, emoji: '🏓',
    description: 'A five-ply blade with grippy rubbers for spin, in a hard case.',
    tags: ['tt bat', 'table tennis', 'ping pong'],
    features: [f('grip', 'Spin', 'Tacky rubbers'), f('durable', 'Hard Case', 'Included')],
    specs: [spec.category('Table Tennis'), spec.info('Blade', '5-ply wood')],
    stock: 45, popularity: 90, daysAgo: 61,
  },
  {
    id: 'tt-balls-6', title: '3-Star Table Tennis Balls · 6', at: ['table-tennis', 'Balls'],
    price: 299, mrp: 449, emoji: '🏓',
    description: 'Tournament-size 40+ balls, round and even.',
    colors: [C.white, C.orange], tags: ['tt balls', 'ping pong balls'],
    features: [f('durable', 'Seamed ABS', 'Lasts longer')],
    specs: [spec.category('Table Tennis'), spec.info('Size', '40+ mm'), spec.info('In the box', '6 balls')],
    stock: 130, popularity: 80, daysAgo: 61,
  },
  {
    id: 'basketball', title: 'Rubber Basketball · Size 7', at: ['basketball', 'Balls'],
    price: 899, mrp: 1299, emoji: '🏀', badge: 'popular',
    description: 'A grippy rubber ball for outdoor courts. Size 7, the men’s official size.',
    tags: ['basketball', 'ball', 'size 7'],
    features: [f('grip', 'Deep Channels', 'Easy to handle'), f('durable', 'Outdoor Rubber', 'Made for concrete')],
    specs: [spec.category('Basketball'), spec.info('Size', '7')],
    stock: 50, popularity: 120, daysAgo: 76,
  },
  {
    id: 'boxing-gloves', title: 'Boxing Gloves', at: ['boxing', 'Gloves'],
    price: 1299, mrp: 1899, emoji: '🥊', ribbon: 'Best for beginners',
    description: 'Training gloves with layered foam and a wide wrist strap, for bag work and pads.',
    sizes: ['10 oz', '12 oz', '14 oz'], colors: [C.red, C.black], tags: ['boxing gloves', 'mma', 'punching'],
    features: [f('cushioned', 'Layered Foam', 'Protects the hands'), f('check', 'Wide Strap', 'Wrist support')],
    specs: [spec.category('Boxing'), spec.material('PU leather, foam')],
    stock: 35, popularity: 100, daysAgo: 34,
  },
  {
    id: 'boxing-hand-wraps', title: 'Boxing Hand Wraps · 4.5 m', at: ['boxing', 'Hand Wraps'],
    price: 299, mrp: 449, emoji: '🩹', deal: true,
    description: 'Semi-elastic wraps with a thumb loop, to wear under gloves.',
    colors: [C.black, C.red], tags: ['hand wraps', 'boxing', 'mma'],
    features: [f('stretch', 'Semi Elastic', 'Snug wrap'), f('check', 'Thumb Loop', 'Easy start')],
    specs: [spec.category('Boxing'), spec.info('Length', '4.5 m a wrap'), spec.care()],
    stock: 110, popularity: 90, daysAgo: 34,
  },

  // ── Nutrition ────────────────────────────────────────────────────────────
  {
    id: 'whey-protein-chocolate', title: 'Whey Protein 1 kg · Chocolate', at: ['protein-supplements', 'Whey Protein'],
    price: 2499, mrp: 3299, emoji: '🥛', badge: 'bestseller', featured: true,
    description: '24 g protein a scoop, mixes smooth in water or milk. 30 servings.',
    tags: ['whey', 'protein', 'protein powder', 'chocolate'],
    highlights: [spec.info('Protein a scoop', '24 g')],
    features: [f('check', '24 g Protein', 'In every scoop'), f('check', 'Mixes Easily', 'No lumps')],
    specs: [spec.category('Protein'), spec.weight('1 kg'), spec.info('Servings', '30'), spec.info('Flavour', 'Chocolate')],
    stock: 60, popularity: 320, daysAgo: 102,
  },
  {
    id: 'plant-protein-vanilla', title: 'Plant Protein 1 kg · Vanilla', at: ['protein-supplements', 'Plant Protein'],
    price: 2299, mrp: 2999, emoji: '🌱',
    description: 'Pea and brown-rice protein — 22 g a scoop, dairy free.',
    tags: ['plant protein', 'vegan protein', 'pea protein'],
    highlights: [spec.info('Protein a scoop', '22 g')],
    features: [f('check', 'Dairy Free', 'Pea + brown rice'), f('check', '22 g Protein', 'In every scoop')],
    specs: [spec.category('Protein'), spec.weight('1 kg'), spec.info('Servings', '30'), spec.info('Flavour', 'Vanilla')],
    stock: 40, popularity: 140, daysAgo: 67,
  },
  {
    id: 'creatine-250g', title: 'Creatine Monohydrate 250 g', at: ['protein-supplements', 'Creatine'],
    price: 899, mrp: 1199, emoji: '🫙',
    description: 'Unflavoured micronised creatine monohydrate. 3 g a serving, 83 servings.',
    tags: ['creatine', 'supplement'],
    features: [f('check', 'Micronised', 'Dissolves easily'), f('check', 'Unflavoured', 'Mix with anything')],
    specs: [spec.category('Supplements'), spec.weight('250 g'), spec.info('Servings', '83')],
    stock: 70, popularity: 150, daysAgo: 58,
  },
  {
    id: 'protein-bars-6', title: 'Protein Bars · Box of 6', at: ['energy-hydration', 'Protein Bars'],
    price: 540, mrp: 660, emoji: '🍫', badge: 'popular',
    description: '20 g protein bars in mixed flavours, no added sugar. Six in the box.',
    tags: ['protein bar', 'snack', 'bars'],
    highlights: [spec.info('Protein a bar', '20 g')],
    features: [f('check', '20 g Protein', 'In every bar'), f('check', 'No Added Sugar', 'Sweetened lightly')],
    specs: [spec.category('Snacks'), spec.info('In the box', '6 × 60 g'), spec.info('Flavours', 'Mixed')],
    stock: 140, popularity: 280, daysAgo: 45,
  },
  {
    id: 'electrolyte-tablets', title: 'Electrolyte Tablets · 20', at: ['energy-hydration', 'Electrolytes'],
    price: 349, mrp: 449, emoji: '💧', deal: true,
    description: 'Fizzy tablets that put back the salts you sweat out — one in 500 ml of water.',
    tags: ['electrolytes', 'hydration', 'ors'],
    features: [f('check', 'Low Sugar', 'Lightly flavoured'), f('quick_dry', 'Dissolves Fast', 'In 2 minutes')],
    specs: [spec.category('Hydration'), spec.info('In the tube', '20 tablets'), spec.info('Flavour', 'Lemon')],
    stock: 180, popularity: 190, daysAgo: 29,
  },
  {
    id: 'energy-gels-5', title: 'Energy Gels · Pack of 5', at: ['energy-hydration', 'Energy Gels'], also: [['running', 'Accessories']],
    price: 499, mrp: 625, emoji: '⚡',
    description: 'Easy-to-swallow gels for long runs and rides — one every 45 minutes.',
    tags: ['energy gel', 'running fuel', 'carbs'],
    features: [f('check', '25 g Carbs', 'In every gel'), f('lightweight', 'Pocket Size', 'Tear and go')],
    specs: [spec.category('Sports Nutrition'), spec.info('In the pack', '5 × 40 g'), spec.info('Flavour', 'Orange')],
    stock: 90, popularity: 100, daysAgo: 27,
  },
  {
    id: 'peanut-butter-crunchy', title: 'Crunchy Peanut Butter 1 kg', at: ['healthy-food', 'Peanut Butter'],
    price: 449, mrp: 599, emoji: '🥜', badge: 'popular',
    description: 'Roasted peanuts and nothing else — no added sugar or palm oil.',
    tags: ['peanut butter', 'spread', 'protein'],
    features: [f('check', '100% Peanuts', 'Nothing added'), f('check', '30 g Protein', 'Per 100 g')],
    specs: [spec.category('Healthy Food'), spec.weight('1 kg'), spec.info('Store', 'Cool, dry place')],
    stock: 110, popularity: 240, daysAgo: 96,
  },
  {
    id: 'rolled-oats', title: 'Rolled Oats 1 kg', at: ['healthy-food', 'Oats & Muesli'],
    price: 199, mrp: 249, emoji: '🥣',
    description: 'Whole-grain rolled oats for porridge, overnight oats and smoothies.',
    tags: ['oats', 'breakfast', 'whole grain'],
    features: [f('check', 'Whole Grain', 'High fibre'), f('check', 'Quick Cook', '3 minutes')],
    specs: [spec.category('Healthy Food'), spec.weight('1 kg')],
    stock: 160, popularity: 170, daysAgo: 82,
  },

  // ── Tech & Wearables ─────────────────────────────────────────────────────
  {
    id: 'pulse-smartwatch', title: 'VOKVE Pulse Smartwatch · AMOLED', at: ['wearables', 'Smart Watches'],
    also: [['men-accessories', 'Watches & Trackers'], ['women-accessories', 'Watches & Trackers']],
    price: 3999, mrp: 6999, emoji: '⌚', badge: 'bestseller', featured: true, ribbon: 'Counts every step',
    description: 'A 1.43" AMOLED watch that counts steps, tracks heart rate and sleep, and lasts 10 days on a charge.',
    colors: [C.black, C.grey, C.pink], tags: ['smartwatch', 'smart watch', 'fitness watch', 'step counter'],
    highlights: [spec.info('Battery', 'Up to 10 days')],
    features: [f('check', 'AMOLED', '1.43 inch, always on'), f('waterproof', '5 ATM', 'Swim-proof'), f('check', '100+ Sports', 'Modes built in')],
    specs: [spec.category('Smart Watches'), spec.info('Display', '1.43 inch AMOLED'), spec.info('Battery', 'Up to 10 days'), spec.warranty('1 year')],
    stock: 4, popularity: 390, daysAgo: 24,
  },
  {
    id: 'fitness-band-lite', title: 'Fitness Band Lite · Step Tracker', at: ['wearables', 'Fitness Bands'],
    also: [['men-accessories', 'Watches & Trackers'], ['women-accessories', 'Watches & Trackers']],
    price: 1499, mrp: 2499, emoji: '⌚', deal: true,
    description: 'A slim band with a colour screen for steps, heart rate and sleep — two weeks on a charge.',
    colors: [C.black, C.teal], tags: ['fitness band', 'step tracker', 'pedometer'],
    features: [f('lightweight', 'Light', '22 g'), f('waterproof', 'Water Resistant', 'IP68'), f('check', '14-day Battery', 'Charge twice a month')],
    specs: [spec.category('Fitness Bands'), spec.info('Battery', 'Up to 14 days'), spec.warranty('1 year')],
    stock: 75, popularity: 260, daysAgo: 73,
  },
  {
    id: 'heart-rate-strap', title: 'Chest Heart-Rate Strap', at: ['wearables', 'Heart Rate Monitors'],
    price: 2499, mrp: 3499, emoji: '❤️',
    description: 'Accurate chest-strap heart rate over Bluetooth and ANT+, for runs and rides.',
    tags: ['heart rate monitor', 'hrm', 'chest strap'],
    features: [f('check', 'Bluetooth + ANT+', 'Pairs with apps'), f('waterproof', 'Sweat Proof', 'IP67')],
    specs: [spec.category('Heart Rate Monitors'), spec.info('Battery', 'CR2032, ~400 hours'), spec.warranty('1 year')],
    stock: 20, popularity: 70, daysAgo: 50,
  },
  {
    id: 'sweatproof-earbuds', title: 'Sweatproof Wireless Earbuds', at: ['sports-audio', 'Wireless Earbuds'],
    price: 1799, mrp: 2999, emoji: '🎧', badge: 'popular',
    description: 'Ear-hook earbuds that stay in on a sprint, with 30 hours of play in the case.',
    colors: [C.black, C.white], tags: ['earbuds', 'tws', 'wireless earphones', 'bluetooth'],
    features: [f('waterproof', 'Sweat Proof', 'IPX5'), f('grip', 'Ear Hooks', 'Never fall out'), f('check', '30 h Battery', 'With the case')],
    specs: [spec.category('Audio'), spec.info('Battery', '8 h + 22 h in case'), spec.warranty('1 year')],
    stock: 65, popularity: 230, daysAgo: 40,
  },
  {
    id: 'sports-neckband', title: 'Magnetic Sports Neckband', at: ['sports-audio', 'Neckbands'],
    price: 999, mrp: 1599, emoji: '🎧',
    description: 'A light neckband with magnetic buds that click together when you are not listening.',
    colors: [C.black, C.blue], tags: ['neckband', 'bluetooth earphones'],
    features: [f('lightweight', 'Light', '28 g'), f('check', '20 h Battery', 'A week of workouts')],
    specs: [spec.category('Audio'), spec.info('Battery', 'Up to 20 hours'), spec.warranty('1 year')],
    stock: 80, popularity: 140, daysAgo: 71,
  },
  {
    id: 'smart-body-scale', title: 'Smart Body-Composition Scale', at: ['smart-fitness', 'Smart Scales'],
    price: 1499, mrp: 2499, emoji: '⚖️', badge: 'new_arrival',
    description: 'Weight, BMI, body fat and 10 more readings, synced to your phone over Bluetooth.',
    colors: [C.white, C.black], tags: ['smart scale', 'weighing scale', 'bmi'],
    features: [f('check', '13 Readings', 'Weight, BMI, body fat'), f('check', 'Bluetooth', 'Syncs to the app')],
    specs: [spec.category('Smart Fitness'), spec.size('28 × 28 cm'), spec.info('Max weight', '180 kg'), spec.warranty('1 year')],
    stock: 45, popularity: 110, daysAgo: 5,
  },
];

/**
 * The promises a few demo products make (D-130), so the product page's
 * delivery card, "No return" and "All details" have something to show:
 * electronics with a warranty, food and swimwear that cannot go back, big
 * things that take longer to send. The maker's details say plainly that
 * they are test data.
 */
type Promises = {
  warranty?: { summary: string; details?: string };
  returnDays?: number;
  handlingDays?: number;
  genericName?: string;
  netQuantity?: string;
};

const TEST_MAKER = { manufacturer: 'Demo maker — test data only', countryOfOrigin: 'India' };
const GADGET: Promises = {
  warranty: { summary: '1 year manufacturer warranty', details: 'Covers manufacturing defects for a year from delivery. Does not cover water damage beyond the rated resistance, drops or a cracked screen.' },
};
const FOOD: Promises = { returnDays: 0 };
const HYGIENE: Promises = { returnDays: 0 };
const BULKY: Promises = { handlingDays: 2 };

export const DEMO_PROMISES: Readonly<Record<string, Promises>> = {
  'pulse-smartwatch': { ...GADGET, genericName: 'Smart watch', netQuantity: '1 watch, 1 charging cable' },
  'fitness-band-lite': { ...GADGET, genericName: 'Fitness band', netQuantity: '1 band' },
  'heart-rate-strap': { ...GADGET, genericName: 'Heart rate monitor', netQuantity: '1 sensor, 1 strap' },
  'sweatproof-earbuds': { ...GADGET, genericName: 'Wireless earbuds', netQuantity: '2 earbuds, 1 case' },
  'sports-neckband': { ...GADGET, genericName: 'Wireless neckband', netQuantity: '1 neckband' },
  'smart-body-scale': { ...GADGET, genericName: 'Smart scale', netQuantity: '1 scale' },
  'mini-massage-gun': { ...GADGET, genericName: 'Massage gun', netQuantity: '1 massage gun, 4 heads' },
  'whey-protein-chocolate': { ...FOOD, genericName: 'Whey protein powder', netQuantity: '1 kg' },
  'plant-protein-vanilla': { ...FOOD, genericName: 'Plant protein powder', netQuantity: '1 kg' },
  'creatine-250g': { ...FOOD, genericName: 'Creatine monohydrate', netQuantity: '250 g' },
  'protein-bars-6': { ...FOOD, genericName: 'Protein bar', netQuantity: '6 × 60 g' },
  'electrolyte-tablets': { ...FOOD, genericName: 'Electrolyte tablets', netQuantity: '20 tablets' },
  'energy-gels-5': { ...FOOD, genericName: 'Energy gel', netQuantity: '5 × 40 g' },
  'peanut-butter-crunchy': { ...FOOD, genericName: 'Peanut butter', netQuantity: '1 kg' },
  'rolled-oats': { ...FOOD, genericName: 'Rolled oats', netQuantity: '1 kg' },
  'kids-swimsuit': { ...HYGIENE, genericName: 'Swimsuit', netQuantity: '1 piece' },
  'men-swim-jammer': { ...HYGIENE, genericName: 'Swim jammer', netQuantity: '1 piece' },
  'women-swimsuit': { ...HYGIENE, genericName: 'Swimsuit', netQuantity: '1 piece' },
  'hybrid-cycle-21s': { ...BULKY, warranty: { summary: '2 years on the frame' }, genericName: 'Bicycle', netQuantity: '1 bicycle' },
  'kids-bicycle-20': { ...BULKY, warranty: { summary: '1 year on the frame' }, genericName: 'Bicycle', netQuantity: '1 bicycle' },
  'foldable-bench': { ...BULKY, warranty: { summary: '6 months warranty' }, genericName: 'Workout bench', netQuantity: '1 bench' },
  'camping-tent-2p': { ...BULKY, genericName: 'Tent', netQuantity: '1 tent, 1 bag' },
  'men-cloudrun-running-shoes': { genericName: 'Running shoes', netQuantity: '1 pair' },
};

export const DEMO_ACTOR = 'demo-catalogue';

// ─── Writing them ──────────────────────────────────────────────────────────

type Shelf = { _id: string; name: string; department: string | null; active?: boolean; subcategories: { name: string; active?: boolean }[] };

/**
 * The shelf a standard slug means in this database: the slug itself, or —
 * where the standard tree matched an older shelf by its name instead of
 * creating its own, as it does with the shop's first Gym & Fitness — that
 * shelf.
 */
function shelfFor(slug: string, shelves: Shelf[]): Shelf | null {
  const own = shelves.find(row => row._id === slug && row.active !== false);
  if (own) return own;
  for (const department of STARTER_TREE) {
    const starter = department.shelves.find(row => row.slug === slug);
    if (!starter) continue;
    const key = starter.name.trim().toLowerCase();
    return shelves.find(row => row.department === department.slug && row.active !== false && row.name.trim().toLowerCase() === key) ?? null;
  }
  return null;
}

/** `[shelf, 'a|b']` as this database files it, or why not. */
function placeOf([slug, wanted]: [string, string], shelves: Shelf[]): { category: string; subcategory: string } | string {
  const shelf = shelfFor(slug, shelves);
  if (!shelf) return `no shelf “${slug}” — run the standard structure first`;
  const names = wanted.split('|');
  const listed = names.find(name => shelf.subcategories.some(sub => sub.active !== false && sub.name === name));
  return { category: shelf._id, subcategory: listed ?? names[names.length - 1] };
}

export interface DemoLoadResult {
  dryRun: boolean;
  products: number;
  tree: { departments: number; shelves: number; subcategories: number } | null;
  created: number;
  updated: number;
  withPhotos: number;
  failed: { id: string; reason: string }[];
}

/** A demo product's promises as the import takes them; nothing for one that makes none. */
function promisesOf(id: string): Partial<ItemImportRow> {
  const promises = DEMO_PROMISES[id];
  if (!promises) return {};
  return {
    ...(promises.warranty ? { warranty: { summary: promises.warranty.summary, details: promises.warranty.details ?? null } } : {}),
    ...(promises.returnDays !== undefined ? { returnDays: promises.returnDays } : {}),
    ...(promises.handlingDays !== undefined ? { handlingDays: promises.handlingDays } : {}),
    manufacturerInfo: { ...TEST_MAKER, genericName: promises.genericName ?? null, netQuantity: promises.netQuantity ?? null },
  };
}

/**
 * Writes the standard structure, then the hundred products, through the
 * same code as the panel's "Load the standard structure" and sheet import —
 * so a demo product is checked exactly like one an operator typed.
 *
 * Safe to run again: the tree only adds what is missing, products are
 * matched by id and updated, stock and the popularity/age figures are set
 * only when a product is first written, and photos named after a product
 * are attached to any product that still has none.
 */
export async function loadDemoCatalogue(options: { dryRun?: boolean } = {}): Promise<DemoLoadResult> {
  const dryRun = options.dryRun === true;
  const ids = DEMO_PRODUCTS.map(product => product.id);
  const before = new Set(
    (await ShopItemModel.find({ _id: { $in: ids } }, { _id: 1 }).lean<{ _id: string }[]>()).map(row => row._id),
  );
  const library = await mediaByName();
  const photographed = DEMO_PRODUCTS.filter(product => library.has(product.id) || library.has(`${product.id}-1`)).length;

  if (dryRun) {
    return {
      dryRun, products: ids.length, tree: null, created: ids.length - before.size, updated: before.size,
      withPhotos: photographed, failed: [],
    };
  }

  const { created: tree } = await applyStarterTree(DEMO_ACTOR, { note: 'Demo catalogue' });
  const shelves = (await ShopCategoryModel.find({}).lean()) as unknown as Shelf[];

  const failed: DemoLoadResult['failed'] = [];
  const rows: ItemImportRow[] = [];
  DEMO_PRODUCTS.forEach((product, index) => {
    const main = placeOf(product.at, shelves);
    const also = (product.also ?? []).map(place => placeOf(place, shelves));
    const problem = [main, ...also].find((place): place is string => typeof place === 'string');
    if (problem) {
      failed.push({ id: product.id, reason: problem });
      return;
    }
    const isNew = !before.has(product.id);
    const placed = main as { category: string; subcategory: string };
    // Checked as the import route checks a sheet's row: nothing here gets
    // past a limit a typed-in product would be held to.
    const row = itemImportRow.safeParse({
      id: product.id,
      line: index + 1,
      title: product.title,
      description: product.description,
      price: product.price * 100,
      mrp: product.mrp ? product.mrp * 100 : null,
      category: placed.category,
      subcategory: placed.subcategory,
      alsoIn: also as { category: string; subcategory: string }[],
      emoji: product.emoji,
      badge: product.badge ?? null,
      ribbon: product.ribbon ?? null,
      isDeal: product.deal ?? false,
      featured: product.featured ?? false,
      tags: product.tags,
      sizes: product.sizes ?? [],
      colors: product.colors ?? [],
      highlights: product.highlights ?? [],
      features: product.features ?? [],
      specs: product.specs ?? [],
      ...promisesOf(product.id),
      sort: 100 + index,
      ...(isNew ? { onHand: product.stock, lowStockAt: 5 } : {}),
    });
    if (row.success) rows.push(row.data);
    else failed.push({ id: product.id, reason: row.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ') });
  });

  const result = await importItems(DEMO_ACTOR, rows);
  for (const row of result.failed) failed.push({ id: DEMO_PRODUCTS[(row.line ?? 1) - 1]?.id ?? row.title, reason: row.reason });

  // What the shelves sort by: how popular, and how new. Written once, so a
  // product that has really sold keeps the figure its orders gave it.
  const now = Date.now();
  const fresh = DEMO_PRODUCTS.filter(product => !before.has(product.id));
  if (fresh.length > 0) {
    await ShopItemModel.bulkWrite(
      fresh.map(product => ({
        updateOne: {
          filter: { _id: product.id },
          update: { $set: { popularity: product.popularity, listedAt: new Date(now - product.daysAgo * 86_400_000) } },
        },
      })),
    );
  }

  const withPhotos = await ShopItemModel.countDocuments({ _id: { $in: ids }, 'images.0': { $exists: true } });
  return { dryRun, products: ids.length, tree, created: result.created, updated: result.updated, withPhotos, failed };
}

/**
 * Takes the demo products back out — these ids and nothing else. A product
 * an order holds cannot be deleted (RULES R11), so that one is retired
 * instead: off the shelves, still behind the order.
 */
export async function removeDemoCatalogue(): Promise<{ deleted: number; retired: string[] }> {
  const present = (
    await ShopItemModel.find({ _id: { $in: DEMO_PRODUCTS.map(product => product.id) } }, { _id: 1 }).lean<{ _id: string }[]>()
  ).map(row => row._id);
  let deleted = 0;
  const retired: string[] = [];
  for (const id of present) {
    try {
      await deleteItem(DEMO_ACTOR, id, 'Demo catalogue removed');
      deleted += 1;
    } catch {
      await retireItem(DEMO_ACTOR, id, false, 'Demo catalogue removed — an order holds it');
      retired.push(id);
    }
  }
  return { deleted, retired };
}
