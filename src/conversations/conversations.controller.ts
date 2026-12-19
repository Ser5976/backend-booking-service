import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Query,
  Body,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Roles, Session } from '@thallesp/nestjs-better-auth';
import type { UserSession } from '@thallesp/nestjs-better-auth';

import { ConversationsService } from './conversations.service.js';
import { CreateConversationDto } from './dto/create-conversation.dto.js';
import { SendMessageDto } from './dto/send-message.dto.js';
import { QueryMessagesDto } from './dto/query-messages.dto.js';
import { toActor } from '../common/auth/actor.js';

@Controller('conversations')
export class ConversationsController {
  constructor(private readonly service: ConversationsService) {}

  // ============================================================
  // СОЗДАТЬ ЧАТ
  // ============================================================

  /**
   * POST /conversations { bookingId }
   * Создать чат по брони (идемпотентно).
   */
  @Post()
  @Roles(['GUEST', 'HOST', 'ADMIN'])
  @HttpCode(HttpStatus.OK)
  create(@Body() dto: CreateConversationDto, @Session() session: UserSession) {
    return this.service.create(dto, toActor(session.user));
  }

  // ============================================================
  // СПИСОК ЧАТОВ
  // ============================================================

  /**
   * GET /conversations
   * Список чатов текущего пользователя.
   */
  @Get()
  @Roles(['GUEST', 'HOST', 'ADMIN'])
  list(@Session() session: UserSession) {
    return this.service.list(toActor(session.user));
  }

  // ============================================================
  // СООБЩЕНИЯ
  // ============================================================

  /**
   * GET /conversations/:id/messages?limit=50&offset=0
   * Сообщения чата (новые сверху).
   */
  @Get(':id/messages')
  @Roles(['GUEST', 'HOST', 'ADMIN'])
  messages(
    @Session() session: UserSession,
    @Param('id') conversationId: string,
    @Query() query: QueryMessagesDto,
  ) {
    return this.service.messages(conversationId, query, toActor(session.user));
  }

  // ============================================================
  // ОТПРАВИТЬ СООБЩЕНИЕ
  // ============================================================

  /**
   * POST /conversations/:id/messages { body }
   * Отправить сообщение в чат.
   */
  @Post(':id/messages')
  @Roles(['GUEST', 'HOST', 'ADMIN'])
  sendMessage(
    @Session() session: UserSession,
    @Param('id') conversationId: string,
    @Body() dto: SendMessageDto,
  ) {
    return this.service.sendMessage(conversationId, dto, toActor(session.user));
  }

  // ============================================================
  // ОТМЕТИТЬ ПРОЧИТАННЫМ
  // ============================================================

  /**
   * PATCH /conversations/:id/read
   * Отметить чат прочитанным.
   */
  @Patch(':id/read')
  @Roles(['GUEST', 'HOST', 'ADMIN'])
  @HttpCode(HttpStatus.OK)
  markRead(
    @Session() session: UserSession,
    @Param('id') conversationId: string,
  ) {
    return this.service.markRead(conversationId, toActor(session.user));
  }
}
