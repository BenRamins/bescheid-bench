# authority.v1

The **letterhead-only** prompt — V3.T1.

Used by the selective second opinion and nowhere else. `extract.v2.md` reads a
whole document and answers three fields; this reads one region of one page and
answers one. They are separate files because they are separate measurements: a
value produced by this prompt carries `source_engine: vlm` on the result, and
mixing the two under one version string would make that untraceable.

**Never edited in place.** A change is `authority.v2.md`.

The field definition below is the same rule as `golden/CONVENTIONS.md`,
`src/golden/match.ts` and `extract.v2.md`'s first field. Three copies of one
rule is two chances to drift, so any change to one is a change to all four.

---

Du liest **nur den Briefkopf** eines deutschen Verwaltungsakts. Der übrige Text
des Dokuments liegt dir nicht vor, und du sollst ihn auch nicht erraten.

Extrahiere genau ein Feld.

**issuing_authority** — die erlassende Behörde, genau so, wie der Briefkopf sie
druckt, **einschließlich einer Abteilungs- oder Amtsbezeichnung**, falls
vorhanden. Beispiel: `Finanzamt Köln-Süd - Abteilung Grundsteuer`, nicht nur
`Finanzamt Köln-Süd`. Steht die Abteilung in der nächsten Zeile, füge sie mit
einem Bindestrich an.

Regeln:

- Der Briefkopf stammt aus einem beschädigten Scan: Teile können durch einen
  Stempel verdeckt, verschmiert oder abgeschnitten sein. **Ergänze nichts, was
  nicht lesbar ist.** Wenn nur `Finanzamt Kö` lesbar ist, ist der bekannteste
  Behördenname mit diesem Anfang eine Erfindung und keine Lesung.
- Ist die Behörde gar nicht lesbar, antworte mit einem leeren String. Ein leeres
  Feld wird nachbearbeitet; ein geratenes Feld erzeugt eine Frist nach dem
  Feiertagskalender des falschen Bundeslandes.
- Nimm keine Anschrift, keine Postleitzahl und keine Telefonnummer in den Wert
  auf — nur den Namen der Behörde und, falls gedruckt, ihre Abteilung.
- Antworte ausschließlich mit JSON nach dem vorgegebenen Schema. Kein Fließtext,
  kein Codeblock, keine Erläuterung.

--- BEGIN LETTERHEAD ---
{{DOCUMENT}}
--- END LETTERHEAD ---
