import type { z } from 'zod';
import type { photoCreditsEditSchema } from '../../../contracts/site.js';

/**
 * The Photo credits page's words as they ship (RULES P22, D-142). The list
 * under them is not here: it is read from the image library, where every
 * credited picture carries its credit in its own file.
 */
export const DEFAULT_PHOTO_CREDITS: z.input<typeof photoCreditsEditSchema> = {
  seo: {
    title: 'Photo credits',
    description: 'The photographers whose food and product photos appear in the VOKVE app, and the open licences we use them under.',
  },
  hero: {
    eyebrow: 'Credits',
    title: 'Photo credits',
    subtitle: 'Some photos in the VOKVE app were taken by other people and shared under open licences. Thank you to each of them.',
  },
  intro:
    'Each photo below was cropped to a square and resized for the app. Open a line to see the original photo, and its licence for the terms it is shared under.',
  empty: 'Every photo in the app right now is our own.',
};
