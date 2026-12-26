import { raiseAlert } from './alerts.js';
import { onBreakerOpen } from './breaker.js';
import { logger } from './logger.js';

/** What stops working while each service is down, for whoever reads the alarm. */
const MEANS: Record<string, string> = {
  razorpay: 'Members cannot pay with money. Refunds are still being sent.',
  smtp: 'Sign-up, sign-in and reset codes by email are not going out.',
  order_smtp: 'Order emails, the buyers’ receipts included, are waiting. Sign-in codes go from another account.',
  facebook: 'Nobody can sign in with Facebook.',
  apple: 'Apple sign-ins cannot be revoked when an account is deleted.',
  play_integrity: 'Play Integrity verdicts are recorded as errors.',
  whatsapp: 'New-order messages to the team on WhatsApp are waiting. Telegram and email still go.',
  fcm: 'No push is going out. The in-app feed still works.',
  redis: 'Rate limits are counted per process, and every request checks its device in the database.',
};

let listening = false;

/** Raises an alarm when a breaker opens (RULES D13). Called once at boot by the API and the worker. */
export function alertOnOpenBreakers(): void {
  if (listening) return;
  listening = true;
  onBreakerOpen((service, reason) => {
    void raiseAlert({
      key: `breaker:${service}`,
      severity: 'critical',
      title: `${service} is not answering`,
      lines: [`Last failure: ${reason.slice(0, 300)}`, MEANS[service] ?? 'Calls to it are refused at once until it answers again.'],
      skipEmail: service === 'smtp',
    }).catch(err => logger.warn({ err, service }, 'breaker.alert_failed'));
  });
}
