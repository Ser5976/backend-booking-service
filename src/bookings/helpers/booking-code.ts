// Алфавит для генерации кода брони.
// Исключены похожие символы (0/O, 1/I/L), чтобы код было легко читать вслух.
const BOOKING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Человекочитаемый код брони: BK-2025-A3F9K2.
 * Уникальность гарантируется @unique в БД + ретрай в create().
 */
export function generateBookingCode(): string {
  const year = new Date().getUTCFullYear();
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix +=
      BOOKING_CODE_ALPHABET[
        Math.floor(Math.random() * BOOKING_CODE_ALPHABET.length)
      ];
  }
  return `BK-${year}-${suffix}`;
}
