import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Logger,
} from '@nestjs/common';

import Stripe from 'stripe';
import { PrismaService } from '../../prisma/prisma.service.js';
import { StripeService } from '../../stripe/stripe.service.js';
import { extractGuestEmail } from '../helpers/booking-format.js';

const PAYMENT_TIMEOUT_MINUTES = 30;

// Терминальные статусы — оплата по ним не должна подтверждать бронь.
const TERMINAL_STATUSES: readonly string[] = [
  'EXPIRED',
  'CANCELLED_BY_GUEST',
  'CANCELLED_BY_HOST',
];

@Injectable()
export class BookingPaymentService {
  private readonly logger = new Logger(BookingPaymentService.name);
  private readonly stripe: Stripe;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripeService: StripeService,
  ) {
    this.stripe = this.stripeService.client;
  }

  // ============================================================
  // 1. СОЗДАНИЕ STRIPE CHECKOUT SESSION
  // ============================================================

  async createCheckoutSession(bookingId: string, userId: string) {
    //  Загружаем бронь вместе с объявлением.
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { property: true },
    });

    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.guestId !== userId) {
      throw new ForbiddenException('You can only pay for your own bookings');
    }
    if (booking.status !== 'PENDING') {
      throw new BadRequestException('Booking is not awaiting payment');
    }
    //  Ленивая проверка истечения (крон может ещё не успеть).
    if (booking.expiresAt && booking.expiresAt < new Date()) {
      await this.prisma.booking.update({
        where: { id: booking.id },
        data: { status: 'EXPIRED' },
      });
      this.logger.warn(`Booking ${booking.id} expired before payment`);
      throw new BadRequestException('Срок оплаты брони истёк');
    }

    // Сумма 0 (полная скидка) — Stripe не примет unit_amount=0.
    if (booking.totalAmount <= 0) {
      await this.prisma.$transaction(async (tx) => {
        await tx.booking.update({
          where: { id: booking.id },
          data: { status: 'CONFIRMED', confirmedAt: new Date() },
        });
        await tx.notification.create({
          data: {
            userId: booking.guestId,
            type: 'BOOKING_CONFIRMED',
            channel: 'IN_APP',
            title: 'Бронирование подтверждено',
            body: `Бронь #${booking.code} подтверждена (бесплатное бронирование).`,
            data: { bookingId: booking.id },
          },
        });
      });
      this.logger.log(
        `Booking ${booking.id} confirmed without payment (totalAmount=0)`,
      );
      return { url: null, confirmed: true };
    }

    // Создаём Stripe Checkout Session.
    //      payment_intent_data.metadata — чтобы bookingId был доступен
    //      в событии payment_intent.payment_failed (не только в session.metadata).
    const session = await this.stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [
        {
          price_data: {
            currency: booking.currency.toLowerCase(),
            product_data: {
              name: `Бронирование: ${booking.property.title}`,
              description: `${booking.checkIn.toISOString().split('T')[0]} — ${booking.checkOut.toISOString().split('T')[0]}`,
            },
            unit_amount: booking.totalAmount,
          },
          quantity: 1,
        },
      ],
      client_reference_id: booking.id,
      customer_email: extractGuestEmail(booking.guestSnapshot),
      success_url: `${process.env.FRONTEND_URL}/bookings/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.FRONTEND_URL}/bookings/cancel`,
      metadata: { bookingId: booking.id, guestId: userId },
      payment_intent_data: {
        metadata: { bookingId: booking.id, guestId: userId },
      },
      expires_at: Math.floor(Date.now() / 1000) + PAYMENT_TIMEOUT_MINUTES * 60,
    });

    const paymentIntentId =
      typeof session.payment_intent === 'string'
        ? session.payment_intent
        : (session.payment_intent?.id ?? null);

    //  Переиспользуем существующий PENDING payment, если он есть.
    //      Иначе при двойном клике создадутся два платежа с null → @unique
    //      на stripePaymentIntentId при последующем webhook.
    const existingPending = await this.prisma.payment.findFirst({
      where: { bookingId: booking.id, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
    });

    if (existingPending) {
      await this.prisma.payment.update({
        where: { id: existingPending.id },
        data: {
          stripePaymentIntentId: paymentIntentId,
          metadata: { checkoutSessionId: session.id },
        },
      });
    } else {
      await this.prisma.payment.create({
        data: {
          bookingId: booking.id,
          userId,
          amount: booking.totalAmount,
          currency: booking.currency,
          status: 'PENDING',
          stripePaymentIntentId: paymentIntentId,
          metadata: { checkoutSessionId: session.id },
        },
      });
    }

    this.logger.log(
      `Checkout session created: bookingId=${booking.id}, sessionId=${session.id}, pi=${paymentIntentId ?? 'null'}`,
    );

    return { url: session.url, confirmed: false };
  }

  // ============================================================
  // 2. ПРОВЕРКА ОПЛАТЫ (FALLBACK ДЛЯ WEBHOOK)
  // ============================================================

  async verifyPaymentBySession(
    sessionId: string,
    userId: string,
  ): Promise<{
    status: string;
    booking?: unknown;
    paymentStatus?: string;
    message?: string;
  }> {
    const session = await this.stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['payment_intent'],
    });

    const bookingId = session.metadata?.bookingId;
    if (!bookingId) {
      throw new BadRequestException('Invalid session: no bookingId');
    }

    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
    });
    if (!booking || booking.guestId !== userId) {
      throw new ForbiddenException('Not your booking');
    }
    if (booking.status === 'CONFIRMED') {
      return { status: 'already_confirmed', booking };
    }
    // Оплата пришла, но бронь уже терминальная — возвращаем деньги.
    if (TERMINAL_STATUSES.includes(booking.status)) {
      this.logger.warn(
        `Payment for terminal booking ${booking.id} (status=${booking.status}) — refunding`,
      );
      await this.refundLatePayment(booking.id, session);
      throw new BadRequestException(
        'Бронь уже недействительна. Оплата будет возвращена.',
      );
    }

    const paymentIntent = session.payment_intent as Stripe.PaymentIntent | null;
    const paymentStatus = paymentIntent?.status ?? session.payment_status;

    if (paymentStatus === 'paid' || session.payment_status === 'paid') {
      await this.confirmPaidBooking(booking.id, booking, session);
      this.logger.log(
        `Booking ${booking.id} confirmed via verifyPaymentBySession`,
      );
      return { status: 'confirmed', booking };
    }

    return {
      status: 'pending',
      paymentStatus,
      message: 'Payment not completed yet',
    };
  }

  // ============================================================
  // 3. ПОДТВЕРЖДЕНИЕ ОПЛАЧЕННОЙ БРОНИ
  // ============================================================

  /**
   * Подтверждает оплаченную бронь: обновляет booking + payment,
   * создаёт платёж, если его не было, и уведомляет гостя.
   * Используется и в verifyPaymentBySession, и в webhook.
   * Обновление payment идёт по checkoutSessionId из metadata.
   */
  async confirmPaidBooking(
    bookingId: string,
    booking: {
      id: string;
      guestId: string;
      code: string;
      totalAmount: number;
      currency: string;
    },
    session: Stripe.Checkout.Session,
  ): Promise<void> {
    const paymentIntent = session.payment_intent as Stripe.PaymentIntent | null;
    const chargeId = (paymentIntent?.latest_charge as string | null) ?? null;
    const paymentIntentId =
      typeof session.payment_intent === 'string'
        ? session.payment_intent
        : (paymentIntent?.id ?? null);

    await this.prisma.$transaction(async (tx) => {
      await tx.booking.update({
        where: { id: bookingId },
        data: { status: 'CONFIRMED', confirmedAt: new Date() },
      });

      const updated = await tx.payment.updateMany({
        where: {
          bookingId,
          metadata: { path: ['checkoutSessionId'], equals: session.id },
        },
        data: {
          status: 'SUCCEEDED',
          paidAt: new Date(),
          stripeChargeId: chargeId ?? paymentIntentId,
          stripePaymentIntentId: paymentIntentId,
          stripeCustomerId: (session.customer as string) ?? undefined,
          method: paymentIntent?.payment_method_types?.[0] ?? 'card',
        },
      });

      if (updated.count === 0) {
        await tx.payment.create({
          data: {
            bookingId,
            userId: booking.guestId,
            amount: booking.totalAmount,
            currency: booking.currency,
            status: 'SUCCEEDED',
            paidAt: new Date(),
            stripePaymentIntentId: paymentIntentId,
            stripeChargeId: chargeId ?? paymentIntentId,
            stripeCustomerId: (session.customer as string) ?? undefined,
            method: paymentIntent?.payment_method_types?.[0] ?? 'card',
            metadata: { checkoutSessionId: session.id, recovered: true },
          },
        });
      }

      await tx.notification.create({
        data: {
          userId: booking.guestId,
          type: 'BOOKING_CONFIRMED',
          channel: 'IN_APP',
          title: 'Бронирование подтверждено',
          body: `Ваша оплата прошла успешно. Бронь #${booking.code} подтверждена.`,
          data: { bookingId },
        },
      });
    });
  }

  // ============================================================
  // 4. ВОЗВРАТ ЗА ПОЗДНЮЮ ОПЛАТУ
  // ============================================================

  async refundLatePayment(
    bookingId: string,
    session: Stripe.Checkout.Session,
  ): Promise<void> {
    const paymentIntentId =
      typeof session.payment_intent === 'string'
        ? session.payment_intent
        : ((session.payment_intent as Stripe.PaymentIntent | null)?.id ?? null);

    if (!paymentIntentId) {
      this.logger.error(
        `Cannot refund late payment for booking ${bookingId}: no payment_intent`,
      );
      return;
    }

    try {
      const refund = await this.stripe.refunds.create({
        payment_intent: paymentIntentId,
        reason: 'requested_by_customer',
        metadata: {
          bookingId,
          reason: 'late_payment_for_terminal_booking',
        },
      });

      await this.prisma.$transaction(async (tx) => {
        const payment = await tx.payment.findFirst({
          where: { bookingId, stripePaymentIntentId: paymentIntentId },
        });

        await tx.refund.create({
          data: {
            bookingId,
            paymentId: payment?.id ?? null,
            stripeRefundId: refund.id,
            amount: refund.amount,
            currency: refund.currency.toUpperCase(),
            status: refund.status === 'succeeded' ? 'PROCESSED' : 'REQUESTED',
            reason: 'late_payment_for_terminal_booking',
            processedAt: refund.status === 'succeeded' ? new Date() : null,
          },
        });

        if (payment) {
          await tx.payment.update({
            where: { id: payment.id },
            data: {
              status:
                refund.amount >= payment.amount
                  ? 'REFUNDED'
                  : 'PARTIALLY_REFUNDED',
            },
          });
        }

        const booking = await tx.booking.findUnique({
          where: { id: bookingId },
        });
        if (booking) {
          await tx.notification.create({
            data: {
              userId: booking.guestId,
              type: 'REFUND_PROCESSED',
              channel: 'IN_APP',
              title: 'Оплата возвращена',
              body: `Бронь #${booking.code} уже была недействительна. Оплата возвращена.`,
              data: { bookingId },
            },
          });
        }
      });

      this.logger.log(
        `Late payment refunded: bookingId=${bookingId}, refundId=${refund.id}`,
      );
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : 'Unknown Stripe error';
      this.logger.error(
        `Failed to refund late payment for booking ${bookingId}: ${msg}`,
      );
    }
  }
}
