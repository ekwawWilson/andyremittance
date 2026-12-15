import { Prisma } from '@prisma/client';

/**
 * Free-text search over transactions, run in the database so it covers every
 * record — not just the rows a page happens to have loaded.
 *
 * Each word must match somewhere (code, sender, receiver, or a multi-receiver /
 * partial-payment name; digits also match phone numbers), so "kofi mensah" finds Kofi Mensah
 * whichever name field each word lives in. Matching ignores case.
 */
export function buildTransactionSearch(raw: string | null | undefined): Prisma.TransactionWhereInput | null {
  const text = (raw ?? '').trim();
  if (!text) return null;

  // A query made only of phone characters ("024 123 4567", "+233-24…") is one
  // phone number, however it is spaced; search its digits as a single term.
  const isPhone = /^[+\d\s().-]+$/.test(text) && text.replace(/\D/g, '').length >= 3;
  const terms = isPhone
    ? [text.replace(/\D/g, '')]
    : text.split(/\s+/).filter(Boolean).slice(0, 6); // a handful of words keeps the query bounded

  const contains = (value: string) => ({ contains: value, mode: 'insensitive' as const });
  const person = (term: string, digitsOnly: boolean) => ({
    OR: digitsOnly
      ? [{ phone: contains(term) }]
      : [{ firstName: contains(term) }, { lastName: contains(term) }],
  });

  return {
    AND: terms.map((term) => {
      // Digits alone can be part of a code (A3008-…) or a phone number; anything
      // with letters is a code or a name, never a phone.
      const digitsOnly = /^\d+$/.test(term);
      const or: Prisma.TransactionWhereInput[] = [
        { transactionCode: contains(term) },
        { sender: { is: person(term, false) } },
        { receiver: { is: person(term, false) } },
        {
          transactionReceivers: {
            some: {
              OR: [
                { receiverName: contains(term) },
                { receiver: { is: person(term, false) } },
              ],
            },
          },
        },
        { subPayments: { some: { receiverName: contains(term) } } },
      ];
      if (digitsOnly && term.length >= 3) {
        or.push(
          { sender: { is: person(term, true) } },
          { receiver: { is: person(term, true) } },
          { transactionReceivers: { some: { receiverPhone: contains(term) } } },
          { subPayments: { some: { receiverPhone: contains(term) } } },
        );
      }
      return { OR: or };
    }),
  };
}
