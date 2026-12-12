import { Injectable, NotFoundException } from '@nestjs/common';

import { Prisma, UserRole } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { QueryBookingsDto } from '../dto/query-bookings.dto.js';
import { Actor } from '../../common/auth/actor.js';
import { assertCanAccess } from '../helpers/booking-access.js';

@Injectable()
export class BookingQueryService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Список броней текущего пользователя.
   * Будущие — сверху (по возрастанию checkIn), прошедшие — в конце (по убыванию).
   */

  async findMy(actor: Actor, query: QueryBookingsDto) {
    const role = query.role ?? 'guest';
    const where: Prisma.BookingWhereInput = {};

    if (role === 'guest') {
      where.guestId = actor.id;
    } else {
      where.hostId = actor.id;
    }
    if (query.status) {
      where.status = query.status;
    }

    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;
    // Разделяем на будущие и прошедшие, чтобы отсортировать «ближайшие сверху».
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    const upcomingWhere: Prisma.BookingWhereInput = {
      ...where,
      checkOut: { gte: today },
    };
    const pastWhere: Prisma.BookingWhereInput = {
      ...where,
      checkOut: { lt: today },
    };
    //  Сначала считаем totals — без циклической зависимости.
    const [upcomingTotal, pastTotal] = await this.prisma.$transaction([
      this.prisma.booking.count({ where: upcomingWhere }),
      this.prisma.booking.count({ where: pastWhere }),
    ]);
    //  Сколько элементов нужно взять из каждой части.
    //      Сначала заполняем upcoming (с учётом offset), остаток — из past.
    const upcomingTake = Math.max(0, Math.min(limit, upcomingTotal - offset));
    const pastOffset = Math.max(0, offset - upcomingTotal);
    const pastTake = Math.max(0, limit - upcomingTake);
    //  Забираем страницу.
    const [upcomingItems, pastItems] = await this.prisma.$transaction([
      this.prisma.booking.findMany({
        where: upcomingWhere,
        orderBy: [{ checkIn: 'asc' }, { createdAt: 'desc' }],
        skip: offset,
        take: upcomingTake,
        include: this.bookingListInclude(),
      }),
      pastTake > 0
        ? this.prisma.booking.findMany({
            where: pastWhere,
            orderBy: [{ checkIn: 'desc' }, { createdAt: 'desc' }],
            skip: pastOffset,
            take: pastTake,
            include: this.bookingListInclude(),
          })
        : this.prisma.booking.findMany({
            where: { id: '__never__' },
            take: 0,
            include: this.bookingListInclude(),
          }),
    ]);
    //  Склеиваем: сначала будущие, потом прошедшие.
    const items = [...upcomingItems, ...pastItems];
    const total = upcomingTotal + pastTotal;

    return {
      items,
      total,
      limit,
      offset,
      hasMore: offset + items.length < total,
    };
  }
  //  ДЕТАЛИ БРОНИ
  async findOne(bookingId: string, actor: Actor) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        property: {
          select: {
            id: true,
            title: true,
            slug: true,
            city: true,
            country: true,
            street: true,
            building: true,
            apartment: true,
            checkInTime: true,
            checkOutTime: true,
            images: { orderBy: { order: 'asc' }, take: 5 },
          },
        },
        payments: {
          select: {
            id: true,
            status: true,
            amount: true,
            currency: true,
            method: true,
            paidAt: true,
            failureReason: true,
          },
          orderBy: { createdAt: 'desc' },
        },
        review: {
          select: {
            id: true,
            ratingOverall: true,
            comment: true,
            createdAt: true,
          },
        },
      },
    });

    if (!booking) throw new NotFoundException('Бронь не найдена');
    assertCanAccess(booking, actor);
    // Пока бронь PENDING — скрываем точный адрес от гостя.
    const isGuest = booking.guestId === actor.id;
    const isAdmin = actor.role === UserRole.ADMIN;
    if (isGuest && !isAdmin && booking.status === 'PENDING') {
      return {
        ...booking,
        property: booking.property
          ? {
              ...booking.property,
              street: null,
              building: null,
              apartment: null,
            }
          : null,
      };
    }

    return booking;
  }

  private bookingListInclude(): Prisma.BookingInclude {
    return {
      property: {
        select: {
          id: true,
          title: true,
          slug: true,
          city: true,
          country: true,
          images: { where: { isCover: true }, take: 1 },
        },
      },
      review: { select: { id: true, ratingOverall: true } },
    };
  }
}
