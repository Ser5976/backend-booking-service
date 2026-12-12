import { Module } from '@nestjs/common';
import { BookingsService } from './bookings.service.js';
import { BookingsController } from './bookings.controller.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { AvailabilityModule } from '../availability/availability.module.js';
import { PricingModule } from '../pricing/pricing.module.js';
import { StripeModule } from '../stripe/stripe.module.js';

import { BookingCreateService } from './services/booking-create.service.js';
import { BookingPaymentService } from './services/booking-payment.service.js';
import { BookingCancelService } from './services/booking-cancel.service.js';
import { BookingQueryService } from './services/booking-query.service.js';

@Module({
  imports: [PrismaModule, AvailabilityModule, PricingModule, StripeModule],
  controllers: [BookingsController],
  providers: [
    BookingsService,
    BookingCreateService,
    BookingPaymentService,
    BookingCancelService,
    BookingQueryService,
  ],
  exports: [BookingsService, BookingPaymentService],
})
export class BookingsModule {}
