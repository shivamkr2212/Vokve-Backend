import { escapeHtml } from '../../lib/html.js';
import type { PaymentMethod } from '../../lib/payments.js';

/**
 * An order in full, in words (RULES R30): what was bought, what it came to
 * and how it was paid, who bought it and where it goes. Worked out once,
 * from the order's own snapshot, and drawn four ways — the team's Telegram
 * message, email and WhatsApp template, and the member's email.
 */

export interface SummarisedOrder {
  _id: string;
  number: string;
  placedAt: Date;
  subtotal: number;
  shipping: number;
  total: number;
  coinsUsed: number;
  coinsValue: number;
  payable: number;
  coupon?: { code: string; discount: number } | null;
  inCoins?: { goods: number; discount: number; shipping: number; total: number } | null;
  payment: { method?: string | null; providerPaymentId?: string | null };
  items: { title: string; quantity: number; size?: string | null; color?: string | null; price: number; coinPrice?: number }[];
  addressSnapshot: { name: string; phone: string; line1: string; line2?: string; city: string; state: string; postalCode: string; country?: string };
  delivery?: { instructions?: string; leaveAtDoor?: boolean } | null;
  estimatedDelivery?: { from: Date; to: Date } | null;
}

interface Row { label: string; value: string }

export interface OrderSummary {
  id: string;
  number: string;
  placedAt: string;
  items: { name: string; detail: string; amount: string }[];
  bill: Row[];
  /** What was paid, and with what. Below the bill, because it adds up to its last row. */
  paid: Row[];
  address: string[];
  /** The member's requests and the promised dates. */
  delivery: Row[];
  paymentId: string | null;
}

/** ₹373 or ₹373.50. */
const rupees = (paise: number): string =>
  `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;

const coins = (n: number): string => `${n.toLocaleString('en-IN')} ${n === 1 ? 'coin' : 'coins'}`;

/** One line, whatever was typed: a line break in a name must not start a line of its own. */
const oneLine = (text: string | null | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim();

const METHOD: Partial<Record<PaymentMethod, string>> = { coins_upi: 'UPI', upi: 'UPI', card: 'card', netbanking: 'net banking' };

export function summariseOrder(order: SummarisedOrder, timezone: string): OrderSummary {
  // An order of coins-only goods is priced in coins; the paise behind it are
  // the till's conversion, and nobody was ever shown them (RULES R11).
  const { inCoins } = order;
  const price = inCoins ? coins : rupees;
  const bill = inCoins
    ? { goods: inCoins.goods, off: inCoins.discount, shipping: inCoins.shipping, total: inCoins.total }
    : { goods: order.subtotal, off: order.coupon?.discount ?? 0, shipping: order.shipping, total: order.total };
  const day = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: timezone });
  const a = order.addressSnapshot;

  return {
    id: order._id,
    number: order.number,
    placedAt: new Intl.DateTimeFormat('en-IN', {
      day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: timezone, timeZoneName: 'short',
    }).format(order.placedAt),
    items: order.items.map(item => {
      const each = inCoins ? item.coinPrice ?? 0 : item.price;
      return {
        name: oneLine(item.title),
        detail: [
          item.size ? `Size ${oneLine(item.size)}` : '',
          oneLine(item.color),
          item.quantity > 1 ? `Qty ${item.quantity} × ${price(each)}` : 'Qty 1',
        ].filter(Boolean).join(', '),
        amount: price(each * item.quantity),
      };
    }),
    bill: [
      { label: 'Items', value: price(bill.goods) },
      ...(order.coupon && bill.off > 0 ? [{ label: `Coupon ${order.coupon.code}`, value: `−${price(bill.off)}` }] : []),
      { label: 'Delivery', value: bill.shipping > 0 ? price(bill.shipping) : 'Free' },
      { label: 'Total', value: price(bill.total) },
    ],
    paid: [
      ...(order.coinsUsed > 0
        ? [{ label: 'Paid with coins', value: inCoins ? coins(order.coinsUsed) : `${coins(order.coinsUsed)} (${rupees(order.coinsValue)})` }]
        : []),
      ...(order.payable > 0
        ? [{ label: `Paid by ${METHOD[order.payment.method as PaymentMethod] ?? 'money'}`, value: rupees(order.payable) }]
        : []),
    ],
    address: [
      oneLine(a.name),
      oneLine(a.phone),
      [a.line1, a.line2].map(oneLine).filter(Boolean).join(', '),
      `${oneLine(a.city)}, ${oneLine(a.state)} ${oneLine(a.postalCode)}`,
      ...(a.country && a.country !== 'IN' ? [oneLine(a.country)] : []),
    ],
    delivery: [
      ...(order.estimatedDelivery
        ? [{ label: 'Expected', value: `${day.format(order.estimatedDelivery.from)} – ${day.format(order.estimatedDelivery.to)}` }]
        : []),
      ...(oneLine(order.delivery?.instructions) ? [{ label: 'Instructions', value: oneLine(order.delivery?.instructions) }] : []),
      ...(order.delivery?.leaveAtDoor ? [{ label: 'Leave at door', value: 'Yes' }] : []),
    ],
    paymentId: order.payment.providerPaymentId ?? null,
  };
}

// ─── As text ───────────────────────────────────────────────────────────────

const rowLines = (rows: Row[]): string[] => rows.map(row => `${row.label}: ${row.value}`);

const block = (title: string, lines: string[]): string[] => (lines.length > 0 ? ['', title, ...lines] : []);

function itemLines(summary: OrderSummary, shown = summary.items.length): string[] {
  const lines = summary.items.slice(0, shown).map((item, index) => `${index + 1}. ${item.name} (${item.detail}): ${item.amount}`);
  const left = summary.items.length - shown;
  return left > 0 ? [...lines, `… and ${left} more, in the panel`] : lines;
}

// ─── As HTML ───────────────────────────────────────────────────────────────

const HEADING = 'font-size:12px;letter-spacing:1.5px;text-transform:uppercase;color:#6b7280;margin:24px 0 8px';

const htmlRows = (rows: Row[]): string =>
  rows.map(row => `<tr><td style="padding:4px 12px 4px 0;color:#374151;vertical-align:top">${escapeHtml(row.label)}</td>`
    + `<td style="padding:4px 0;text-align:right;${row.label === 'Total' ? 'font-weight:700' : ''}">${escapeHtml(row.value)}</td></tr>`).join('');

const htmlTable = (rows: string): string =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;line-height:1.5;border-collapse:collapse">${rows}</table>`;

const htmlBlock = (title: string, body: string): string => (body ? `<div style="${HEADING}">${escapeHtml(title)}</div>${body}` : '');

const htmlLines = (lines: string[]): string =>
  `<div style="font-size:14px;line-height:1.6">${lines.map(escapeHtml).join('<br>')}</div>`;

function htmlItems(summary: OrderSummary): string {
  return htmlTable(summary.items.map(item =>
    `<tr><td style="padding:8px 12px 8px 0;border-bottom:1px solid #eef0f2;vertical-align:top"><div style="font-weight:600">${escapeHtml(item.name)}</div>`
    + `<div style="font-size:13px;color:#6b7280">${escapeHtml(item.detail)}</div></td>`
    + `<td style="padding:8px 0;border-bottom:1px solid #eef0f2;text-align:right;vertical-align:top;white-space:nowrap">${escapeHtml(item.amount)}</td></tr>`).join(''));
}

const page = (body: string): string =>
  `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;padding:32px;border:1px solid #e6e8eb">${body}</div></body></html>`;

// ─── For the team ──────────────────────────────────────────────────────────

export interface TeamContext {
  member: { name: string | null; phone: string | null; email: string | null; tester: boolean };
  /** "" in production; " [development]" elsewhere, so nobody packs a test. */
  where: string;
}

const panelPath = (summary: OrderSummary): string => `/dashboard/orders/${summary.id}`;

function memberLines({ member }: TeamContext): string[] {
  return [
    oneLine(member.name) || 'No name yet',
    ...(member.phone ? [member.phone] : []),
    ...(member.email ? [member.email] : []),
    ...(member.tester ? ['This is a test account'] : []),
  ];
}

const teamPaid = (summary: OrderSummary): Row[] =>
  [...summary.paid, ...(summary.paymentId ? [{ label: 'Payment id', value: summary.paymentId }] : [])];

/** Telegram refuses a message over 4096 characters. */
const TELEGRAM_MAX = 4000;

/**
 * The team's message, as plain text. An order too long for Telegram loses
 * items off the end of its list, and says how many — never the address or
 * the bill.
 */
export function teamOrderText(summary: OrderSummary, context: TeamContext, max = TELEGRAM_MAX): string {
  const write = (shown: number) => [
    `🛒 New order ${summary.number}${context.where}`,
    summary.placedAt,
    ...block('ITEMS', itemLines(summary, shown)),
    ...block('BILL', rowLines([...summary.bill, ...teamPaid(summary)])),
    ...block('CUSTOMER', memberLines(context)),
    ...block('DELIVER TO', summary.address),
    ...block('DELIVERY', rowLines(summary.delivery)),
    '',
    `Panel: ${panelPath(summary)}`,
  ].join('\n');
  let shown = summary.items.length;
  let text = write(shown);
  while (text.length > max && shown > 0) text = write(--shown);
  return text.slice(0, max);
}

export function teamOrderEmail(summary: OrderSummary, context: TeamContext): { subject: string; text: string; html: string } {
  return {
    subject: `New order ${summary.number}${context.where}: ${summary.bill.at(-1)!.value}`,
    text: teamOrderText(summary, context, Infinity),
    html: page(
      `<h1 style="font-size:20px;line-height:1.3;margin:0 0 4px">New order ${escapeHtml(summary.number)}${escapeHtml(context.where)}</h1>
      <div style="font-size:13px;color:#6b7280">${escapeHtml(summary.placedAt)}</div>`
      + htmlBlock('Items', htmlItems(summary))
      + htmlBlock('Bill', htmlTable(htmlRows([...summary.bill, ...teamPaid(summary)])))
      + htmlBlock('Customer', htmlLines(memberLines(context)))
      + htmlBlock('Deliver to', htmlLines(summary.address))
      + htmlBlock('Delivery', summary.delivery.length > 0 ? htmlTable(htmlRows(summary.delivery)) : '')
      + `<p style="font-size:13px;color:#6b7280;margin:24px 0 0">Panel: ${escapeHtml(panelPath(summary))}</p>`,
    ),
  };
}

/**
 * The team's WhatsApp message, as Meta has to approve it once: the panel
 * shows this text to copy into WhatsApp Manager, and `teamOrderBlanks` fills
 * the blanks in the same order. Changing either means a new template there.
 */
export const WHATSAPP_ORDER_TEMPLATE = `A new order has been placed in the VOKVE shop.

Order number: {{1}}
Placed on: {{2}}
Items: {{3}}
Bill: {{4}}
Payment: {{5}}
Customer: {{6}}
Deliver to: {{7}}
Delivery notes: {{8}}

Please open Orders in the VOKVE admin panel to pack this order.`;

/** Meta's limit on a template's body, which the filled-in message is kept under too. */
const WHATSAPP_MAX = 1024;

export function teamOrderBlanks(summary: OrderSummary, context: TeamContext): string[] {
  const pairs = (rows: Row[]) => rows.map(row => `${row.label} ${row.value}`).join(', ');
  const fixed = WHATSAPP_ORDER_TEMPLATE.replace(/\{\{\d\}\}/g, '').length;
  const write = (shown: number) => {
    const left = summary.items.length - shown;
    const items = summary.items.slice(0, shown).map(item => `${item.name} (${item.detail}) ${item.amount}`);
    return [
      `${summary.number}${context.where}`,
      summary.placedAt,
      [...items, ...(left > 0 ? [`${left} more in the panel`] : [])].join('; '),
      pairs(summary.bill),
      pairs(teamPaid(summary)),
      memberLines(context).join(', '),
      summary.address.join(', '),
      summary.delivery.map(row => `${row.label}: ${row.value}`).join(', '),
    ].map(text => oneLine(text) || '-');
  };
  const length = (blanks: string[]) => fixed + blanks.join('').length;
  let shown = summary.items.length;
  let blanks = write(shown);
  while (length(blanks) > WHATSAPP_MAX && shown > 0) blanks = write(--shown);
  return blanks;
}

/** An order nobody placed, for the panel's "Send a test". */
export function sampleOrder(now = new Date()): SummarisedOrder {
  return {
    _id: 'test', number: 'TEST-0001', placedAt: now,
    subtotal: 159_800, shipping: 0, total: 149_800, coinsUsed: 200, coinsValue: 5_000, payable: 144_800,
    coupon: { code: 'SAMPLE', discount: 10_000 },
    payment: { method: 'coins_upi', providerPaymentId: 'pay_sample' },
    items: [
      { title: 'Sample T-shirt', quantity: 1, size: 'M', color: 'Black', price: 79_900 },
      { title: 'Sample shaker', quantity: 2, price: 39_950 },
    ],
    addressSnapshot: { name: 'Sample Customer', phone: '+910000000000', line1: '12 Sample Road', line2: 'Flat 4B', city: 'Bengaluru', state: 'Karnataka', postalCode: '560001', country: 'IN' },
    delivery: { instructions: 'This is a test message. Nothing to pack.', leaveAtDoor: false },
    estimatedDelivery: null,
  };
}

// ─── For the member ────────────────────────────────────────────────────────

export interface MemberContext {
  name: string | null;
  supportEmail: string;
  /** The order's page on the website; null where the member area is off. */
  orderUrl: string | null;
}

export function memberOrderEmail(summary: OrderSummary, context: MemberContext): { subject: string; text: string; html: string } {
  const first = oneLine(context.name).split(' ')[0];
  const intro = `${first ? `Thank you, ${first}.` : 'Thank you.'} We have your order and are getting it ready.`;
  const help = `Questions about this order? Reply to this email or write to ${context.supportEmail}, with the order number.`;
  const where = context.orderUrl ? `See it on the website: ${context.orderUrl}` : 'See it under Orders in the VOKVE app.';
  return {
    subject: `Your VOKVE order ${summary.number} is confirmed`,
    text: [
      intro,
      '',
      `Order ${summary.number}`,
      `Placed ${summary.placedAt}`,
      ...block('ITEMS', itemLines(summary)),
      ...block('BILL', rowLines([...summary.bill, ...summary.paid])),
      ...block('DELIVERING TO', summary.address),
      ...block('DELIVERY', rowLines(summary.delivery)),
      '',
      where,
      '',
      help,
    ].join('\n'),
    html: page(
      `<div style="font-weight:800;font-size:22px;letter-spacing:2px;margin-bottom:4px">VOKVE</div>
      <div style="font-size:12px;letter-spacing:2.4px;color:#6b7280;margin-bottom:24px">MOVE • EARN • ACHIEVE</div>
      <h1 style="font-size:22px;line-height:1.3;margin:0 0 8px">Your order is confirmed</h1>
      <p style="font-size:15px;line-height:1.5;margin:0 0 16px">${escapeHtml(intro)}</p>
      <div style="font-size:14px;line-height:1.6"><strong>Order ${escapeHtml(summary.number)}</strong><br><span style="color:#6b7280">Placed ${escapeHtml(summary.placedAt)}</span></div>`
      + htmlBlock('Items', htmlItems(summary))
      + htmlBlock('Bill', htmlTable(htmlRows([...summary.bill, ...summary.paid])))
      + htmlBlock('Delivering to', htmlLines(summary.address))
      + htmlBlock('Delivery', summary.delivery.length > 0 ? htmlTable(htmlRows(summary.delivery)) : '')
      + (context.orderUrl
        ? `<div style="text-align:center;margin:28px 0 8px"><a href="${escapeHtml(context.orderUrl)}" style="display:inline-block;background:#ea580c;color:#fff;text-decoration:none;font-weight:700;padding:12px 28px;border-radius:999px">View your order</a></div>`
        : `<p style="font-size:14px;margin:24px 0 0">${escapeHtml(where)}</p>`)
      + `<p style="font-size:13px;line-height:1.5;color:#6b7280;margin:20px 0 0">${escapeHtml(help)}</p>`,
    ),
  };
}
