const { Router } = require('express');
const { rawJson, verifySignature } = require('../zenobank/verify-signature.middleware');
const ordersService = require('../orders/orders.service');
const { OrderStatus } = require('../orders/orders.store');
const logger = require('../lib/logger').create('zenobank:webhook');

const router = Router();

const handlers = {
  'checkout.completed': (event, order) => {
    if (!isPaidInFull(event.data, order)) {
      logger.warn(`checkout ${event.data.id} does not match order ${order.id}`);
      return;
    }
    ordersService.markPaid(order.id);
    logger.info(`order ${order.id} marked PAID`);
  },
  'checkout.expired': (_event, order) => {
    ordersService.markCancelled(order.id);
    logger.info(`order ${order.id} marked CANCELLED`);
  },
};

router.post('/', rawJson, verifySignature, (req, res) => {
  const event = req.event;
  logger.info(`received event type=${event.type} orderId=${event.data.orderId}`);

  // Always answer 200 once the signature is valid: any other status makes Zeno Bank retry for hours.
  const order = ordersService.findOrder(event.data.orderId);
  if (!order || order.status !== OrderStatus.PENDING) {
    logger.info(`order ${event.data.orderId} is not pending, skipping`);
    return res.json({ received: true });
  }

  const handler = handlers[event.type];
  if (handler) {
    handler(event, order);
  } else {
    logger.warn(`unhandled event type=${event.type}`);
  }

  res.json({ received: true });
});

// Never trust the event alone: the checkout must match the order, and be fully paid.
function isPaidInFull(checkout, order) {
  return (
    checkout.status === 'COMPLETED' &&
    checkout.priceCurrency === order.currency &&
    +checkout.priceAmount === +order.amount &&
    +checkout.paidAmount >= +checkout.priceAmount
  );
}

module.exports = router;
