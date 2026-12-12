/**
 * Who a picture is by, and the licence it may be shown under, read from the
 * file itself (RULES R18, D-142).
 *
 * A photo shared under Creative Commons may be shown only with its credit,
 * and a credit kept anywhere but the picture drifts from it: the photo gets
 * replaced with one of our own and its line stays on the credits page, or a
 * credited one goes up and nobody writes its line. So the credit travels
 * inside the file, as the XMP block photo tools and Creative Commons itself
 * use — `dc:title`, `dc:creator`, `dc:rights`, `cc:license`,
 * `cc:attributionName`, `cc:attributionURL`, `xmpRights:WebStatement` — and
 * the library reads it when the file lands. A replacement is read the same
 * way, so a phone photo put behind the same name carries no credit and the
 * line goes by itself.
 *
 * Only an open licence counts. A photo editor's own copyright notice
 * ("© Sachin") is not a credit anyone is owed on our site, so a block whose
 * rights are not Creative Commons or public domain is not one.
 *
 * Read from the first bytes the upload check already fetched: the block sits
 * at the front of a JPEG, ahead of the pixels. Never throws — a picture whose
 * block cannot be read is simply a picture without a credit.
 */

export interface ImageCredit {
  /** The photo's own title where it has one. */
  title: string | null;
  /** Who to name. Null for a public-domain photo whose author is unknown. */
  author: string | null;
  /** The licence's short name: `CC BY-SA 4.0`, `CC0 1.0`, `Public domain`. */
  licence: string;
  licenceUrl: string | null;
  /** The page the photo was taken from. */
  sourceUrl: string | null;
}

const MAX = { title: 200, author: 160, licence: 60, url: 500 };

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(raw: string): string {
  return raw
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name: string) => {
      if (name[0] === '#') {
        const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
      }
      return ENTITIES[name.toLowerCase()] ?? whole;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

const escape = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A property's value, written any of the ways XMP allows: as an attribute
 * of the description, as an element holding text, as an element pointing
 * at a resource, or as a list (`rdf:Alt`, `rdf:Seq`, `rdf:Bag`) whose first
 * item is taken.
 */
function property(xmp: string, name: string): string | null {
  const n = escape(name);
  const attribute = new RegExp(`\\s${n}\\s*=\\s*"([^"]*)"`, 'i').exec(xmp) ?? new RegExp(`\\s${n}\\s*=\\s*'([^']*)'`, 'i').exec(xmp);
  if (attribute && attribute[1].trim()) return decode(attribute[1]);

  const element = new RegExp(`<${n}(\\s[^>]*)?(/>|>([\\s\\S]*?)</${n}\\s*>)`, 'i').exec(xmp);
  if (!element) return null;
  const resource = /rdf:resource\s*=\s*"([^"]*)"/i.exec(element[1] ?? '');
  if (resource && resource[1].trim()) return decode(resource[1]);
  const inner = element[3] ?? '';
  const item = /<rdf:li(\s[^>]*)?>([\s\S]*?)<\/rdf:li\s*>/i.exec(inner);
  const value = decode((item ? item[2] : inner).replace(/<[^>]*>/g, ''));
  return value || null;
}

const clip = (value: string | null, max: number) => (value ? value.slice(0, max) : null);

function webAddress(value: string | null): string | null {
  if (!value || value.length > MAX.url) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** `https://creativecommons.org/licenses/by-sa/4.0/` → `CC BY-SA 4.0`. */
function licenceFromUrl(url: string): string | null {
  const parsed = /creativecommons\.org\/(licenses|publicdomain)\/([a-z-]+)\/([0-9.]+)?/i.exec(url);
  if (!parsed) return null;
  if (parsed[1].toLowerCase() === 'publicdomain') return parsed[2].toLowerCase() === 'zero' ? `CC0${parsed[3] ? ` ${parsed[3]}` : ''}` : 'Public domain';
  return `CC ${parsed[2].toUpperCase()}${parsed[3] ? ` ${parsed[3]}` : ''}`;
}

const OPEN_LICENCE = /^(cc[\s-]|cc0|creative commons|public domain|pdm\b)/i;

export function imageCredit(start: Buffer): ImageCredit | null {
  try {
    const text = start.toString('latin1');
    const from = text.indexOf('<x:xmpmeta');
    if (from < 0) return null;
    const to = text.indexOf('</x:xmpmeta>', from);
    if (to < 0) return null;
    // The block is UTF-8 inside a binary file: cut it out, then decode it.
    const xmp = start.subarray(from, to + '</x:xmpmeta>'.length).toString('utf8');

    const licenceUrl = webAddress(property(xmp, 'cc:license'));
    const rights = property(xmp, 'dc:rights');
    const named = rights && OPEN_LICENCE.test(rights) ? rights : null;
    const licence = named ?? (licenceUrl ? licenceFromUrl(licenceUrl) : null);
    if (!licence) return null;

    return {
      title: clip(property(xmp, 'dc:title'), MAX.title),
      author: clip(property(xmp, 'cc:attributionName') ?? property(xmp, 'dc:creator'), MAX.author),
      licence: licence.slice(0, MAX.licence),
      licenceUrl,
      sourceUrl: webAddress(property(xmp, 'cc:attributionURL') ?? property(xmp, 'xmpRights:WebStatement')),
    };
  } catch {
    return null;
  }
}

/** Whether two credits say the same thing — a replacement that changes nothing needs no website refresh. */
export function sameCredit(a: ImageCredit | null | undefined, b: ImageCredit | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return (
    a.title === b.title && a.author === b.author && a.licence === b.licence && a.licenceUrl === b.licenceUrl && a.sourceUrl === b.sourceUrl
  );
}
