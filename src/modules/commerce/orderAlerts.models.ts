import { model, Schema } from 'mongoose';

export const ORDER_ALERT_CHANNELS = ['telegram', 'email', 'whatsapp'] as const;
export type OrderAlertChannel = (typeof ORDER_ALERT_CHANNELS)[number];

/**
 * Who is told of a new order (RULES R30), as the panel's Order alerts page
 * keeps it. Three rows have fixed ids and no address of their own
 * (`SERVER_TELEGRAM`, `SERVER_EMAIL`, `BUYER`): they are written only once
 * somebody switches them or something is sent, and are on until then.
 */
const recipientSchema = new Schema(
  {
    _id: { type: String, required: true },
    channel: { type: String, enum: ORDER_ALERT_CHANNELS, required: true },
    /** A Telegram chat id, an email address, or a number in E.164. */
    address: { type: String, default: null },
    /** Whose it is, as the panel wrote it. */
    name: { type: String, default: '' },
    enabled: { type: Boolean, default: true },
    lastSentAt: { type: Date, default: null },
    /** Why the last message did not go; null once one has. */
    lastError: { type: String, default: null },
    lastErrorAt: { type: Date, default: null },
    addedBy: { type: String, default: null },
  },
  { timestamps: true, collection: 'order_alert_recipients', versionKey: false },
);
recipientSchema.index({ channel: 1, address: 1 }, { unique: true, partialFilterExpression: { address: { $type: 'string' } } });
export const OrderAlertRecipientModel = model('OrderAlertRecipient', recipientSchema);

/**
 * The one mailbox order emails are sent from, when the panel has chosen one
 * (`orderSender.service`). Its password is sealed, and never leaves here.
 */
const senderSchema = new Schema(
  {
    _id: { type: String, required: true },
    /** What people see: `name <address>`. */
    name: { type: String, required: true },
    address: { type: String, required: true },
    username: { type: String, required: true },
    host: { type: String, required: true },
    port: { type: Number, required: true },
    password: { type: String, required: true },
    savedBy: { type: String, default: null },
  },
  { timestamps: true, collection: 'order_mail_sender', versionKey: false },
);
export const OrderSenderModel = model('OrderMailSender', senderSchema);
export const ORDER_SENDER = 'orders';

/** The chat and mailbox the server's own alarms go to, from its environment. */
export const SERVER_TELEGRAM = 'server_telegram';
export const SERVER_EMAIL = 'server_email';
/** The buyer's own receipt, to whatever address their account has. */
export const BUYER = 'buyer_email';
