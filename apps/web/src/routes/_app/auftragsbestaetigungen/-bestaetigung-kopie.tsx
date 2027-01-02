import { Link } from "@tanstack/react-router";
import type { NewConfirmation } from "./-bestaetigung-zustand.ts";

type Copy = NonNullable<NonNullable<NewConfirmation["direct"]>["copy"]>;

/** Woher die Vorbelegung kommt und was das Formular nicht übernimmt (#4722) */
export function KopieHinweis({ copy }: { copy: Copy }) {
  const pruefen = copy.notCopied.length > 0 || copy.missingContact !== null || copy.restCancelled || copy.stale;
  return (
    <div className={`banner ${pruefen ? "banner-warn" : "banner-info"}`} role="status">
      <div className="stack" style={{ gap: 4 }}>
        <span>
          Kopie von{" "}
          <Link to="/auftragsbestaetigungen/$id" params={{ id: copy.id }}>
            {copy.number}
          </Link>
          , ein neuer Auftrag ohne Bezug zum Original.
        </span>
        {copy.missingContact && (
          <span>
            {copy.missingContact.archived
              ? `Der Kunde „${copy.missingContact.name}“ ist archiviert. Wähle einen anderen oder stelle ihn wieder her.`
              : `„${copy.missingContact.name}“ ist kein Kunde mehr. Wähle einen anderen oder setze beim Kontakt den Haken „Kunde“.`}
          </span>
        )}
        {copy.restCancelled && <span>Ein Teil des Originals ist schon geliefert. Prüfe die Mengen.</span>}
        {copy.notCopied.length > 0 && <span>Nicht übernommen: {copy.notCopied.join("; ")}.</span>}
        {copy.stale && <span>Kopf- oder Fußtext nennt noch Angaben des Originals, etwa Nummer, Datum oder Leistungszeitraum.</span>}
        {copy.cancelledQuoteId && (
          <span>
            Gehört der Auftrag noch zum Angebot, bestätige die Menge stattdessen{" "}
            <Link to="/auftragsbestaetigungen/neu" search={{ angebot: copy.cancelledQuoteId }}>
              am Angebot neu
            </Link>
            .
          </span>
        )}
      </div>
    </div>
  );
}
