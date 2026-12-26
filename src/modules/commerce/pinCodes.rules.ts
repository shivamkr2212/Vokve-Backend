/**
 * From a post office to the city on a parcel (RULES R4, D-159).
 *
 * India Post knows a post office's district, not its city, and an address
 * needs the city: Noida's district is Gautam Buddha Nagar, and nobody
 * writes that on a parcel. So the big cities whose district is called
 * something else are named by their PINs (`CITIES`), and districts under an
 * old or misspelt name are put right (`DISTRICTS`). Everywhere else the
 * district stands for the city, and the member can type over it.
 *
 * Used on India Post's live answer and, by `pins:build`, on the table
 * behind it, so the two name a place alike.
 */

export interface PostOffice {
  district: string;
  state: string;
}

/** Cities whose district has another name or that run over several: first PIN, last PIN, city. */
const CITIES: [number, number, string][] = [
  [110001, 110199, 'New Delhi'],
  [140308, 140308, 'Mohali'],
  [160055, 160071, 'Mohali'],
  [160103, 160103, 'Mohali'],
  [201301, 201305, 'Noida'],
  [201306, 201306, 'Greater Noida'],
  [201307, 201309, 'Noida'],
  [201310, 201312, 'Greater Noida'],
  [201313, 201313, 'Noida'],
  [201314, 201315, 'Greater Noida'],
  [201316, 201317, 'Noida'],
  [201318, 201318, 'Greater Noida'],
  [400614, 400614, 'Navi Mumbai'],
  [400701, 400701, 'Navi Mumbai'],
  [400703, 400703, 'Navi Mumbai'],
  [400705, 400706, 'Navi Mumbai'],
  [400708, 400710, 'Navi Mumbai'],
  [403001, 403006, 'Panaji'],
  [410210, 410210, 'Navi Mumbai'],
  [410218, 410218, 'Navi Mumbai'],
  [490001, 490026, 'Bhilai'],
  [500001, 500120, 'Hyderabad'],
  [517501, 517507, 'Tirupati'],
  [520001, 520015, 'Vijayawada'],
  [560001, 560500, 'Bengaluru'],
  [575001, 575030, 'Mangaluru'],
  [580020, 580032, 'Hubballi'],
  [600001, 600132, 'Chennai'],
  [682001, 682051, 'Kochi'],
  [700001, 700163, 'Kolkata'],
  [713201, 713217, 'Durgapur'],
  [713301, 713305, 'Asansol'],
  [734001, 734015, 'Siliguri'],
  [737101, 737103, 'Gangtok'],
  [744101, 744112, 'Port Blair'],
  [751001, 751031, 'Bhubaneswar'],
  [769001, 769016, 'Rourkela'],
  [781001, 781040, 'Guwahati'],
  [831001, 831021, 'Jamshedpur'],
];

/** Districts as they are written today. Looked up after a "(MH)" or "(HP)" has been taken off. */
const DISTRICTS: Record<string, string> = {
  'Ahmed Nagar': 'Ahmednagar',
  Allahabad: 'Prayagraj',
  Ananthapur: 'Anantapur',
  'Ashok Nagar': 'Ashoknagar',
  'Bangalore Rural': 'Bengaluru Rural',
  Burdwan: 'Bardhaman',
  Cuddapah: 'Kadapa',
  Darjiling: 'Darjeeling',
  'East Nimar': 'Khandwa',
  Faizabad: 'Ayodhya',
  'Gandhi Nagar': 'Gandhinagar',
  Giridh: 'Giridih',
  Gurgaon: 'Gurugram',
  'Janjgir-champa': 'Janjgir Champa',
  Jaribam: 'Jiribam',
  Jhujhunu: 'Jhunjhunu',
  'Jyotiba Phule Nagar': 'Amroha',
  'K.V.Rangareddy': 'Rangareddy',
  'Kanpur Nagar': 'Kanpur',
  'Karim Nagar': 'Karimnagar',
  Keonjhargarh: 'Kendujhar',
  Kheri: 'Lakhimpur Kheri',
  'Lahul & Spiti': 'Lahaul and Spiti',
  'Mahabub Nagar': 'Mahabubnagar',
  Medinipur: 'West Midnapore',
  MORBI: 'Morbi',
  Pondicherry: 'Puducherry',
  Ropar: 'Rupnagar',
  'Sant Ravidas Nagar': 'Bhadohi',
  'Seraikela-kharsawan': 'Seraikela Kharsawan',
  'Surendra Nagar': 'Surendranagar',
  TIRUPPUR: 'Tiruppur',
  Tuticorin: 'Thoothukudi',
  'West Nimar': 'Khargone',
  'Yamuna Nagar': 'Yamunanagar',
};

/** Ladakh has been its own union territory since 2019; India Post still has it in Jammu & Kashmir. */
const LADAKH = new Set(['Leh', 'Kargil']);

const STATES: Record<string, string> = {
  'Andaman & Nicobar': 'Andaman and Nicobar Islands',
  Chattisgarh: 'Chhattisgarh',
  // One union territory since 2020.
  'Dadra & Nagar Haveli': 'Dadra and Nagar Haveli and Daman and Diu',
  'Daman & Diu': 'Dadra and Nagar Haveli and Daman and Diu',
  Orissa: 'Odisha',
  Pondicherry: 'Puducherry',
  Uttaranchal: 'Uttarakhand',
};

function stateOf(state: string, district: string): string {
  if (LADAKH.has(district)) return 'Ladakh';
  return (STATES[state] ?? state).replaceAll('&', 'and');
}

function cityOf(state: string, rawDistrict: string, pin: number): string {
  const city = CITIES.find(([from, to]) => pin >= from && pin <= to);
  if (city) return city[2];
  // Raigad and Chhattisgarh's Raigarh are two places; only the state or a suffix tells them apart.
  if (state === 'Maharashtra' && rawDistrict.startsWith('Raigarh')) return 'Raigad';
  const district = rawDistrict.replace(/\s*\([^)]*\)$/, '');
  return (DISTRICTS[district] ?? district).replace(/&|\bAnd\b/g, 'and');
}

/**
 * The place a PIN is in. One can run over a border: it goes to the place
 * most of its post offices are in. Null with no post offices to go by.
 */
export function placeFrom(pin: number, offices: PostOffice[]): { city: string; state: string } | null {
  const votes = new Map<string, number>();
  for (const { state, district } of offices) {
    const place = `${stateOf(state, district)}|${cityOf(state, district, pin)}`;
    votes.set(place, (votes.get(place) ?? 0) + 1);
  }
  const winner = [...votes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  if (!winner) return null;
  const [state, city] = winner[0].split('|') as [string, string];
  return { city, state };
}
