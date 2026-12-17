import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Order, OrderStatus } from '@prisma/client';
import { WebhookEvent, ZenoBankClient } from '@zenobank/sdk';
import { Webhook } from 'svix';
import request from 'supertest';
import { env } from '../lib/env';
import { PrismaService } from '../prisma/prisma.service';
import { ZenoBankWebhookController } from './zenobank-webhook.controller';
import { ZENOBANK_CLIENT } from './zenobank.constants';

jest.mock('../lib/env', () => ({
  env: {
    ZENOBANK_API_KEY: 'test-api-key',
    ZENOBANK_WEBHOOK_SECRET: `whsec_${Buffer.from('test-webhook-secret').toString('base64')}`,
    DATABASE_URL: 'postgresql://unused',
  },
}));

const OTHER_SECRET = `whsec_${Buffer.from('another-secret').toString('base64')}`;

class InMemoryOrders {
  private readonly orders = new Map<string, Order>();

  insert(order: Pick<Order, 'amount' | 'currency'> & Partial<Order>): Order {
    const now = new Date();
    const created: Order = {
      id: randomUUID(),
      status: OrderStatus.PENDING,
      checkoutUrl: null,
      paidAt: null,
      createdAt: now,
      updatedAt: now,
      ...order,
    };
    this.orders.set(created.id, created);
    return created;
  }

  statusOf(id: string): OrderStatus | undefined {
    return this.orders.get(id)?.status;
  }

  async findUnique({ where }: { where: { id: string } }) {
    return this.orders.get(where.id) ?? null;
  }

  async updateMany({
    where,
    data,
  }: {
    where: { id: string; status: OrderStatus };
    data: Partial<Order>;
  }) {
    const order = this.orders.get(where.id);
    if (!order || order.status !== where.status) return { count: 0 };
    Object.assign(order, data);
    return { count: 1 };
  }
}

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

describe('POST /webhooks/zenobank', () => {
  let app: INestApplication;
  let orders: InMemoryOrders;

  beforeEach(async () => {
    orders = new InMemoryOrders();
    const moduleRef = await Test.createTestingModule({
      controllers: [ZenoBankWebhookController],
      providers: [
        { provide: PrismaService, useValue: { order: orders } },
        {
          provide: ZENOBANK_CLIENT,
          useValue: new ZenoBankClient({ apiKey: env.ZENOBANK_API_KEY }),
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ rawBody: true, logger: false });
    await app.init();
  });

  afterEach(() => app.close());

  function postWebhook(
    event: WebhookEvent,
    secret = env.ZENOBANK_WEBHOOK_SECRET,
  ) {
    const payload = JSON.stringify(event);
    const msgId = `msg_${randomUUID()}`;
    const sentAt = new Date();
    return request(app.getHttpServer())
      .post('/webhooks/zenobank')
      .set('content-type', 'application/json')
      .set('svix-id', msgId)
      .set('svix-timestamp', String(Math.floor(sentAt.getTime() / 1000)))
      .set('svix-signature', new Webhook(secret).sign(msgId, sentAt, payload))
      .send(payload);
  }

  function newOrder(status: OrderStatus = OrderStatus.PENDING): Order {
    return orders.insert({ amount: '10.00', currency: 'USD', status });
  }

  it('rejects an invalid signature with 401 and leaves the order unchanged', async () => {
    const order = newOrder();

    const res = await postWebhook(
      checkoutEvent('checkout.completed', order),
      OTHER_SECRET,
    );

    expect(res.status).toBe(401);
    expect(orders.statusOf(order.id)).toBe(OrderStatus.PENDING);
  });

  it('marks the order PAID when the completed checkout matches it', async () => {
    const order = newOrder();

    const res = await postWebhook(checkoutEvent('checkout.completed', order));

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ received: true });
    expect(orders.statusOf(order.id)).toBe(OrderStatus.PAID);
  });

  it.each([
    ['a different amount', { priceAmount: '1.00', paidAmount: '1.00' }],
    ['a different currency', { priceCurrency: 'EUR' }],
    ['an underpayment', { paidAmount: '9.99' }],
  ])(
    'keeps the order PENDING when the completed checkout has %s',
    async (_, overrides) => {
      const order = newOrder();

      const res = await postWebhook(
        checkoutEvent('checkout.completed', order, overrides),
      );

      expect(res.status).toBe(201);
      expect(orders.statusOf(order.id)).toBe(OrderStatus.PENDING);
    },
  );

  it('cancels a pending order when its checkout expires', async () => {
    const order = newOrder();

    const res = await postWebhook(checkoutEvent('checkout.expired', order));

    expect(res.status).toBe(201);
    expect(orders.statusOf(order.id)).toBe(OrderStatus.CANCELLED);
  });

  it('keeps a paid order PAID when a stale expired webhook arrives', async () => {
    const order = newOrder(OrderStatus.PAID);

    const res = await postWebhook(checkoutEvent('checkout.expired', order));

    expect(res.status).toBe(201);
    expect(orders.statusOf(order.id)).toBe(OrderStatus.PAID);
  });

  it('acknowledges a webhook for an unknown order', async () => {
    const unknownOrder = { id: 'unknown-order', amount: '10.00', currency: 'USD' };

    const res = await postWebhook(
      checkoutEvent('checkout.completed', unknownOrder),
    );

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ received: true });
  });
});
