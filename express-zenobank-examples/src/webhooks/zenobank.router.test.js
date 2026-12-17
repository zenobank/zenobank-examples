const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Webhook } = require('svix');

const WEBHOOK_SECRET = `whsec_${Buffer.from('test-webhook-secret').toString('base64')}`;
const OTHER_SECRET = `whsec_${Buffer.from('another-secret').toString('base64')}`;

process.env.ZENOBANK_API_KEY = 'test-api-key';
process.env.ZENOBANK_WEBHOOK_SECRET = WEBHOOK_SECRET;

// Required after setting the env because lib/env.js validates it on load.
const { createApp } = require('../app');
const ordersStore = require('../orders/orders.store');

function checkoutEvent(type, order, overrides = {}) {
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

function newOrder() {
  return ordersStore.insert({ amount: '10.00', currency: 'USD' });
}

function orderStatus(order) {
  return ordersStore.findById(order.id).status;
}

describe('POST /webhooks/zenobank', () => {
  let server;
  let baseUrl;

  before(async () => {
    server = createApp().listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://localhost:${server.address().port}`;
  });

  after(() => server.close());

  function postWebhook(event, secret = WEBHOOK_SECRET) {
    const payload = JSON.stringify(event);
    const msgId = `msg_${randomUUID()}`;
    const sentAt = new Date();
    return fetch(`${baseUrl}/webhooks/zenobank`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'svix-id': msgId,
        'svix-timestamp': String(Math.floor(sentAt.getTime() / 1000)),
        'svix-signature': new Webhook(secret).sign(msgId, sentAt, payload),
      },
      body: payload,
    });
  }

  test('rejects an invalid signature with 401 and leaves the order unchanged', async () => {
    const order = newOrder();

    const res = await postWebhook(checkoutEvent('checkout.completed', order), OTHER_SECRET);

    assert.equal(res.status, 401);
    assert.equal(orderStatus(order), 'PENDING');
  });

  test('marks the order PAID when the completed checkout matches it', async () => {
    const order = newOrder();

    const res = await postWebhook(checkoutEvent('checkout.completed', order));

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { received: true });
    assert.equal(orderStatus(order), 'PAID');
  });

  const mismatches = [
    ['a different amount', { priceAmount: '1.00', paidAmount: '1.00' }],
    ['a different currency', { priceCurrency: 'EUR' }],
    ['an underpayment', { paidAmount: '9.99' }],
  ];
  for (const [mismatch, overrides] of mismatches) {
    test(`keeps the order PENDING when the completed checkout has ${mismatch}`, async () => {
      const order = newOrder();

      const res = await postWebhook(checkoutEvent('checkout.completed', order, overrides));

      assert.equal(res.status, 200);
      assert.equal(orderStatus(order), 'PENDING');
    });
  }

  test('cancels a pending order when its checkout expires', async () => {
    const order = newOrder();

    const res = await postWebhook(checkoutEvent('checkout.expired', order));

    assert.equal(res.status, 200);
    assert.equal(orderStatus(order), 'CANCELLED');
  });

  test('keeps a paid order PAID when a stale expired webhook arrives', async () => {
    const order = newOrder();
    ordersStore.update(order.id, { status: ordersStore.OrderStatus.PAID });

    const res = await postWebhook(checkoutEvent('checkout.expired', order));

    assert.equal(res.status, 200);
    assert.equal(orderStatus(order), 'PAID');
  });

  test('acknowledges a webhook for an unknown order with 200', async () => {
    const unknownOrder = { id: 'unknown-order', amount: '10.00', currency: 'USD' };

    const res = await postWebhook(checkoutEvent('checkout.completed', unknownOrder));

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { received: true });
  });
});
