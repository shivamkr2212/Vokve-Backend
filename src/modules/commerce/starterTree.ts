/**
 * The shop's standard tree (D-127): what "Load the standard structure" on
 * the panel's Categories page writes, and what a fresh shop is laid out
 * like.
 *
 * Shaped the way a sports retailer's own shop is — a shopper picks who it is
 * for (Men, Women, Kids), the sport they play, or the kind of shop
 * (Nutrition, Tech & Wearables), then the kind of thing, then the finer
 * kind — because that is the order people already look for gear in. New
 * names are only ever appended to a shelf's list: a database that already
 * has the shelf gets the new ones added at the end, never reordered. Every row here is a starting point and nothing more: the panel
 * renames, retires, reorders and deletes all of it, and writing the tree
 * again only adds what is missing — it never renames, moves or deletes what
 * an operator changed.
 *
 * Shelf slugs carry their department (`men-clothing`, `women-clothing`)
 * because a slug is a key across the whole shop, and Men's "Clothing" and
 * Women's "Clothing" are two shelves with one name.
 */

export type StarterShelf = {
  slug: string;
  name: string;
  icon: string;
  subcategories: string[];
};

export type StarterDepartment = {
  slug: string;
  name: string;
  icon: string;
  description: string;
  shelves: StarterShelf[];
};

export const STARTER_TREE: readonly StarterDepartment[] = [
  {
    slug: 'men',
    name: 'Men',
    icon: 'man',
    description: 'Training wear, shoes and kit for men.',
    shelves: [
      {
        slug: 'men-clothing',
        name: 'Clothing',
        icon: 'shirt',
        subcategories: [
          'T-shirts',
          'Shorts & Joggers',
          'Track Pants',
          'Hoodies & Jackets',
          'Tights & Innerwear',
          'Socks',
          'Caps',
          'Polos',
          'Tank Tops',
        ],
      },
      {
        slug: 'men-footwear',
        name: 'Footwear',
        icon: 'shoe',
        subcategories: ['Running Shoes', 'Walking Shoes', 'Training Shoes', 'Sports Shoes', 'Slides & Sandals'],
      },
      {
        slug: 'men-accessories',
        name: 'Accessories',
        icon: 'backpack',
        subcategories: ['Bags', 'Bottles', 'Gloves', 'Watches & Trackers', 'Headbands & Wristbands', 'Sunglasses', 'Towels'],
      },
    ],
  },
  {
    slug: 'women',
    name: 'Women',
    icon: 'woman',
    description: 'Training wear, shoes and kit for women.',
    shelves: [
      {
        slug: 'women-clothing',
        name: 'Clothing',
        icon: 'shirt',
        subcategories: [
          'T-shirts & Tops',
          'Sports Bras',
          'Leggings & Tights',
          'Shorts & Joggers',
          'Track Pants',
          'Hoodies & Jackets',
          'Socks',
          'Caps',
          'Tank Tops',
        ],
      },
      {
        slug: 'women-footwear',
        name: 'Footwear',
        icon: 'shoe',
        subcategories: ['Running Shoes', 'Walking Shoes', 'Training Shoes', 'Slides & Sandals'],
      },
      {
        slug: 'women-accessories',
        name: 'Accessories',
        icon: 'backpack',
        subcategories: ['Bags', 'Bottles', 'Gloves', 'Watches & Trackers', 'Headbands & Wristbands', 'Sunglasses', 'Towels'],
      },
    ],
  },
  {
    slug: 'kids',
    name: 'Kids',
    icon: 'kid',
    description: 'Clothes, shoes and first sports gear for children.',
    shelves: [
      {
        slug: 'kids-clothing',
        name: 'Clothing',
        icon: 'shirt',
        subcategories: ['T-shirts', 'Shorts', 'Track Pants', 'Jackets', 'Swimwear'],
      },
      {
        slug: 'kids-footwear',
        name: 'Footwear',
        icon: 'shoe',
        subcategories: ['Sports Shoes', 'Sandals'],
      },
      {
        slug: 'kids-sports',
        name: 'Sports & Play',
        icon: 'ball',
        subcategories: ['Balls', 'Rackets', 'Cycles & Scooters', 'Skates', 'Swimming'],
      },
    ],
  },
  {
    slug: 'sports',
    name: 'Sports',
    icon: 'trophy',
    description: 'Everything for one sport, whoever it is for.',
    shelves: [
      { slug: 'running', name: 'Running', icon: 'shoe', subcategories: ['Shoes', 'Clothing', 'Accessories'] },
      {
        slug: 'gym-fitness',
        name: 'Gym & Fitness',
        icon: 'dumbbell',
        subcategories: [
          'Dumbbells & Weights',
          'Resistance Bands',
          'Mats',
          'Gloves & Support',
          'Recovery',
          'Cardio',
          'Benches & Racks',
          'Core & Balance',
        ],
      },
      { slug: 'yoga', name: 'Yoga', icon: 'yoga', subcategories: ['Mats', 'Blocks & Straps', 'Clothing'] },
      { slug: 'cycling', name: 'Cycling', icon: 'bike', subcategories: ['Cycles', 'Helmets', 'Accessories'] },
      { slug: 'swimming', name: 'Swimming', icon: 'swim', subcategories: ['Swimwear', 'Goggles & Caps', 'Accessories'] },
      { slug: 'badminton', name: 'Badminton', icon: 'trophy', subcategories: ['Rackets', 'Shuttlecocks', 'Shoes', 'Bags'] },
      { slug: 'cricket', name: 'Cricket', icon: 'medal', subcategories: ['Bats', 'Balls', 'Protective Gear', 'Shoes'] },
      { slug: 'football', name: 'Football', icon: 'ball', subcategories: ['Balls', 'Boots', 'Jerseys', 'Shin Guards'] },
      { slug: 'hiking', name: 'Hiking & Trekking', icon: 'mountain', subcategories: ['Backpacks', 'Shoes', 'Jackets', 'Camping'] },
      { slug: 'tennis', name: 'Tennis', icon: 'ball', subcategories: ['Rackets', 'Balls', 'Shoes'] },
      { slug: 'table-tennis', name: 'Table Tennis', icon: 'ball', subcategories: ['Bats', 'Balls', 'Tables & Nets'] },
      { slug: 'basketball', name: 'Basketball', icon: 'ball', subcategories: ['Balls', 'Shoes', 'Hoops & Nets'] },
      {
        slug: 'boxing',
        name: 'Boxing & MMA',
        icon: 'medal',
        subcategories: ['Gloves', 'Hand Wraps', 'Punching Bags', 'Protective Gear'],
      },
    ],
  },
  {
    slug: 'nutrition',
    name: 'Nutrition',
    icon: 'heart',
    description: 'Protein, energy and everyday food for training days.',
    shelves: [
      {
        slug: 'protein-supplements',
        name: 'Protein & Supplements',
        icon: 'dumbbell',
        subcategories: ['Whey Protein', 'Plant Protein', 'Mass Gainers', 'Creatine'],
      },
      {
        slug: 'energy-hydration',
        name: 'Energy & Hydration',
        icon: 'bottle',
        subcategories: ['Protein Bars', 'Energy Bars', 'Electrolytes', 'Energy Gels'],
      },
      {
        slug: 'healthy-food',
        name: 'Healthy Food',
        icon: 'heart',
        subcategories: ['Peanut Butter', 'Oats & Muesli', 'Dry Fruits & Seeds'],
      },
    ],
  },
  {
    slug: 'tech',
    name: 'Tech & Wearables',
    icon: 'watch',
    description: 'Watches, bands and the gadgets that count and coach.',
    shelves: [
      {
        slug: 'wearables',
        name: 'Smart Wearables',
        icon: 'watch',
        subcategories: ['Smart Watches', 'Fitness Bands', 'Heart Rate Monitors'],
      },
      {
        slug: 'sports-audio',
        name: 'Sports Audio',
        icon: 'headphones',
        subcategories: ['Wireless Earbuds', 'Neckbands', 'Open-ear Headphones'],
      },
      {
        slug: 'smart-fitness',
        name: 'Smart Fitness',
        icon: 'heart',
        subcategories: ['Smart Scales', 'Massage Guns', 'Phone Holders & Armbands'],
      },
    ],
  },
];
