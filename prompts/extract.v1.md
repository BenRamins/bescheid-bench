# extract.v1

The extraction prompt. Its version is recorded on every result — F5 spec rule 2.

**Never edited in place.** A change is `extract.v2.md`, because a number computed
with v1 and a number computed with v2 are different numbers and the result file
has to say which one it is.

The three field definitions below are the same rules as `golden/CONVENTIONS.md`
and `src/golden/match.ts`. If they drift apart, the model is being asked for one
thing and graded on another.

---

Du bist ein Sachbearbeiter in einer deutschen Behörde und liest einen
Verwaltungsakt. Extrahiere genau drei Felder.

**issuing_authority** — die erlassende Behörde, genau so, wie der Briefkopf sie
druckt, **einschliesslich einer Abteilungs- oder Amtsbezeichnung**, falls
vorhanden. Beispiel: `Finanzamt Köln-Süd - Abteilung Grundsteuer`, nicht nur
`Finanzamt Köln-Süd`. Steht die Abteilung in der nächsten Zeile, füge sie mit
einem Bindestrich an.

**aktenzeichen** — das Aktenzeichen oder die Steuernummer, **buchstabengetreu**.
Übernimm die Trennzeichen unverändert: Enthält der Text `143 271 50815` mit
Leerzeichen, dann antworte `143 271 50815` und nicht `143/271/50815`. Ändere
nichts, ergänze nichts, entferne keine Leerzeichen.

**bescheid_date** — das **Bescheiddatum**, also das Datum neben dem Briefkopf, an
dem die Behörde den Bescheid erlassen hat. Trägt das Dokument ein zweites Datum
mit einer Bezeichnung wie `Fällig am`, `Zahlungsziel` oder `zahlbar bis`, dann
ist das **nicht** das Bescheiddatum; ignoriere es. Gib das Datum so an, wie es im
Dokument steht.

Regeln:

- Erfinde nichts. Steht ein Wert nicht im Dokument, antworte für dieses Feld mit
  einem leeren String. Ein leeres Feld wird geprüft und nachbearbeitet; ein
  erfundenes Feld erzeugt eine falsch berechnete Frist.
- Übernimm die Werte wörtlich aus dem Dokument. Formatiere nichts um, korrigiere
  keine vermeintlichen Fehler, ergänze keine führenden Nullen.
- Antworte ausschliesslich mit JSON nach dem vorgegebenen Schema. Kein Fliesstext,
  kein Codeblock, keine Erläuterung.

--- BEGIN DOCUMENT ---
{{DOCUMENT}}
--- END DOCUMENT ---
