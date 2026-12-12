import { describe, expect, it } from 'vitest';
import { imageCredit, sameCredit } from '../src/lib/imageCredit.js';

/**
 * A picture's credit, read from the XMP block inside the file (D-142). The
 * block is written by photo tools in several equivalent spellings, so each
 * is read; and only an open licence makes a credit — an editor's own
 * copyright line does not.
 */

const SOI = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x10, 0x00]);
const jpegWith = (xmp: string) =>
  Buffer.concat([SOI, Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'), Buffer.from(xmp, 'utf8'), Buffer.from([0xff, 0xdb])]);

const block = (description: string, attributes = '') => `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:cc="http://creativecommons.org/ns#"
 xmlns:xmpRights="http://ns.adobe.com/xap/1.0/rights/"${attributes}>${description}</rdf:Description></rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>`;

describe('reading a picture’s credit from its file', () => {
  it('reads the title, author, licence and both links, entities and all', () => {
    const credit = imageCredit(
      jpegWith(
        block(`
  <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Dal &amp; rice — “home” style</rdf:li></rdf:Alt></dc:title>
  <dc:creator><rdf:Seq><rdf:li>Someone Else</rdf:li></rdf:Seq></dc:creator>
  <dc:rights><rdf:Alt><rdf:li xml:lang="x-default">CC BY-SA 4.0</rdf:li></rdf:Alt></dc:rights>
  <cc:license rdf:resource="https://creativecommons.org/licenses/by-sa/4.0/"/>
  <cc:attributionName>Asha Rao</cc:attributionName>
  <cc:attributionURL rdf:resource="https://commons.wikimedia.org/wiki/File:Dal.jpg"/>`),
      ),
    );
    expect(credit).toEqual({
      title: 'Dal & rice — “home” style',
      author: 'Asha Rao',
      licence: 'CC BY-SA 4.0',
      licenceUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
      sourceUrl: 'https://commons.wikimedia.org/wiki/File:Dal.jpg',
    });
  });

  it('reads the attribute spelling, the creator when no attribution name, and the source from the web statement', () => {
    const credit = imageCredit(
      jpegWith(
        block(
          '<dc:creator><rdf:Seq><rdf:li>Ravi</rdf:li></rdf:Seq></dc:creator>',
          ' xmpRights:WebStatement="https://www.flickr.com/photos/1/2" cc:license="https://creativecommons.org/licenses/by/2.0/"',
        ),
      ),
    );
    expect(credit).toEqual({
      title: null,
      author: 'Ravi',
      licence: 'CC BY 2.0',
      licenceUrl: 'https://creativecommons.org/licenses/by/2.0/',
      sourceUrl: 'https://www.flickr.com/photos/1/2',
    });
  });

  it('names a public-domain photo without an author', () => {
    const credit = imageCredit(jpegWith(block('<dc:rights><rdf:Alt><rdf:li>Public domain</rdf:li></rdf:Alt></dc:rights>')));
    expect(credit).toMatchObject({ author: null, licence: 'Public domain', licenceUrl: null });
    expect(imageCredit(jpegWith(block('<cc:license rdf:resource="https://creativecommons.org/publicdomain/zero/1.0/"/>')))).toMatchObject({
      licence: 'CC0 1.0',
    });
  });

  it('is no credit for an editor’s own copyright, a block without a licence, or no block at all', () => {
    expect(
      imageCredit(
        jpegWith(block('<dc:creator><rdf:Seq><rdf:li>Sachin</rdf:li></rdf:Seq></dc:creator><dc:rights><rdf:Alt><rdf:li>© 2026 Sachin</rdf:li></rdf:Alt></dc:rights>')),
      ),
    ).toBeNull();
    expect(imageCredit(jpegWith(block('<dc:title><rdf:Alt><rdf:li>Lunch</rdf:li></rdf:Alt></dc:title>')))).toBeNull();
    expect(imageCredit(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))).toBeNull();
    expect(imageCredit(jpegWith('<x:xmpmeta never closed'))).toBeNull();
  });

  it('drops links that are not web addresses', () => {
    const credit = imageCredit(
      jpegWith(block('<dc:rights><rdf:Alt><rdf:li>CC BY 4.0</rdf:li></rdf:Alt></dc:rights><cc:attributionURL rdf:resource="javascript:alert(1)"/>')),
    );
    expect(credit).toMatchObject({ licence: 'CC BY 4.0', sourceUrl: null });
  });

  it('compares two credits field by field', () => {
    const a = { title: null, author: 'A', licence: 'CC BY 4.0', licenceUrl: null, sourceUrl: null };
    expect(sameCredit(a, { ...a })).toBe(true);
    expect(sameCredit(a, { ...a, author: 'B' })).toBe(false);
    expect(sameCredit(null, undefined)).toBe(true);
    expect(sameCredit(a, null)).toBe(false);
  });
});
