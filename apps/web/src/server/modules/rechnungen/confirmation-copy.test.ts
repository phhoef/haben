import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseLine, toLineState } from "../../../lib/editor-lines.ts";
import { directInput } from "../../../routes/_app/auftragsbestaetigungen/-bestaetigung-zustand.ts";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/** Auftragsbestätigung kopieren (#4722): Vorbelegung des Formulars, ohne Bezug zum Original */
describe.skipIf(!testDatabaseUrl)("Auftragsbestätigung kopieren (Postgres)", () => {
  let rechnungen: typeof import("./index.ts");
  let contacts: typeof import("../stammdaten/contacts.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  const heute = "2026-10-05";
  let contactId: string;
  const monitor = {
    description: "Monitor",
    detail: "27 Zoll",
    itemNumber: "M-27",
    quantity: 10_000,
    unit: "Stk." as const,
    unitPrice: 25_000,
    taxRate: 1900 as const,
    discount: { kind: "prozent" as const, value: 1000 },
    heading: "Hardware",
  };
  const montage = { description: "Montage", quantity: 1_000, unit: "Psch." as const, unitPrice: 9_900, taxRate: 700 as const };

  beforeAll(async () => {
    sql = await setupTestDb();
    rechnungen = await import("./index.ts");
    contacts = await import("../stammdaten/contacts.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await leeren(sql)`truncate delivery_notes, delivery_note_drafts, order_confirmations, quote_choices, quote_lines, quotes,
      quote_number_counters, invoices, invoice_number_counters, journal_lines, journal_entries, contact_versions, contacts, company,
      order_confirmation_number_counters, delivery_note_number_counters, text_blocks cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, ust_id, bundesland, iban, bic, bank)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'DE123456789', 'BY',
              'DE89370400440532013000', 'COBADEFFXXX', 'Commerzbank')`;
    contactId = (
      await contacts.createContact(actor, {
        kundennummer: "",
        name: "Nordwerk Software GmbH",
        strasse: "Hafenstraße 5",
        plz: "20457",
        ort: "Hamburg",
        land: "DE",
        email: "",
        ustId: "ATU12345675",
        iban: "",
        leitwegId: "",
        defaultFormat: null,
      })
    ).id;
  });

  async function bestaetigen(extra: Record<string, unknown>) {
    const input = rechnungen.orderConfirmationInputSchema.parse({ issueDate: "2026-10-02", ...extra });
    return (await rechnungen.createOrderConfirmation(actor, input, heute, { id: crypto.randomUUID() })).confirmation;
  }
  const direkt = (extra: Record<string, unknown> = {}) => bestaetigen({ contactId, lines: [monitor, montage], ...extra });

  async function ausAngebot(extra: Record<string, unknown> = {}) {
    const draft = await rechnungen.createQuoteDraft(actor, {
      contactId,
      issueDate: "2026-10-01",
      validUntil: "2026-10-31",
      serviceFrom: null,
      serviceTo: null,
      note: "",
      lines: [monitor, montage],
      ...extra,
    } as never);
    const quote = await rechnungen.finalizeQuote(actor, draft.id);
    await rechnungen.setQuoteDecision(actor, quote.id, "angenommen");
    await sql`update quotes set decided_at = '2026-10-01T10:00:00+02:00' where id = ${quote.id}`;
    return { quote, confirmation: await bestaetigen({ quoteId: quote.id }) };
  }

  /** Die Kopie unverändert festschreiben, auf demselben Weg wie das Formular */
  async function festschreiben(copy: Awaited<ReturnType<typeof rechnungen.confirmationCopy>>) {
    const fields = { ...copy, contactId: copy.contactId ?? "", parsed: copy.lines.map((line) => parseLine(toLineState(line))) };
    return bestaetigen(directInput(fields as unknown as Parameters<typeof directInput>[0], copy.references, heute));
  }
  const dokument = async (id: string) => (await sql`select document, quote_id from order_confirmations where id = ${id}`)[0]!;
  const stornieren = (id: string) => rechnungen.cancelOrderConfirmation(actor, { id, reason: "" }, heute);

  it("übernimmt Kunde, Positionen, Texte und Referenzen; der Leistungszeitraum bleibt leer", async () => {
    const original = await direkt({
      intro: "Wie besprochen",
      note: "Danke",
      priceMode: "brutto",
      serviceFrom: "2026-10-06",
      serviceTo: "2026-10-07",
      buyerOrderReference: "Abruf 17",
      projectReference: "Halle 3",
    });
    const copy = await rechnungen.confirmationCopy(original.id);
    expect(copy).toMatchObject({ contactId, priceMode: "brutto", intro: "Wie besprochen", note: "Danke", serviceFrom: "", serviceTo: "", notCopied: [] });
    expect(copy).toMatchObject({ archivedContact: null, cancelledQuoteId: null, restCancelled: false, stale: false });
    const neu = await festschreiben(copy);
    const [alt, kopie] = [await dokument(original.id), await dokument(neu.id)];
    expect(neu.number).not.toBe(original.number);
    expect(kopie.document.lines).toEqual(alt.document.lines);
    expect(kopie.document.totals).toEqual(alt.document.totals);
    expect(kopie.document.references).toEqual({ buyerOrder: "Abruf 17", project: "Halle 3" });
  });

  it("aus einem Angebot entsteht ein neuer Auftrag, der am Angebot nicht zählt", async () => {
    const { quote, confirmation } = await ausAngebot();
    const copy = await rechnungen.confirmationCopy(confirmation.id);
    expect(copy.cancelledQuoteId).toBeNull();
    const neu = await dokument((await festschreiben(copy)).id);
    expect(neu.quote_id).toBeNull();
    expect(neu.document.quoteReference).toBeUndefined();
    expect(neu.document.lines).toMatchObject([
      { description: "Monitor", heading: "Hardware", discount: monitor.discount },
      { description: "Montage", taxRate: 700 },
    ]);
    expect(neu.document.lines[0].quotePosition).toBeUndefined();
    expect((await rechnungen.confirmationQuotePreview(quote.id)).lines.map((line) => line.confirmed)).toEqual([10_000, 1_000]);
  });

  it("behält nach dem Storno den Leistungszeitraum und nennt das Angebot", async () => {
    const { quote, confirmation } = await ausAngebot({ serviceFrom: "2026-10-06", serviceTo: "2026-10-07", contractReference: "RV-7" });
    await stornieren(confirmation.id);
    const copy = await rechnungen.confirmationCopy(confirmation.id);
    expect(copy).toMatchObject({ serviceFrom: "2026-10-06", serviceTo: "2026-10-07", cancelledQuoteId: quote.id, restCancelled: false });
    expect(copy.references.contractReference).toBe("RV-7");
  });

  it("weist nach einer Teillieferung auf die Mengen hin", async () => {
    const original = await direkt();
    const note = await rechnungen.createDeliveryNoteDraft(actor, original.id, heute, { lines: [{ position: 1, quantity: 4_000 }] });
    await rechnungen.finalizeDeliveryNote(actor, note.id);
    await stornieren(original.id);
    const copy = await rechnungen.confirmationCopy(original.id);
    expect(copy.restCancelled).toBe(true);
    expect(copy.lines[0]!.quantity).toBe(10_000);
  });

  it("lässt einen archivierten Kunden weg und nennt ihn", async () => {
    const original = await direkt();
    await sql`update contacts set archived_at = now() where id = ${contactId}`;
    expect(await rechnungen.confirmationCopy(original.id)).toMatchObject({ contactId: null, archivedContact: "Nordwerk Software GmbH" });
  });

  it("nennt, was das Formular nicht kennt", async () => {
    const { confirmation } = await ausAngebot({
      discount: { kind: "prozent", value: 500 },
      language: "en",
      deliveryAddress: { name: "Lager Süd", strasse: "Lagerweg 7", plz: "80331", ort: "München", land: "DE" },
    });
    expect((await rechnungen.confirmationCopy(confirmation.id)).notCopied).toEqual(["Gesamtrabatt 5 %", "Sprache Englisch", "Lieferanschrift"]);
    const fest = await direkt({ discount: { kind: "betrag", value: 5_000 } });
    expect((await rechnungen.confirmationCopy(fest.id)).notCopied).toEqual(["Gesamtrabatt 50,00 EUR"]);
  });

  it("setzt Positionen einer Behandlung mit festem Satz auf den Regelsatz und sagt es", async () => {
    await sql`update contacts set land = 'AT' where id = ${contactId}`;
    const original = await direkt({ taxTreatment: "reverse_charge", lines: [{ ...monitor, taxRate: 0 }] });
    const copy = await rechnungen.confirmationCopy(original.id);
    expect(copy.lines.map((line) => line.taxRate)).toEqual([1900]);
    expect(copy.notCopied).toEqual(["Umsatzsteuer „Dienstleistung, Kunde schuldet die Steuer (Reverse Charge)“, prüfe die Steuersätze"]);
  });

  it("nimmt beim Kleinunternehmer dessen Behandlung, ohne Hinweis", async () => {
    await sql`update company set kleinunternehmer = true`;
    const copy = await rechnungen.confirmationCopy((await direkt({ lines: [{ ...monitor, taxRate: 0 }] })).id);
    expect(copy.lines.map((line) => line.taxRate)).toEqual([0]);
    expect(copy.notCopied).toEqual([]);
  });

  it("setzt Platzhalter aus dem Standardtext wieder ein und meldet sonst einen Text mit der alten Nummer", async () => {
    const original = await direkt({ intro: "Auftrag {nummer} vom {datum}" });
    const copy = await rechnungen.confirmationCopy(original.id);
    expect(copy).toMatchObject({ intro: `Auftrag ${original.number} vom 02.10.2026`, stale: true });
    await sql`insert into text_blocks (name, kind, text, standard_fuer) values ('Auftrag', 'kopf', 'Auftrag {nummer} vom {datum}', 'auftragsbestaetigung')`;
    expect(await rechnungen.confirmationCopy(original.id)).toMatchObject({ intro: "Auftrag {nummer} vom {datum}", stale: false });
  });

  it("meldet eine unbekannte Bestätigung", async () => {
    await expect(rechnungen.confirmationCopy(crypto.randomUUID())).rejects.toThrow("Auftragsbestätigung nicht gefunden.");
  });
});
