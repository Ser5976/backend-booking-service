import { Injectable } from '@nestjs/common';
import { CreateBookingDto } from './dto/create-booking.dto.js';
import { QueryBookingsDto } from './dto/query-bookings.dto.js';
import { CancelBookingDto } from './dto/cancel-booking.dto.js';
import { Actor } from '../common/auth/actor.js';
import { BookingCreateService } from './services/booking-create.service.js';
import { BookingPaymentService } from './services/booking-payment.service.js';
import { BookingCancelService } from './services/booking-cancel.service.js';
import { BookingQueryService } from './services/booking-query.service.js';

@Injectable()
export class BookingsService {
  constructor(
    private readonly createService: BookingCreateService,
    private readonly paymentService: BookingPaymentService,
    private readonly cancelService: BookingCancelService,
    private readonly queryService: BookingQueryService,
  ) {}

  // Создание
  create(dto: CreateBookingDto, actor: Actor) {
    return this.createService.create(dto, actor);
  }

  // Оплата
  createCheckoutSession(bookingId: string, userId: string) {
    return this.paymentService.createCheckoutSession(bookingId, userId);
  }

  verifyPaymentBySession(sessionId: string, userId: string) {
    return this.paymentService.verifyPaymentBySession(sessionId, userId);
  }

  // Список / детали
  findMy(actor: Actor, query: QueryBookingsDto) {
    return this.queryService.findMy(actor, query);
  }

  findOne(bookingId: string, actor: Actor) {
    return this.queryService.findOne(bookingId, actor);
  }

  // Отмена
  cancel(bookingId: string, dto: CancelBookingDto, actor: Actor) {
    return this.cancelService.cancel(bookingId, dto, actor);
  }
}
