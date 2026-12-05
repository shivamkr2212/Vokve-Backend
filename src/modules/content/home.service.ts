import { CONFIG_DEFAULTS, type AppConfig } from '../../config/defaults.js';
import { getConfig } from '../../config/remote.js';
import { APP_HOME_SECTION_IDS, APP_HOME_TITLED_SECTIONS, type AppHomeLayout } from '../../contracts/index.js';
import { normaliseSections, sectionTitle } from '../../lib/sections.js';

type Row = AppConfig['home']['sections'][number];

/**
 * The stored list, brought up to date with the blocks this server knows.
 *
 * A list the operator saved last month does not name a block added since,
 * and leaving that block off would make every new feature on Home invisible
 * until somebody happened to open the panel page. So a missing block is put
 * where the shipped list puts it — after the nearest block that comes before
 * it there and is in the saved list — switched on or off as shipped.
 *
 * Exported for the panel's page, which has to show the operator the same
 * list the app is drawing, not the one that happens to be stored.
 */
export function normaliseHomeSections(stored: readonly Row[]): Row[] {
  return normaliseSections(stored, CONFIG_DEFAULTS.home.sections, APP_HOME_SECTION_IDS);
}

/** The heading a titled block is drawn under: the operator's, else the shipped one. */
function titleOf(row: Row): string | null {
  return sectionTitle(row, CONFIG_DEFAULTS.home.sections, APP_HOME_TITLED_SECTIONS);
}

/** What `GET /content/home` answers from a config: the blocks switched on, in order. */
export function homeLayoutOf(config: AppConfig): AppHomeLayout {
  return {
    sections: normaliseHomeSections(config.home.sections)
      .filter(row => row.enabled)
      .map(row => ({ id: row.id, title: titleOf(row) })),
  };
}

/** Home's layout as the operator last left it (RULES P23). */
export async function homeLayout(): Promise<AppHomeLayout> {
  return homeLayoutOf(await getConfig());
}
