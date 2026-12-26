import { validate } from '../../middleware/validate.js';
import {
  addRecipient, addRecipientBody, changeRecipient, changeRecipientBody, orderAlertsPage, removeRecipient, telegramChats, testRecipient,
} from '../commerce/orderAlerts.service.js';
import { removeSender, saveSender, senderBody } from '../commerce/orderSender.service.js';
import { guardedRouter } from '../staff/guard.js';

/**
 * The panel's Order alerts page (RULES R30): who is told of a new order, on
 * Telegram, by email and on WhatsApp, and which mailbox the emails come from.
 * One permission for all of it, reading
 * included: whoever is on this list is sent every buyer's phone and address.
 */
export const adminOrderAlertsRouter = guardedRouter();

adminOrderAlertsRouter.get('/admin/order-alerts', async (_req, res) => {
  res.json(await orderAlertsPage());
});

adminOrderAlertsRouter.get('/admin/order-alerts/telegram-chats', async (_req, res) => {
  res.json(await telegramChats());
});

adminOrderAlertsRouter.post('/admin/order-alerts', validate('body', addRecipientBody), async (req, res) => {
  res.status(201).json(await addRecipient(req.ctx.adminActor!, req.body));
});

// Before `/:id`, which would take "sender" for a recipient.
adminOrderAlertsRouter.put('/admin/order-alerts/sender', validate('body', senderBody), async (req, res) => {
  await saveSender(req.ctx.adminActor!, req.body);
  res.json(await orderAlertsPage());
});

adminOrderAlertsRouter.delete('/admin/order-alerts/sender', async (req, res) => {
  await removeSender(req.ctx.adminActor!);
  res.json(await orderAlertsPage());
});

adminOrderAlertsRouter.put('/admin/order-alerts/:id', validate('body', changeRecipientBody), async (req, res) => {
  res.json(await changeRecipient(req.ctx.adminActor!, String(req.params.id), req.body));
});

/** A made-up order, marked as one, to this recipient alone. */
adminOrderAlertsRouter.post('/admin/order-alerts/:id/test', async (req, res) => {
  res.json(await testRecipient(String(req.params.id)));
});

adminOrderAlertsRouter.delete('/admin/order-alerts/:id', async (req, res) => {
  res.json(await removeRecipient(req.ctx.adminActor!, String(req.params.id)));
});
