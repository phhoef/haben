import { type Discount, discountInput, TAX_TREATMENTS } from "@haben/core";
import type { NumberedConfirmationDocument } from "@haben/dokumente";
import { eq } from "drizzle-orm";
import type { EditorLine } from "../../../lib/editor-lines.ts";
import { saetzeNachWechsel } from "../../../lib/invoice.ts";
import { db, schema } from "../../db/index.ts";
import { loadCompany, standardTexte } from "../stammdaten/index.ts";
import { bestaetigungsWerte, fillTemplate } from "./beleg-platzhalter.ts";
import { confirmationCancellations } from "./confirmation-cancelled.ts";
import { deliveryStatusByConfirmation } from "./delivery-notes-list.ts";
import { OrderConfirmationError } from "./order-confirmations.ts";
import { referencesOfDocument } from "./order-references.ts";
import { ohneWertePflichtfelder } from "./pflichtfeld-pruefung.ts";

/*
 * Kopie einer festgeschriebenen Auftragsbestätigung (#4722): Vorbelegung des Formulars, gespeichert wird erst beim
 * Festschreiben. Ein Bezug zu Original, Angebot, Lieferscheinen und Rechnungen entsteht nicht.
 */

type Zeile = NumberedConfirmationDocument["lines"][number];

const rabatt = (discount: Discount, currency: string) => (discount.kind === "betrag" ? `${discountInput(discount)} ${currency}` : discountInput(discount));

/** Was das Original hat und das Formular nicht kennt; es soll nicht still verloren gehen */
function notCopied(doc: NumberedConfirmationDocument, kleinunternehmer: boolean, contactLanguage: string): string[] {
  const currency = doc.currency ?? "EUR";
  const treatment = doc.taxTreatment ?? "regulaer";
  return [
    doc.discount && `Gesamtrabatt ${rabatt(doc.discount, currency)}`,
    treatment !== (kleinunternehmer ? "kleinunternehmer" : "regulaer") && `Umsatzsteuer „${TAX_TREATMENTS[treatment].label}“, prüfe die Steuersätze`,
    currency !== "EUR" && `Währung ${currency}, die Preise gelten jetzt in Euro`,
    (doc.language ?? "de") !== contactLanguage && `Sprache ${doc.language === "en" ? "Englisch" : "Deutsch"}`,
    doc.deliveryAddress && "Lieferanschrift",
    doc.buyer.ansprechpartner && `Ansprechpartner ${doc.buyer.ansprechpartner.name}`,
    doc.paymentPlan?.length && "Zahlungsplan",
    doc.groupedNumbering && "gegliederte Nummerierung",
  ].filter((punkt): punkt is string => Boolean(punkt));
}

/** Position wie im Editor; Art und Angebotsposition gehören zum Angebot */
const editorLine = (line: Zeile) =>
  ({
    description: line.description,
    detail: line.detail ?? "",
    itemNumber: line.itemNumber ?? "",
    quantity: line.quantity,
    unit: line.unit,
    unitPrice: line.unitPrice,
    taxRate: line.taxRate as EditorLine["taxRate"],
    discount: line.discount ?? null,
    arbeitskosten: line.arbeitskosten ?? false,
    arbeitsanteil: line.arbeitsanteil ?? null,
    heading: line.heading ?? "",
    textAfter: line.textAfter ?? "",
    subtotalAfter: line.subtotalAfter ?? false,
    hidePrice: line.hidePrice ?? false,
  }) satisfies EditorLine;

/**
 * Kopf- und Fußtext: Gespeichert sind sie mit eingesetzten Werten. Ergibt der heutige Standard mit denselben Werten denselben
 * Text, gilt er mit seinen Platzhaltern; sonst bleibt der Text, und `stale` sagt, dass er Nummer, Datum oder Betrag des Originals nennt.
 */
function copiedTexts(doc: NumberedConfirmationDocument, standard: { kopf: string; fuss: string }) {
  const werte = bestaetigungsWerte(doc);
  const text = (gespeichert: string, vorlage: string) => (vorlage && fillTemplate(vorlage, werte) === gespeichert ? vorlage : gespeichert);
  const intro = text(doc.intro ?? "", standard.kopf);
  const note = text(doc.note ?? "", standard.fuss);
  const stale = [werte.nummer, werte.datum, werte.betrag].some((wert) => intro.includes(wert) || note.includes(wert));
  return { intro, note, stale };
}

export async function confirmationCopy(id: string) {
  const table = schema.orderConfirmations;
  const [row] = await db
    .select({
      number: table.number,
      document: table.document,
      quoteId: table.quoteId,
      contactId: table.contactId,
      contactName: schema.contacts.name,
      archivedAt: schema.contacts.archivedAt,
      language: schema.contacts.language,
    })
    .from(table)
    .innerJoin(schema.contacts, eq(schema.contacts.id, table.contactId))
    .where(eq(table.id, id));
  if (!row) throw new OrderConfirmationError("Auftragsbestätigung nicht gefunden.");
  const doc = row.document;
  const [{ kleinunternehmer }, standard, cancellations, delivery] = await Promise.all([
    loadCompany(),
    standardTexte("auftragsbestaetigung", null),
    confirmationCancellations(db, [id]),
    deliveryStatusByConfirmation([id]),
  ]);
  const cancelled = cancellations.has(id);
  const lines = saetzeNachWechsel(doc.lines.map(editorLine), doc.taxTreatment ?? "regulaer", kleinunternehmer ? "kleinunternehmer" : "regulaer", "kunde");
  return {
    id,
    number: row.number,
    contactId: row.archivedAt ? null : row.contactId,
    /** Kunde, der sich nicht übernehmen lässt, weil er archiviert ist */
    archivedContact: row.archivedAt ? row.contactName : null,
    // Werte der Pflichtfelder wie Seriennummern gehören zur Lieferung; nach dem Storno ersetzt die Kopie den Auftrag und behält sie
    lines: cancelled ? lines : await ohneWertePflichtfelder(db, lines),
    priceMode: doc.priceMode ?? ("netto" as const),
    ...copiedTexts(doc, standard),
    references: referencesOfDocument(doc.references),
    serviceFrom: (cancelled && doc.serviceFrom) || "",
    serviceTo: (cancelled && doc.serviceTo) || "",
    notCopied: notCopied(doc, kleinunternehmer, row.archivedAt ? "de" : row.language),
    /** Nach dem Storno lässt sich die Menge auch am Angebot neu bestätigen */
    cancelledQuoteId: cancelled ? row.quoteId : null,
    /** Ein Teil ist schon geliefert, die Mengen der Kopie sind die ursprünglichen */
    restCancelled: delivery.get(id) === "restCancelled",
  };
}
