import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';

import Stripe from 'stripe';
import { Prisma, UserRole } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { StripeService } from '../../stripe/stripe.service.js';
import { CancelBookingDto } from '../dto/cancel-booking.dto.js';
import { Actor } from '../../common/auth/actor.js';
import { formatAmount } from '../helpers/booking-format.js';
import { assertCanAccess } from '../helpers/booking-access.js';

const FULL_REFUND_DAYS_BEFORE_CHECKIN = 3;

@Injectable()
export class BookingCancelService {
  private readonly logger = new Logger(BookingCancelService.name);
  private readonly stripe: Stripe;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripeService: StripeService,
  ) {
    this.stripe = this.stripeService.client;
  }

  /**
   * Отмена брони с возвратом через Stripe.
   * - PENDING: без возврата (или EXPIRED, если срок уже истёк).
   * - CONFIRMED: возврат по правилам.
   * - После checkIn отмена запрещена.
   * - Админ отменяет как гость (статус CANCELLED_BY_GUEST) + AuditLog.
   */

  async cancel(bookingId: string, dto: CancelBookingDto, actor: Actor) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        payments: {
          where: { status: 'SUCCEEDED', stripePaymentIntentId: { not: null } },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });

    if (!booking) throw new NotFoundException('Бронь не найдена');
    assertCanAccess(booking, actor);

    const isGuest = booking.guestId === actor.id;
    const isHost = booking.hostId === actor.id;
    const isAdmin = actor.role === UserRole.ADMIN;

    // Отменить можно только PENDING или CONFIRMED.
    if (!['PENDING', 'CONFIRMED'].includes(booking.status)) {
      throw new BadRequestException(
        `Нельзя отменить бронь в статусе ${booking.status}`,
      );
    }
    // После заезда отмена запрещена.
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    if (booking.checkIn < today) {
      throw new BadRequestException('Нельзя отменить бронь после даты заезда');
    }
    // Админ отменяет как гость (без отдельного статуса).
    const cancelledBy: 'CANCELLED_BY_GUEST' | 'CANCELLED_BY_HOST' =
      isHost && !isGuest && !isAdmin
        ? 'CANCELLED_BY_HOST'
        : 'CANCELLED_BY_GUEST';

    //  PENDING — оплаты ещё не было.
    if (booking.status === 'PENDING') {
      const isExpired = booking.expiresAt && booking.expiresAt < new Date();
      const newStatus = isExpired ? 'EXPIRED' : cancelledBy;

      const updated = await this.prisma.booking.update({
        where: { id: bookingId },
        data: {
          status: newStatus,
          cancelledAt: isExpired ? null : new Date(),
          cancellationReason: isExpired ? null : (dto.reason ?? null),
        },
      });

      if (isAdmin) {
        await this.prisma.auditLog.create({
          data: {
            actorId: actor.id,
            action: 'booking.cancel',
            entityType: 'Booking',
            entityId: booking.id,
            before: { status: booking.status },
            after: { status: newStatus },
          },
        });
      }

      this.logger.log(
        `Booking ${booking.id} (PENDING) cancelled as ${newStatus} by ${cancelledBy}${isAdmin ? ' (admin)' : ''}`,
      );

      return updated;
    }

    // CONFIRMED — считаем возврат
    const refundAmount = this.calculateRefundAmount(booking, isHost);
    const payment = booking.payments[0];

    // Нет платежа / нет PaymentIntent / сумма возврата <= 0 —
    //      отменяем без Stripe Refund.
    if (!payment || !payment.stripePaymentIntentId || refundAmount <= 0) {
      const reasonText = !payment
        ? 'No succeeded payment to refund'
        : !payment.stripePaymentIntentId
          ? 'PaymentIntent missing'
          : 'Refund amount is zero';

      return this.prisma.$transaction(async (tx) => {
        const updated = await tx.booking.update({
          where: { id: bookingId },
          data: {
            status: cancelledBy,
            cancelledAt: new Date(),
            cancellationReason: dto.reason ?? null,
          },
        });

        if (refundAmount > 0) {
          await tx.refund.create({
            data: {
              bookingId: booking.id,
              paymentId: payment?.id ?? null,
              amount: refundAmount,
              currency: booking.currency,
              status: 'REJECTED',
              reason: dto.reason ?? reasonText,
              adminNote: reasonText,
            },
          });
        }

        await tx.notification.create({
          data: {
            userId: booking.guestId,
            type: 'REFUND_PROCESSED',
            channel: 'EMAIL',
            title: 'Бронь отменена',
            body:
              refundAmount > 0
                ? `Бронь #${booking.code} отменена. Возврат не может быть обработан автоматически (${reasonText}), свяжитесь с поддержкой.`
                : `Бронь #${booking.code} отменена.`,
            data: { bookingId: booking.id },
          },
        });

        if (isAdmin) {
          await tx.auditLog.create({
            data: {
              actorId: actor.id,
              action: 'booking.cancel',
              entityType: 'Booking',
              entityId: booking.id,
              before: { status: booking.status },
              after: { status: cancelledBy },
            },
          });
        }

        this.logger.warn(
          `Booking ${booking.id} cancelled without Stripe refund: ${reasonText}`,
        );

        return updated;
      });
    }

    // Пытаемся создать возврат в Stripe.
    let stripeRefund: Stripe.Refund | null = null;
    let stripeError: string | null = null;
    try {
      stripeRefund = await this.stripe.refunds.create({
        payment_intent: payment.stripePaymentIntentId,
        amount: refundAmount,
        reason: 'requested_by_customer',
        metadata: { bookingId: booking.id, cancelledBy },
      });
    } catch (e: unknown) {
      stripeError = e instanceof Error ? e.message : 'Unknown Stripe error';
      this.logger.error(
        `Stripe refund failed for booking ${booking.id}: ${stripeError}`,
      );
    }
    //  Обновляем БД в одной транзакции.
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.booking.update({
        where: { id: bookingId },
        data: {
          status: cancelledBy,
          cancelledAt: new Date(),
          cancellationReason: dto.reason ?? null,
        },
      });

      const refundStatus = stripeError
        ? 'REJECTED'
        : stripeRefund?.status === 'succeeded'
          ? 'PROCESSED'
          : 'REQUESTED'; // pending/requires_action → обновит webhook refund.updated

      const refundRecord = await tx.refund.create({
        data: {
          bookingId: booking.id,
          paymentId: payment.id,
          stripeRefundId: stripeRefund?.id ?? null,
          amount: refundAmount,
          currency: booking.currency,
          status: refundStatus,
          reason: dto.reason ?? null,
          adminNote: stripeError,
          processedAt: refundStatus === 'PROCESSED' ? new Date() : null,
        },
      });

      if (!stripeError) {
        const isFullRefund = refundAmount >= booking.totalAmount;
        await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: isFullRefund ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
          },
        });
      }

      await tx.notification.create({
        data: {
          userId: booking.guestId,
          type: 'REFUND_PROCESSED',
          channel: 'IN_APP',
          title: stripeError
            ? 'Бронь отменена, возврат не прошёл'
            : 'Бронь отменена',
          body: stripeError
            ? `Бронь #${booking.code} отменена. Возврат не удался: ${stripeError}. Свяжитесь с поддержкой.`
            : `Бронь #${booking.code} отменена. Возврат ${formatAmount(refundAmount, booking.currency)} обработан.`,
          data: { bookingId: booking.id, refundId: refundRecord.id },
        },
      });

      if (cancelledBy === 'CANCELLED_BY_GUEST') {
        await tx.notification.create({
          data: {
            userId: booking.hostId,
            type: 'BOOKING_CANCELLED',
            channel: 'IN_APP',
            title: 'Гость отменил бронь',
            body: `Бронь #${booking.code} отменена гостем.`,
            data: { bookingId: booking.id },
          },
        });
      }

      if (isAdmin) {
        await tx.auditLog.create({
          data: {
            actorId: actor.id,
            action: 'booking.cancel',
            entityType: 'Booking',
            entityId: booking.id,
            before: { status: booking.status },
            after: { status: cancelledBy },
          },
        });
      }

      this.logger.log(
        `Booking ${booking.id} cancelled as ${cancelledBy}${isAdmin ? ' (admin)' : ''}, refund=${refundAmount} ${booking.currency}, status=${refundStatus}`,
      );

      return updated;
    });
  }

  private calculateRefundAmount(
    booking: { totalAmount: number; checkIn: Date },
    isHost: boolean,
  ): number {
    if (isHost) return booking.totalAmount;

    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const checkIn = new Date(booking.checkIn);
    checkIn.setUTCHours(0, 0, 0, 0);

    const daysUntilCheckIn = Math.round(
      (checkIn.getTime() - today.getTime()) / (1000 * 60 * 60 * 24),
    );

    if (daysUntilCheckIn >= FULL_REFUND_DAYS_BEFORE_CHECKIN) {
      return booking.totalAmount;
    }
    return Math.floor(booking.totalAmount * 0.5);
  }
}
