import type { z } from 'zod';
import type { siteBannersEditSchema, siteFestiveEditSchema } from '../../../contracts/site.js';

/**
 * The festive calendar as it ships (RULES P22): the festivals of the coming
 * year, each with the days its look shows, India time. Holi, Eid and Diwali
 * follow the moon, so their dates are the expected ones (DoPT and panchang
 * calendars, checked 2026-12-01) and should be checked on the panel nearer
 * the day — Eid in particular moves with the moon sighting.
 */
export const DEFAULT_FESTIVE: z.input<typeof siteFestiveEditSchema> = {
  on: true,
  showNow: null,
  strength: 'gentle',
  where: 'everywhere',
  calendar: [
    { festival: 'christmas', from: '2026-12-20', to: '2026-12-26', greeting: 'Merry Christmas — walk somewhere bright today', link: null, show: true },
    { festival: 'newyear', from: '2026-12-31', to: '2027-01-02', greeting: 'Happy New Year! Start 2027 one step at a time', link: null, show: true },
    { festival: 'republic', from: '2027-01-24', to: '2027-01-26', greeting: 'Happy Republic Day', link: null, show: true },
    { festival: 'eid', from: '2027-03-09', to: '2027-03-11', greeting: 'Eid Mubarak from all of us at VOKVE', link: null, show: true },
    { festival: 'holi', from: '2027-03-20', to: '2027-03-23', greeting: 'Happy Holi! Walk in colour today', link: null, show: true },
    { festival: 'eid', from: '2027-05-15', to: '2027-05-17', greeting: 'Eid al-Adha Mubarak', link: null, show: true },
    { festival: 'independence', from: '2027-08-13', to: '2027-08-15', greeting: 'Happy Independence Day', link: null, show: true },
    { festival: 'diwali', from: '2027-10-27', to: '2027-10-31', greeting: 'Happy Diwali! May every step bring light', link: null, show: true },
    { festival: 'christmas', from: '2027-12-20', to: '2027-12-26', greeting: 'Merry Christmas', link: null, show: true },
    { festival: 'newyear', from: '2027-12-31', to: '2028-01-02', greeting: 'Happy New Year 2028', link: null, show: true },
  ],
};

/**
 * The banners as they ship: the launch strip on, and two examples switched
 * off to copy from — a home card and a festival popup.
 */
export const DEFAULT_BANNERS: z.input<typeof siteBannersEditSchema> = {
  banners: [
    {
      id: 'app-coming-soon',
      show: true,
      placement: 'bar',
      style: 'dark',
      badge: 'Coming soon',
      title: 'The VOKVE app is almost here — be the first to know',
      text: null,
      link: { label: 'Join the waitlist', href: '/coming-soon#waitlist' },
      image: null,
      icon: 'rocket',
      countdownTo: null,
      from: null,
      to: null,
      festival: null,
      dismissible: true,
      homeOnly: false,
      delaySeconds: 4,
    },
    {
      id: 'launch-week',
      show: false,
      placement: 'home',
      style: 'soft',
      badge: 'Launch week',
      title: 'Double coins on every verified day of launch week',
      text: 'Walk with us from day one and every verified day pays twice.',
      link: { label: 'See how coins work', href: '/#how-it-works' },
      image: null,
      icon: 'coins',
      countdownTo: null,
      from: null,
      to: null,
      festival: null,
      dismissible: false,
      homeOnly: true,
      delaySeconds: 4,
    },
    {
      id: 'diwali-walk',
      show: false,
      placement: 'popup',
      style: 'festive',
      badge: 'Diwali',
      title: 'Light up your Diwali walk',
      text: 'An evening walk after the puja counts like any other — and keeps your streak lit.',
      link: { label: 'See the challenges', href: '/#challenges' },
      image: null,
      icon: 'sparkles',
      countdownTo: null,
      from: null,
      to: null,
      festival: 'diwali',
      dismissible: true,
      homeOnly: false,
      delaySeconds: 5,
    },
  ],
  words: { days: 'days', hours: 'hrs', minutes: 'min', seconds: 'sec', close: 'Close' },
};
