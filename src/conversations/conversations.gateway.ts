import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { ConversationsService } from './conversations.service.js';
import { UserRole } from '../generated/prisma/client.js';

@WebSocketGateway({
  cors: {
    origin: process.env.FRONTEND_URL ?? 'http://localhost:3000',
    credentials: true,
  },
})
export class ConversationsGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(ConversationsGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(
    private readonly prisma: PrismaService,
    private readonly conversationsService: ConversationsService,
  ) {}

  // ============================================================
  // 1. ПОДКЛЮЧЕНИЕ — АУТЕНТИФИКАЦИЯ
  // ============================================================

  async handleConnection(client: Socket) {
    try {
      const token = client.handshake.auth?.token;
      if (!token) {
        this.logger.warn(`Connection ${client.id}: no token`);
        client.emit('connect_error', 'No auth token');
        client.disconnect();
        return;
      }

      // Better Auth: токен может быть sessionId.signature.
      // Проверь в БД: SELECT token FROM "Session" LIMIT 1.
      // Если там нет точки — убери split('.')[0].
      // const sessionToken = token.split('.')[0];

      const session = await this.prisma.session.findUnique({
        where: { token },
        include: { user: true },
      });

      if (!session || session.expiresAt < new Date()) {
        this.logger.warn(`Connection ${client.id}: invalid/expired session`);
        client.emit('connect_error', 'Invalid or expired session');
        client.disconnect();
        return;
      }

      if (
        session.user.status === 'DELETED' ||
        session.user.status === 'SUSPENDED'
      ) {
        this.logger.warn(
          `Connection ${client.id}: user ${session.userId} is ${session.user.status}`,
        );
        client.emit('connect_error', 'Account is suspended or deleted');
        client.disconnect();
        return;
      }

      // Сохраняем данные пользователя в socket.data
      client.data.userId = session.userId;
      client.data.role = session.user.role;
      client.data.name = session.user.name;

      // Подписываем на комнату пользователя (для персональных уведомлений)
      client.join(`user:${session.userId}`);

      this.logger.log(
        `Client connected: ${client.id} (user ${session.userId})`,
      );
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : 'Unknown error';
      this.logger.error(`Connection ${client.id} failed: ${msg}`);
      client.emit('connect_error', 'Connection failed');
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.log(
      `Client disconnected: ${client.id} (user ${client.data?.userId ?? 'unknown'})`,
    );
  }

  // ============================================================
  // 2. ПОДПИСКА НА ЧАТ
  // ============================================================

  @SubscribeMessage('join-conversation')
  async handleJoinConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody() conversationId: string,
  ) {
    if (!client.data.userId) {
      client.emit('error', 'Not authenticated');
      return;
    }

    try {
      // Проверяем, что чат существует и пользователь — участник.
      const membership = await this.prisma.conversationMember.findUnique({
        where: {
          conversationId_userId: {
            conversationId,
            userId: client.data.userId,
          },
        },
      });

      if (!membership) {
        client.emit('error', 'Not a member of this conversation');
        return;
      }

      client.join(`conversation:${conversationId}`);
      this.logger.log(
        `Client ${client.id} (user ${client.data.userId}) joined conversation ${conversationId}`,
      );

      client.emit('joined-conversation', { conversationId });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : 'Unknown error';
      this.logger.error(`join-conversation failed: ${msg}`);
      client.emit('error', 'Failed to join conversation');
    }
  }

  // ============================================================
  // 3. ОТПРАВКА СООБЩЕНИЯ
  // ============================================================

  @SubscribeMessage('send-message')
  async handleSendMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string; body: string },
  ) {
    if (!client.data.userId) {
      client.emit('error', 'Not authenticated');
      return;
    }

    if (!data?.conversationId || !data?.body?.trim()) {
      client.emit('error', 'conversationId and body are required');
      return;
    }

    try {
      const actor = {
        id: client.data.userId,
        role: client.data.role as UserRole,
      };

      // Переиспользуем ConversationsService.sendMessage:
      // он создаёт Message, обновляет lastMessageAt, шлёт Notification.
      const message = await this.conversationsService.sendMessage(
        data.conversationId,
        { body: data.body },
        actor,
      );

      // Broadcast в комнату чата — все участники, кто online, получат.
      this.server
        .to(`conversation:${data.conversationId}`)
        .emit('new-message', message);

      this.logger.log(
        `Message ${message.id} sent to conversation ${data.conversationId}`,
      );

      return message;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : 'Unknown error';
      this.logger.error(`send-message failed: ${msg}`);
      client.emit('error', msg);
    }
  }

  // ============================================================
  // 4. ОТПИСКА ОТ ЧАТА
  // ============================================================

  @SubscribeMessage('leave-conversation')
  handleLeaveConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody() conversationId: string,
  ) {
    client.leave(`conversation:${conversationId}`);
    this.logger.log(`Client ${client.id} left conversation ${conversationId}`);
    client.emit('left-conversation', { conversationId });
  }

  // ============================================================
  // 5. ПУБЛИЧНЫЙ МЕТОД ДЛЯ ДРУГИХ СЕРВИСОВ
  // ============================================================

  /**
   * Отправить событие в комнату пользователя (для уведомлений).
   * Можно вызывать из других сервисов, если инжектить gateway.
   */
  emitToUser(userId: string, event: string, payload: unknown) {
    this.server.to(`user:${userId}`).emit(event, payload);
  }
}
