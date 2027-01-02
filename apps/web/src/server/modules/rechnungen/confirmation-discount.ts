import { type Discount, discountBasis, roundHalfAwayFromZero } from "@haben/core";

/** Feste Rabattbeträge der Auftragsbestätigung anteilig auf ihre Rechnungen verteilen (#4707) */

interface OrderLine {
  position: number;
  quantity: number;
  unitPrice: number;
  taxRate: number;
  discount?: Discount | null | undefined;
}

const fixed = (value: number): Discount | null => (value ? { kind: "betrag", value } : null);

/**
 * Rabatte einer Rechnung über `chosen`, wenn `billed` schon berechnet ist: an der Position nach der Menge, beim Gesamtrabatt
 * nach dem Betrag der Positionen. Jede Rechnung bekommt den Zuwachs des gerundeten Anteils; ist alles berechnet, ergeben die
 * Anteile zusammen genau den vereinbarten Betrag. Mehr als bestätigt erhöht ihn nicht. Prozente gelten unverändert.
 */
export function discountsForPart(
  order: OrderLine[],
  documentDiscount: Discount | null | undefined,
  billed: (position: number) => number,
  chosen: Map<number, number>,
) {
  const upTo = (line: OrderLine, quantity: number) => Math.min(Math.max(quantity, 0), line.quantity);
  const before = (line: OrderLine) => upTo(line, billed(line.position));
  const after = (line: OrderLine) => upTo(line, billed(line.position) + (chosen.get(line.position) ?? 0));
  /** Rabatt der Position bis zu einer Menge */
  const share = ({ discount, quantity }: OrderLine, part: number): Discount | null =>
    discount?.kind === "betrag" ? fixed(roundHalfAwayFromZero((discount.value * part) / quantity)) : (discount ?? null);
  const lineDiscount = (line: OrderLine): Discount | null =>
    line.discount?.kind === "betrag" ? fixed((share(line, after(line))?.value ?? 0) - (share(line, before(line))?.value ?? 0)) : (line.discount ?? null);

  const basis = (part: (line: OrderLine) => number) =>
    [...discountBasis(order.map((line) => ({ ...line, quantity: part(line), discount: share(line, part(line)) }))).values()].reduce((sum, v) => sum + v, 0);
  const documentShare = (): Discount | null => {
    if (documentDiscount?.kind !== "betrag") return documentDiscount ?? null;
    const whole = basis((line) => line.quantity);
    const until = (amount: number) => (whole ? roundHalfAwayFromZero((documentDiscount.value * amount) / whole) : 0);
    return fixed(until(basis(after)) - until(basis(before)));
  };
  return { lines: new Map(order.map((line) => [line.position, lineDiscount(line)])), document: documentShare() };
}
