import { NotFoundException } from '@nestjs/common';
import { UserRole } from '../../generated/prisma/client.js';
import { Actor } from '../../common/auth/actor.js';

/**
 * Проверка доступа к брони: гость, хост или админ.
 * Иначе — 404, чтобы не раскрывать существование чужой брони.
 */
export function assertCanAccess(
  booking: { guestId: string; hostId: string },
  actor: Actor,
): void {
  const allowed =
    booking.guestId === actor.id ||
    booking.hostId === actor.id ||
    actor.role === UserRole.ADMIN;
  if (!allowed) {
    throw new NotFoundException('Бронь не найдена');
  }
}
