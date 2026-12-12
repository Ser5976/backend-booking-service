import { Prisma } from '../../generated/prisma/client.js';

/**
 * Форматирует сумму в минорных единицах (копейки/центы) в человекочитаемый вид.
 * TODO: для валют без минорных единиц (JPY) или с 3 знаками (KWD)
 *       нужна таблица minorUnits — сейчас предполагаем 2 знака.
 */
export function formatAmount(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat('ru-RU', {
      style: 'currency',
      currency,
    }).format(amount / 100);
  } catch {
    return `${amount / 100} ${currency}`;
  }
}

/**
 * Безопасно извлекает email гостя из JSON-снапшота.
 * guestSnapshot в Prisma имеет тип JsonValue и может быть чем угодно.
 */
export function extractGuestEmail(
  snapshot: Prisma.JsonValue | null,
): string | undefined {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return undefined;
  }
  const email = (snapshot as { email?: unknown }).email;
  return typeof email === 'string' ? email : undefined;
}
