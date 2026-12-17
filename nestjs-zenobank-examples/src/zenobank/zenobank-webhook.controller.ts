import { Controller, Logger, Post, Req, UseGuards } from '@nestjs/common';
import type { WebhookEvent as ZenoBankWebhookEvent } from '@zenobank/sdk';
import { PrismaService } from '../prisma/prisma.service';
import { OrderStatus, Order } from '@prisma/client';
import { ZenoBankSignatureGuard } from './zenobank-signature.guard';
import type { Request } from 'express';

@Controller('webhooks/zenobank')
export class ZenoBankWebhookController {
  private readonly logger = new Logger(ZenoBankWebhookController.name);

  constructor(private readonly db: PrismaService) {}

  @UseGuards(ZenoBankSignatureGuard)
  @Post()
  async handleWebhook(@Req() req: Request) {
    const event = req.body as ZenoBankWebhookEvent;

    // Always answer 200 once the signature is valid: any other status makes Zeno Bank retry for hours.
    const order = await this.db.order.findUnique({
      where: { id: event.data.orderId },
    });
    if (!order) {
      this.logger.warn(`Order ${event.data.orderId} not found, skipping`);
      return { received: true };
    }

    if (event.type === 'checkout.completed') {
      await this.handleCheckoutCompleted(event.data, order);
    } else if (event.type === 'checkout.expired') {
      await this.handleCheckoutExpired(order);
    }

    return { received: true };
  }

  private async handleCheckoutCompleted(
    checkout: ZenoBankWebhookEvent['data'],
    order: Order,
  ) {
    if (!isPaidInFull(checkout, order)) {
      this.logger.warn(`Checkout ${checkout.id} does not match order ${order.id}`);
      return;
    }
    await this.updatePendingOrder(order, {
      status: OrderStatus.PAID,
      paidAt: new Date(),
    });
  }

  private async handleCheckoutExpired(order: Order) {
    await this.updatePendingOrder(order, { status: OrderStatus.CANCELLED });
  }

  // Webhooks can arrive more than once and out of order: only a PENDING order may change state.
  private async updatePendingOrder(
    order: Order,
    data: { status: OrderStatus; paidAt?: Date },
  ) {
    await this.db.order.updateMany({
      where: { id: order.id, status: OrderStatus.PENDING },
      data,
    });
  }
}

// Never trust the event alone: the checkout must match the order, and be fully paid.
function isPaidInFull(
  checkout: ZenoBankWebhookEvent['data'],
  order: Order,
): boolean {
  return (
    checkout.status === 'COMPLETED' &&
    checkout.priceCurrency === order.currency &&
    +checkout.priceAmount === +order.amount &&
    +checkout.paidAmount >= +checkout.priceAmount
  );
}
