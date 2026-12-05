/**
 * A screen laid out by the server: an ordered list of parts, each switched
 * on or off and maybe given a heading (Home, RULES P23; the product page,
 * RULES R21).
 */
export type SectionRow = { id: string; enabled: boolean; title: string | null };

/**
 * The stored list, brought up to date with the parts this server knows.
 *
 * A list the operator saved last month does not name a part added since,
 * and leaving that part off would make every new feature invisible until
 * somebody happened to open the panel page. So a missing part is put where
 * the shipped list puts it — after the nearest part that comes before it
 * there and is in the saved list — switched on or off as shipped. A part no
 * build draws, or one named twice, is dropped.
 */
export function normaliseSections<Row extends SectionRow>(stored: readonly Row[], shipped: readonly Row[], ids: readonly string[]): Row[] {
  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const row of stored) {
    if (!ids.includes(row.id) || seen.has(row.id)) continue;
    seen.add(row.id);
    rows.push(row);
  }
  for (const [index, row] of shipped.entries()) {
    if (seen.has(row.id)) continue;
    const before = shipped
      .slice(0, index)
      .map(entry => entry.id)
      .reverse()
      .find(id => seen.has(id));
    const at = before === undefined ? 0 : rows.findIndex(entry => entry.id === before) + 1;
    rows.splice(at, 0, { ...row });
    seen.add(row.id);
  }
  return rows;
}

/** The heading a titled part is drawn under: the operator's, else the shipped one; none on an untitled part. */
export function sectionTitle(row: SectionRow, shipped: readonly SectionRow[], titled: readonly string[]): string | null {
  if (!titled.includes(row.id)) return null;
  const own = row.title?.trim();
  if (own) return own;
  return shipped.find(entry => entry.id === row.id)?.title ?? null;
}
