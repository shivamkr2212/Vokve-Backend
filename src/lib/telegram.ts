import { env } from '../config/env.js';
import { logger } from './logger.js';

/**
 * Messages from our Telegram bot to the chats the panel chose (RULES R30).
 * The alarms have their own, simpler way out (`alerts.ts`): one chat, and
 * nothing to do when it fails.
 *
 * A bot cannot write to somebody first, nor to a phone number: they press
 * Start in it, or add it to their group, and that is what gives us a chat
 * to write to.
 */

const TIMEOUT_MS = 5_000;

export class TelegramError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The group's new id, when it has become a supergroup. */
    readonly movedTo: string | null = null,
  ) {
    super(message);
    this.name = 'TelegramError';
  }

  /** This chat will not take messages, whoever sends the next one: the bot was blocked or removed, or it does not exist. */
  get chatRefused(): boolean {
    return this.status === 403 || (this.status === 400 && /chat not found|peer_id_invalid|user is deactivated/i.test(this.message));
  }
}

export function isTelegramBotConfigured(): boolean {
  return Boolean(env.OPS_TELEGRAM_BOT_TOKEN);
}

/** The address is never logged or thrown: it carries the bot's token. */
async function call<T>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
  if (!env.OPS_TELEGRAM_BOT_TOKEN) throw new TelegramError(0, 'No Telegram bot is set up on the server');
  let response: Response;
  try {
    response = await fetch(`https://api.telegram.org/bot${env.OPS_TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new TelegramError(0, 'Telegram did not answer');
  }
  const body = (await response.json().catch(() => null)) as
    | { ok?: boolean; result?: T; description?: string; parameters?: { migrate_to_chat_id?: number } }
    | null;
  if (response.ok && body?.ok !== false) return body?.result as T;
  const moved = body?.parameters?.migrate_to_chat_id;
  throw new TelegramError(response.status, body?.description ?? `Telegram answered ${response.status}`, moved ? String(moved) : null);
}

/** Plain text, no `parse_mode`: a stray `_` in a name must not get the message refused. */
export async function sendTelegramMessage(chatId: string, text: string): Promise<void> {
  await call('sendMessage', { chat_id: chatId, text, disable_web_page_preview: true });
}

let bot: { token: string; username: string } | null = null;

/** The bot's @username, for the link people press Start from; null when Telegram cannot say. */
export async function telegramBotUsername(): Promise<string | null> {
  const token = env.OPS_TELEGRAM_BOT_TOKEN;
  if (!token) return null;
  if (bot?.token === token) return bot.username;
  try {
    const { username } = await call<{ username: string }>('getMe');
    bot = { token, username };
    return username;
  } catch (err) {
    logger.warn({ reason: err instanceof Error ? err.message : String(err) }, 'telegram.get_me_failed');
    return null;
  }
}

export interface TelegramChat {
  id: string;
  /** A person's name, or a group's title. */
  name: string;
  kind: 'person' | 'group';
  /** `@name`, where they have one. */
  username: string | null;
}

interface RawChat { id: number; type: string; title?: string; first_name?: string; last_name?: string; username?: string }
interface RawUpdate { message?: { chat: RawChat }; channel_post?: { chat: RawChat }; my_chat_member?: { chat: RawChat; new_chat_member?: { status?: string } } }

/**
 * Who has written to the bot, or added it to a group, in the last day —
 * which is as long as Telegram keeps it. Newest first. Throws a
 * `TelegramError`: 409 means another program reads this bot's messages.
 */
export async function recentTelegramChats(): Promise<TelegramChat[]> {
  const updates = await call<RawUpdate[]>('getUpdates', { offset: -100, limit: 100, timeout: 0 });
  const chats = new Map<string, TelegramChat>();
  const gone = new Set<string>();
  for (const update of [...updates].reverse()) {
    const chat = update.message?.chat ?? update.channel_post?.chat ?? update.my_chat_member?.chat;
    if (!chat) continue;
    const id = String(chat.id);
    if (chats.has(id) || gone.has(id)) continue;
    const status = update.my_chat_member?.new_chat_member?.status;
    // The newest word on this chat is that the bot was blocked or removed.
    if (status === 'kicked' || status === 'left') {
      gone.add(id);
      continue;
    }
    chats.set(id, {
      id,
      name: chat.title ?? ([chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || id),
      kind: chat.type === 'private' ? 'person' : 'group',
      username: chat.username ? `@${chat.username}` : null,
    });
  }
  return [...chats.values()];
}
