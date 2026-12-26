import { env } from '../config/env.js';
import { Breaker, serverFailed } from './breaker.js';

/**
 * WhatsApp through Meta's own Cloud API, for the team's order messages
 * (RULES R30). Separate from `whatsapp.ts`, the member's order updates:
 * those are free text, which WhatsApp does not deliver outside a day of the
 * member's own message, so they stay off until each has a template.
 *
 * A message a business starts must be a *template* Meta has approved, with
 * blanks we fill in. The blanks are one line each: Meta refuses a line
 * break or a run of spaces inside one.
 */

const API = 'https://graph.facebook.com/v27.0';
const TIMEOUT_MS = 10_000;

const graph = new Breaker('whatsapp');

export class WhatsAppError extends Error {
  constructor(readonly status: number, readonly code: number | null, message: string) {
    super(message);
    this.name = 'WhatsAppError';
  }

  /**
   * About this number and nothing else: it is not on WhatsApp, it is our
   * own, or a test account has not been told about it.
   */
  get numberRefused(): boolean {
    return this.code !== null && [131021, 131026, 131030].includes(this.code);
  }
}

export function isWhatsAppCloudConfigured(): boolean {
  return Boolean(env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID);
}

/**
 * Sends one template message. Taken is not delivered: Meta says later, to a
 * webhook we do not have, when a number turns out not to be on WhatsApp.
 */
export async function sendWhatsAppTemplate(to: string, template: { name: string; language: string }, blanks: string[]): Promise<void> {
  if (!isWhatsAppCloudConfigured()) throw new WhatsAppError(0, null, 'WhatsApp is not set up on the server');
  const response = await graph.run(
    async () => {
      try {
        return await fetch(`${API}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: to.replace(/^\+/, ''),
            type: 'template',
            template: {
              name: template.name,
              language: { code: template.language },
              components: [{ type: 'body', parameters: blanks.map(text => ({ type: 'text', text })) }],
            },
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch {
        throw new WhatsAppError(0, null, 'WhatsApp did not answer');
      }
    },
    serverFailed,
  );
  if (response.ok) return;
  const body = (await response.json().catch(() => null)) as { error?: { code?: number; message?: string; error_data?: { details?: string } } } | null;
  const error = body?.error;
  throw new WhatsAppError(response.status, error?.code ?? null, error?.error_data?.details ?? error?.message ?? `WhatsApp answered ${response.status}`);
}
