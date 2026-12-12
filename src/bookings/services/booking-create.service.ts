import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';

import { Prisma, UserRole } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AvailabilityService } from '../../availability/availability.service.js';
import { PricingService } from '../../pricing/pricing.service.js';
import { CreateBookingDto } from '../dto/create-booking.dto.js';
import { Actor } from '../../common/auth/actor.js';
import { generateBookingCode } from '../helpers/booking-code.js';

const PAYMENT_TIMEOUT_MINUTES = 30;
const BOOKING_CODE_RETRY_ATTEMPTS = 3;

@Injectable()
export class BookingCreateService {
  private readonly logger = new Logger(BookingCreateService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: AvailabilityService,
    private readonly pricing: PricingService,
  ) {}

  async create(dto: CreateBookingDto, actor: Actor) {
    // 1. Проверяем, что объявление существует и не удалено.
    const property = await this.prisma.property.findUnique({
      where: { id: dto.propertyId },
      include: {
        images: { where: { isCover: true }, take: 1 },
        host: { select: { id: true, name: true, image: true } },
      },
    });
    if (!property || property.deletedAt) {
      throw new NotFoundException('Объявление не найдено');
    }
    if (property.status !== 'PUBLISHED') {
      throw new BadRequestException('Объявление недоступно для бронирования');
    }
    if (property.hostId === actor.id) {
      throw new BadRequestException(
        'Нельзя бронировать собственное объявление',
      );
    }

    // 2. Базовая проверка дат.
    if (dto.checkIn >= dto.checkOut) {
      throw new BadRequestException('checkOut должен быть позже checkIn');
    }
    const today = new Date().toISOString().slice(0, 10);
    if (dto.checkIn < today) {
      throw new BadRequestException('Нельзя бронировать прошедшие даты');
    }

    // 3. Проверка вместимости (minNights/maxNights валидирует PricingService).
    if (property.maxGuests && dto.guests > property.maxGuests) {
      throw new BadRequestException(
        `Максимум гостей для этого объявления — ${property.maxGuests}`,
      );
    }

    // 4. Предварительная проверка занятости дат (вне транзакции).
    const unavailable = await this.availability.findUnavailableDatesInRange(
      dto.propertyId,
      dto.checkIn,
      dto.checkOut,
    );
    if (unavailable.size > 0) {
      throw new ConflictException(
        `Даты недоступны: ${[...unavailable].sort().join(', ')}`,
      );
    }

    // 5. Расчёт цены (PricingService валидирует minNights/maxNights).
    const price = await this.pricing.calculatePrice({
      propertyId: dto.propertyId,
      checkIn: dto.checkIn,
      checkOut: dto.checkOut,
      guests: dto.guests,
    });

    // 6. Данные гостя для снапшота и customer_email.
    const guest = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { id: true, email: true, name: true },
    });
    if (!guest) {
      throw new NotFoundException('Пользователь не найден');
    }

    // 7. Снапшоты — фиксируем состояние на момент бронирования.
    const propertySnapshot = {
      id: property.id,
      title: property.title,
      slug: property.slug,
      type: property.type,
      city: property.city,
      country: property.country,
      coverImage: property.images[0]?.url ?? null,
      checkInTime: property.checkInTime,
      checkOutTime: property.checkOutTime,
      host: property.host,
    };
    const guestSnapshot = {
      id: guest.id,
      email: guest.email,
      name: guest.name,
    };

    // 8. Транзакция с advisory lock и ретраем по P2002.
    // pg_advisory_xact_lock(hashtext(propertyId)) гарантирует,
    // что два параллельных create() на одно объявление выполняются последовательно.
    // Первый создаёт бронь, второй видит её в recheck и падает с 409.
    // Без лока была бы гонка: оба прошли бы recheck, оба создали бы бронь — и получили бы пересечение.
    for (let attempt = 0; attempt < BOOKING_CODE_RETRY_ATTEMPTS; attempt++) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${dto.propertyId}))`;
          const now = new Date();

          // Повторная проверка пересечения
          const recheck = await tx.booking.findMany({
            where: {
              propertyId: dto.propertyId,
              OR: [
                { status: 'CONFIRMED' },
                { status: 'PENDING', expiresAt: { gt: now } },
              ],
              checkIn: { lt: new Date(`${dto.checkOut}T00:00:00.000Z`) },
              checkOut: { gt: new Date(`${dto.checkIn}T00:00:00.000Z`) },
            },
            select: { id: true },
          });
          if (recheck.length > 0) {
            throw new ConflictException(
              'Даты только что были заняты. Попробуйте другие.',
            );
          }

          const booking = await tx.booking.create({
            data: {
              code: generateBookingCode(),
              propertyId: dto.propertyId,
              guestId: actor.id,
              hostId: property.hostId,
              checkIn: new Date(`${dto.checkIn}T00:00:00.000Z`),
              checkOut: new Date(`${dto.checkOut}T00:00:00.000Z`),
              nights: price.nights,
              guests: dto.guests,
              adults: dto.guests,
              children: dto.children ?? 0,
              infants: dto.infants ?? 0,
              status: 'PENDING',
              currency: property.currency,
              pricePerNight: price.pricePerNight,
              nightsTotal: price.nightsTotal,
              cleaningFee: price.cleaningFee,
              serviceFee: price.serviceFee,
              taxes: price.taxes,
              discount: price.discount,
              totalAmount: price.totalAmount,
              hostPayoutAmount: price.hostPayoutAmount,
              propertySnapshot,
              guestSnapshot,
              guestMessage: dto.guestMessage,
              expiresAt: new Date(
                Date.now() + PAYMENT_TIMEOUT_MINUTES * 60 * 1000,
              ),
            },
          });

          await tx.notification.create({
            data: {
              userId: property.hostId,
              type: 'BOOKING_CREATED',
              channel: 'EMAIL',
              title: 'Новая бронь',
              body: `Гость забронировал "${property.title}" на ${price.nights} ноч. Ожидает оплаты.`,
              data: { bookingId: booking.id },
            },
          });

          this.logger.log(
            `Booking created: id=${booking.id}, code=${booking.code}, total=${booking.totalAmount} ${booking.currency}`,
          );

          return booking;
        });
      } catch (e: unknown) {
        if (
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === 'P2002' &&
          attempt < BOOKING_CODE_RETRY_ATTEMPTS - 1
        ) {
          this.logger.warn(
            `Booking code collision, retry ${attempt + 1}/${BOOKING_CODE_RETRY_ATTEMPTS}`,
          );
          continue;
        }
        throw e;
      }
    }

    throw new BadRequestException(
      'Не удалось создать бронь, попробуйте ещё раз',
    );
  }
}
