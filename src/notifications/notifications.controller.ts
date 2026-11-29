import {
  Controller,
  Get,
  Patch,
  Post,
  Param,
  Query,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Roles, Session } from '@thallesp/nestjs-better-auth';
import type { UserSession } from '@thallesp/nestjs-better-auth';

import { NotificationsService } from './notifications.service.js';
import { toActor } from '../common/auth/actor.js';

@Controller('notifications')
export class NotificationsController {
  constructor(private readonly service: NotificationsService) {}

  // ============================================================
  // СПИСОК
  // ============================================================

  /**
   * GET /notifications?limit=20&offset=0&unreadOnly=false
   * Список IN_APP-уведомлений текущего пользователя.
   *
   * ВАЖНО: @Session() первым — иначе TS1016
   * (обязательный параметр после опциональных).
   */
  @Get()
  @Roles(['GUEST', 'HOST', 'ADMIN'])
  list(
    @Session() session: UserSession,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Query('unreadOnly') unreadOnly?: string,
  ) {
    return this.service.list(toActor(session.user), {
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
      unreadOnly: unreadOnly === 'true',
    });
  }

  // ============================================================
  // СЧЁТЧИК НЕПРОЧИТАННЫХ
  // ============================================================

  /**
   * GET /notifications/unread-count
   * Возвращает { unreadCount: number } — для бейджа.
   *
   * ВАЖНО: этот маршрут должен идти ДО @Patch(':id/read'),
   * иначе NestJS может матчить 'unread-count' как :id.
   * На самом деле @Get и @Patch — разные методы, конфликта нет,
   * но для читаемости — статические маршруты выше.
   */
  @Get('unread-count')
  @Roles(['GUEST', 'HOST', 'ADMIN'])
  unreadCount(@Session() session: UserSession) {
    return this.service.unreadCount(toActor(session.user));
  }

  // ============================================================
  // ОТМЕТИТЬ ПРОЧИТАННЫМ
  // ============================================================

  /**
   * PATCH /notifications/:id/read
   * Отметить одно уведомление прочитанным (идемпотентно).
   */
  @Patch(':id/read')
  @Roles(['GUEST', 'HOST', 'ADMIN'])
  @HttpCode(HttpStatus.OK)
  markRead(
    @Session() session: UserSession,
    @Param('id') notificationId: string,
  ) {
    return this.service.markRead(notificationId, toActor(session.user));
  }

  // ============================================================
  // ОТМЕТИТЬ ВСЕ ПРОЧИТАННЫМИ
  // ============================================================

  /**
   * POST /notifications/read-all
   * Отметить все непрочитанные IN_APP-уведомления прочитанными.
   */
  @Post('read-all')
  @Roles(['GUEST', 'HOST', 'ADMIN'])
  @HttpCode(HttpStatus.OK)
  markAllRead(@Session() session: UserSession) {
    return this.service.markAllRead(toActor(session.user));
  }
}
