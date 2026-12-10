import { Errors } from './errors.js';

/**
 * The rude-word check on what members write for each other to read (D-140,
 * RULES R15): a review's title and words, and a question about a product.
 * App Review asks every app with user-generated content for a way to filter
 * objectionable material before it is posted (guideline 1.2). Reporting
 * covers whatever gets past it.
 *
 * Words, not substrings. A substring list refuses "class", "Scunthorpe" and
 * "gandi" (dirty), which an Indian shopper writes about a product every day.
 * A whole word is compared after the usual dodges are undone:
 *   - upper case;
 *   - digits and symbols standing in for letters (`f*ck`, `sh1t`, `@ss`);
 *   - letters stretched three times or more (`fuuuck`);
 *   - letters spaced or dotted apart (`f u c k`, `f.u.c.k`).
 * A few roots also match as the start of a word, so every ending is caught
 * (`fucking`, `bhenchodo`). A root is only used where no ordinary word
 * starts the same way.
 *
 * English, Hinglish and Devanagari. Words that are rude in one sense and
 * ordinary in another are left out on purpose, because the panel can still
 * take a review down: `chod` (also "leave", romanised from छोड़), `choot`
 * and `chut` (also छूट, a discount), `gand` (also "smell"), `mc` (also a
 * period, in a health app), `bc` (also "because"), `prick` (a finger-prick
 * test), `rape` (rapeseed oil), `kutta`, `saala`, `kamine`, `tatti`.
 */

/** Whole words, as written after `normalise`. */
const WORDS = [
  // English
  'fck', 'fuk', 'fuq', 'fcuk', 'fuck', 'sht', 'shit', 'shite', 'bullshit', 'btch', 'bitch', 'bitches', 'bastard',
  'bastards', 'asshole', 'assholes', 'arsehole', 'dick', 'dickhead', 'cunt', 'cunts', 'whore', 'whores', 'slut',
  'sluts', 'pussy', 'wanker', 'twat', 'nigger', 'niggers', 'nigga', 'niggas', 'faggot', 'faggots', 'retard', 'retards',
  'rapist', 'porn', 'stfu', 'wtf',
  // Hinglish
  'bsdk', 'bkl', 'mkc', 'chutiya', 'chutiye', 'chutia', 'chootiya', 'chutiyapa', 'gandu', 'gaandu', 'gaand', 'bhosdi',
  'bhosdike', 'bhosadike', 'bhosdika', 'bhosda', 'bhosri', 'bhosrike', 'lund', 'lauda', 'lawda', 'lavda', 'laude',
  'lodu', 'randi', 'randwa', 'raand', 'harami', 'haramkhor', 'jhaat', 'jhaant', 'jhatu', 'chudai', 'chodu', 'tatte',
  // Devanagari
  'मादरचोद', 'मादरचोत', 'बहनचोद', 'बहनचोत', 'भेनचोद', 'भैनचोद', 'चूतिया', 'चुतिया', 'चूतिये', 'चुतिये', 'चूत',
  'गांडू', 'गाण्डू', 'गांड', 'गाँड', 'भोसड़ी', 'भोसडी', 'भोसड़ीके', 'भोसडीके', 'भोसड़ा', 'लौड़ा', 'लौडा', 'लोडा',
  'लंड', 'लण्ड', 'रंडी', 'रण्डी', 'हरामी', 'हरामज़ादा', 'हरामजादा', 'हरामखोर', 'झांट', 'झाट', 'चुदाई',
];

/** Roots that also match as the start of a longer word. */
const ROOTS = [
  'fuck', 'fck', 'fcuk', 'shit', 'sht', 'motherfuck', 'mothafuck', 'madarchod', 'maderchod', 'madharchod', 'maadarchod', 'behenchod', 'bhenchod',
  'benchod', 'bhanchod', 'bhencho', 'behencho', 'chutiy', 'bhosdi', 'bhosad', 'haramzad', 'haraamzad', 'randibaaz',
  'nigger', 'faggot', 'मादरचो', 'बहनचो', 'भेनचो', 'हरामज',
];

/** Digits and symbols standing in for letters. `*` and `.` inside a word are dropped. */
const STAND_INS: Record<string, string> = {
  '0': 'o', '1': 'i', '!': 'i', '|': 'i', '3': 'e', '4': 'a', '@': 'a', '5': 's', '$': 's', '7': 't', '8': 'b',
};

/** Lower case, stand-ins undone, invisible characters dropped. */
function normalise(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u200b-\u200d\ufeff\u00ad]/g, '')
    .replace(/[0134578@$!|]/g, char => STAND_INS[char] ?? char);
}

const WORD_SET = new Set(WORDS);

/**
 * The spellings a word is checked as: itself, and with a letter stretched
 * three times or more cut back to one and to two (`fuuuck` → `fuck`,
 * `gaaaand` → `gaand`). A doubled letter is left alone, because squeezing
 * it turns `gaand` into `gand` (smell) and `jhaat` into `jhat` (quickly).
 */
function spellings(word: string): string[] {
  if (!/(.)\1\1/u.test(word)) return [word];
  return [word, word.replace(/(.)\1{2,}/gu, '$1'), word.replace(/(.)\1{2,}/gu, '$1$1')];
}

function isRude(word: string): boolean {
  return spellings(word).some(spelling => WORD_SET.has(spelling) || ROOTS.some(root => spelling.startsWith(root)));
}

/**
 * The words of a text, after the dodges are undone. A run of single letters
 * (`f u c k`, `f.u.c.k`) is also read as one word.
 */
function wordsOf(text: string): string[] {
  const tokens = normalise(text)
    .split(/[^\p{L}\p{M}*.]+/u)
    .map(token => token.replace(/[*.]/g, ''))
    .filter(Boolean);
  const words = [...tokens];
  let run = '';
  for (const token of [...tokens, '']) {
    if ([...token].length === 1) {
      run += token;
      continue;
    }
    if ([...run].length > 1) words.push(run);
    run = '';
  }
  return words;
}

/** Whether a text holds a word on the list. */
export function hasRudeWords(text: string | null | undefined): boolean {
  if (!text) return false;
  return wordsOf(text).some(isRude);
}

export const RUDE_WORDS_MESSAGE = 'Please take out the rude words. Everyone shopping can read this.';

/**
 * Refuses a write whose text holds a rude word, as a 422 on the field that
 * does, the way any other check on the same form answers.
 */
export function assertNoRudeWords(fields: Record<string, string | null | undefined>): void {
  const flagged = Object.entries(fields).filter(([, value]) => hasRudeWords(value));
  if (flagged.length === 0) return;
  throw Errors.validation(Object.fromEntries(flagged.map(([field]) => [field, RUDE_WORDS_MESSAGE])));
}
