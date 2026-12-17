import type { FastifyPluginAsync } from 'fastify';
import type { WebhookEvent } from '@zenobank/sdk';
import { env } from '../env.js';
import { zenoBank } from './zenobank.client.js';
import { getOrder, updateOrder, type Order } from '../orders/orders.store.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export const zenoBankWebhookRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (request, body, done) => {
      const buf = body as Buffer;
      request.rawBody = buf;
      try {
        const json = buf.length ? JSON.parse(buf.toString('utf8')) : {};
        done(null, json);
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  fastify.post('/webhooks/zenobank', async (request, reply) => {
    request.log.info('Received ZenoBank webhook');

    if (!request.rawBody) {
      request.log.warn('Webhook request missing raw body');
      return reply.status(401).send({ message: 'Missing raw body' });
    }

    let event: WebhookEvent;
    try {
      event = zenoBank.webhooks.verify({
        secret: env.ZENOBANK_WEBHOOK_SECRET,
        rawBody: request.rawBody,
        headers: request.headers,
      });
      request.log.info('Webhook signature verified');
    } catch (err) {
      request.log.warn(`Webhook signature verification failed: ${err}`);
      return reply.status(401).send({ message: 'Invalid webhook signature' });
    }

    request.log.info(
      { eventType: event.type, orderId: event.data.orderId },
      'Processing webhook event',
    );

    // Always answer 200 once the signature is valid: any other status makes Zeno Bank retry for hours.
    const order = getOrder(event.data.orderId);
    if (!order || order.status !== 'PENDING') {
      request.log.info(
        { orderId: event.data.orderId },
        'Order is not pending, skipping',
      );
      return { received: true };
    }

    if (event.type === 'checkout.completed') {
      if (!isPaidInFull(event.data, order)) {
        request.log.warn(
          { checkoutId: event.data.id, orderId: order.id },
          'Checkout does not match order',
        );
        return { received: true };
      }
      updateOrder(order.id, { status: 'PAID', paidAt: new Date() });
      request.log.info({ orderId: order.id }, 'Order marked as PAID');
    } else if (event.type === 'checkout.expired') {
      updateOrder(order.id, { status: 'CANCELLED' });
      request.log.info({ orderId: order.id }, 'Order marked as CANCELLED');
    } else {
      request.log.info(
        { eventType: event.type },
        'Unhandled webhook event type',
      );
    }

    return { received: true };
  });
};

// Never trust the event alone: the checkout must match the order, and be fully paid.
function isPaidInFull(checkout: WebhookEvent['data'], order: Order): boolean {
  return (
    checkout.status === 'COMPLETED' &&
    checkout.priceCurrency === order.currency &&
    +checkout.priceAmount === +order.amount &&
    +checkout.paidAmount >= +checkout.priceAmount
  );
}
