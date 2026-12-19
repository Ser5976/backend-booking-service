import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { Actor } from '../common/auth/actor.js';
import { UserRole } from '../generated/prisma/client.js';
import { CreateConversationDto } from './dto/create-conversation.dto.js';
import { SendMessageDto } from './dto/send-message.dto.js';
import { QueryMessagesDto } from './dto/query-messages.dto.js';

@Injectable()
export class ConversationsService {
  private readonly logger = new Logger(ConversationsService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ============================================================
  // 1. СОЗДАТЬ ЧАТ ПО БРОНИ
  // ============================================================

  /**
   * Создаёт чат для брони (идемпотентно).
   * Если чат уже есть — возвращает существующий.
   * Доступно только участнику брони (гость или хост).
   */
  async create(dto: CreateConversationDto, actor: Actor) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: dto.bookingId },
      select: {
        id: true,
        guestId: true,
        hostId: true,
        code: true,
      },
    });

    if (!booking) {
      throw new NotFoundException('Бронь не найдена');
    }

    // Только гость или хост могут создать чат по брони.
    const isParticipant =
      booking.guestId === actor.id || booking.hostId === actor.id;
    if (!isParticipant && actor.role !== UserRole.ADMIN) {
      throw new NotFoundException('Бронь не найдена');
    }

    // Идемпотентность: если чат уже есть — вернуть его.
    const existing = await this.prisma.conversation.findUnique({
      where: { bookingId: booking.id },
      include: {
        members: {
          include: {
            user: { select: { id: true, name: true, image: true } },
          },
        },
      },
    });

    if (existing) {
      return existing;
    }

    // Создаём чат + двух участников (гость и хост).
    const conversation = await this.prisma.conversation.create({
      data: {
        bookingId: booking.id,
        title: `Чат по брони #${booking.code}`,
        members: {
          create: [{ userId: booking.guestId }, { userId: booking.hostId }],
        },
      },
      include: {
        members: {
          include: {
            user: { select: { id: true, name: true, image: true } },
          },
        },
      },
    });

    this.logger.log(
      `Conversation created: id=${conversation.id}, bookingId=${booking.id}`,
    );

    return conversation;
  }

  // ============================================================
  // 2. СПИСОК ЧАТОВ ПОЛЬЗОВАТЕЛЯ
  // ============================================================

  /**
   * Список чатов, где пользователь — участник.
   * Сортировка: сначала с последним сообщением (lastMessageAt desc).
   * Для каждого: последнее сообщение + unreadCount.
   */
  async list(actor: Actor) {
    const conversations = await this.prisma.conversation.findMany({
      where: {
        members: { some: { userId: actor.id } },
      },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
      include: {
        members: {
          include: {
            user: { select: { id: true, name: true, image: true } },
          },
        },
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true,
            body: true,
            senderId: true,
            createdAt: true,
          },
        },
      },
    });

    // Для каждого чата считаем unreadCount:
    // сообщения, созданные после lastReadAt пользователя,
    // отправленные не им.
    const items = await Promise.all(
      conversations.map(async (conv) => {
        const myMembership = conv.members.find((m) => m.userId === actor.id);
        const lastReadAt = myMembership?.lastReadAt ?? null;

        const unreadCount = await this.prisma.message.count({
          where: {
            conversationId: conv.id,
            senderId: { not: actor.id },
            ...(lastReadAt ? { createdAt: { gt: lastReadAt } } : {}),
          },
        });

        // Собеседник — все участники, кроме меня.
        const interlocutors = conv.members
          .filter((m) => m.userId !== actor.id)
          .map((m) => m.user);

        return {
          id: conv.id,
          bookingId: conv.bookingId,
          title: conv.title,
          lastMessageAt: conv.lastMessageAt,
          lastMessage: conv.messages[0] ?? null,
          unreadCount,
          interlocutors,
        };
      }),
    );

    return { items };
  }

  // ============================================================
  // 3. СООБЩЕНИЯ ЧАТА
  // ============================================================

  /**
   * Сообщения чата с пагинацией.
   * Сортировка: новые сверху (createdAt desc).
   * Доступно только участнику чата.
   */
  async messages(
    conversationId: string,
    query: QueryMessagesDto,
    actor: Actor,
  ) {
    await this.assertMember(conversationId, actor);

    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;

    const [items, total] = await this.prisma.$transaction([
      this.prisma.message.findMany({
        where: { conversationId },
        orderBy: { createdAt: 'desc' },
        skip: offset,
        take: limit,
        include: {
          sender: { select: { id: true, name: true, image: true } },
        },
      }),
      this.prisma.message.count({ where: { conversationId } }),
    ]);

    return {
      items,
      total,
      limit,
      offset,
      hasMore: offset + items.length < total,
    };
  }

  // ============================================================
  // 4. ОТПРАВИТЬ СООБЩЕНИЕ
  // ============================================================

  /**
   * Отправить сообщение в чат.
   * Создаёт Message + обновляет Conversation.lastMessageAt +
   * уведомляет собеседника (NEW_MESSAGE, IN_APP).
   */
  async sendMessage(conversationId: string, dto: SendMessageDto, actor: Actor) {
    // Проверяем, что actor — участник чата.
    const membership = await this.assertMember(conversationId, actor);

    // Собеседник — все участники, кроме actor.
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      include: {
        members: {
          select: { userId: true },
        },
      },
    });

    if (!conversation) {
      throw new NotFoundException('Чат не найден');
    }

    const recipients = conversation.members
      .map((m) => m.userId)
      .filter((id) => id !== actor.id);

    // Транзакция: сообщение + lastMessageAt + уведомления.
    const message = await this.prisma.$transaction(async (tx) => {
      const created = await tx.message.create({
        data: {
          conversationId,
          senderId: actor.id,
          body: dto.body,
        },
        include: {
          sender: { select: { id: true, name: true, image: true } },
        },
      });

      await tx.conversation.update({
        where: { id: conversationId },
        data: { lastMessageAt: new Date() },
      });

      // Уведомляем получателей (IN_APP).
      if (recipients.length > 0) {
        await tx.notification.createMany({
          data: recipients.map((userId) => ({
            userId,
            type: 'NEW_MESSAGE',
            channel: 'IN_APP',
            title: 'Новое сообщение',
            body: `${actor.id === membership.userId ? 'Собеседник' : 'Собеседник'} написал(а): ${dto.body.slice(0, 100)}`,
            data: { conversationId, messageId: created.id },
          })),
        });
      }

      return created;
    });

    this.logger.log(
      `Message sent: id=${message.id}, conversationId=${conversationId}, senderId=${actor.id}`,
    );

    return message;
  }

  // ============================================================
  // 5. ОТМЕТИТЬ ЧАТ ПРОЧИТАННЫМ
  // ============================================================

  /**
   * Отметить чат прочитанным: обновляет ConversationMember.lastReadAt.
   * После этого unreadCount для этого пользователя = 0.
   */
  async markRead(conversationId: string, actor: Actor) {
    await this.assertMember(conversationId, actor);

    await this.prisma.conversationMember.update({
      where: {
        conversationId_userId: {
          conversationId,
          userId: actor.id,
        },
      },
      data: { lastReadAt: new Date() },
    });

    return { ok: true };
  }

  // ============================================================
  // ХЕЛПЕРЫ
  // ============================================================

  /**
   * Проверяет, что actor — участник чата.
   * Возвращает membership (нужен для sendMessage).
   * Иначе — 404 (не палим существование чужого чата).
   */
  private async assertMember(conversationId: string, actor: Actor) {
    const membership = await this.prisma.conversationMember.findUnique({
      where: {
        conversationId_userId: {
          conversationId,
          userId: actor.id,
        },
      },
    });

    if (!membership) {
      throw new NotFoundException('Чат не найден');
    }

    return membership;
  }
}
