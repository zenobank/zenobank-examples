import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { Webhook } from 'svix';
import type { WebhookEvent } from '@zenobank/sdk';

const WEBHOOK_SECRET = `whsec_${Buffer.from('test-webhook-secret').toString('base64')}`;
const OTHER_SECRET = `whsec_${Buffer.from('another-secret').toString('base64')}`;

process.env.ZENOBANK_API_KEY = 'test-api-key';
process.env.ZENOBANK_WEBHOOK_SECRET = WEBHOOK_SECRET;

// Imported after setting the env because env.ts validates it on load.
const { zenoBankWebhookRoutes } = await import('../src/zenobank/zenobank-webhook.routes.js');
const { createOrder, getOrder, updateOrder } = await import('../src/orders/orders.store.js');
type Order = import('../src/orders/orders.store.js').Order;

const app = Fastify();
await app.register(zenoBankWebhookRoutes);
after(() => app.close());

function checkoutEvent(
  type: WebhookEvent['type'],
  order: Pick<Order, 'id' | 'amount' | 'currency'>,
  overrides: Partial<WebhookEvent['data']> = {},
): WebhookEvent {
  return {
    type,
    data: {
      id: 'ch_test',
      orderId: order.id,
      priceCurrency: order.currency,
      priceAmount: order.amount,
      paidAmount: type === 'checkout.completed' ? order.amount : '0',
      status: type === 'checkout.completed' ? 'COMPLETED' : 'EXPIRED',
      expiresAt: null,
      checkoutUrl: 'https://pay.zenobank.io/ch_test',
      createdAt: new Date().toISOString(),
      successRedirectUrl: null,
      ...overrides,
    },
  };
}

function postWebhook(event: WebhookEvent, secret = WEBHOOK_SECRET) {
  const payload = JSON.stringify(event);
  const msgId = `msg_${randomUUID()}`;
  const sentAt = new Date();
  return app.inject({
    method: 'POST',
    url: '/webhooks/zenobank',
    headers: {
      'content-type': 'application/json',
      'svix-id': msgId,
      'svix-timestamp': String(Math.floor(sentAt.getTime() / 1000)),
      'svix-signature': new Webhook(secret).sign(msgId, sentAt, payload),
    },
    payload,
  });
}

function newOrder(): Order {
  return createOrder({ amount: '10.00', currency: 'USD' });
}

function orderStatus(order: Order) {
  return getOrder(order.id)?.status;
}

describe('POST /webhooks/zenobank', () => {
  test('rejects an invalid signature with 401 and leaves the order unchanged', async () => {
    const order = newOrder();

    const res = await postWebhook(checkoutEvent('checkout.completed', order), OTHER_SECRET);

    assert.equal(res.statusCode, 401);
    assert.equal(orderStatus(order), 'PENDING');
  });

  test('marks the order PAID when the completed checkout matches it', async () => {
    const order = newOrder();

    const res = await postWebhook(checkoutEvent('checkout.completed', order));

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { received: true });
    assert.equal(orderStatus(order), 'PAID');
  });

  const mismatches: [string, Partial<WebhookEvent['data']>][] = [
    ['a different amount', { priceAmount: '1.00', paidAmount: '1.00' }],
    ['a different currency', { priceCurrency: 'EUR' }],
    ['an underpayment', { paidAmount: '9.99' }],
  ];
  for (const [mismatch, overrides] of mismatches) {
    test(`keeps the order PENDING when the completed checkout has ${mismatch}`, async () => {
      const order = newOrder();

      const res = await postWebhook(checkoutEvent('checkout.completed', order, overrides));

      assert.equal(res.statusCode, 200);
      assert.equal(orderStatus(order), 'PENDING');
    });
  }

  test('cancels a pending order when its checkout expires', async () => {
    const order = newOrder();

    const res = await postWebhook(checkoutEvent('checkout.expired', order));

    assert.equal(res.statusCode, 200);
    assert.equal(orderStatus(order), 'CANCELLED');
  });

  test('keeps a paid order PAID when a stale expired webhook arrives', async () => {
    const order = newOrder();
    updateOrder(order.id, { status: 'PAID' });

    const res = await postWebhook(checkoutEvent('checkout.expired', order));

    assert.equal(res.statusCode, 200);
    assert.equal(orderStatus(order), 'PAID');
  });

  test('acknowledges a webhook for an unknown order with 200', async () => {
    const unknownOrder = { id: 'unknown-order', amount: '10.00', currency: 'USD' };

    const res = await postWebhook(checkoutEvent('checkout.completed', unknownOrder));

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { received: true });
  });
});
