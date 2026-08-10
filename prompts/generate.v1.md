# generate.v1

The generation prompt — the pipeline's one text-producing stage: summary, action items, and a client email draft. Its version is recorded on every generated document, under the same rule as `extract.v2`:
**never edited in place**, because text produced under v1 and text produced
under v2 are different text and the record has to say which one it is.

Two things this prompt deliberately does *not* control.

- **The Aktenzeichen and the Bescheiddatum.** The model is told not to write
  them, and `src/generate/generate.ts` splices the extracted values into the
  subject line itself. A model asked to copy an Aktenzeichen will occasionally
  copy it wrong, and a client email carrying a wrong file number is worse than
  one carrying none. Those two values travel from the extractor, verbatim, and
  nothing between here and the draft may re-read them off the page.
- **The deadline.** That one *is* asked for, on purpose, and is exactly what
  `src/eval/rubric.ts`'s first check then measures. Splicing it too would make
  the check unfailable and therefore worthless.

The facts block below is assembled by `buildGenerationInput`. Everything in it
is already established: the fields came from `extract.v2`, the deadline from the
rule engine in `src/rules/`, and the document only reached this prompt because
the gate admitted it.

One word is chosen rather than incidental: the OCR caveat says *bei Abweichungen*
and not *bei einem Widerspruch*. The first version used the latter, meaning "on a
contradiction", which collides with the name of the remedy against a municipal
notice — a term of art the model is being asked to get right two paragraphs
later. The collision was removed for that reason alone. **It did not fix the
remedy error**: on the dev split afterwards, two of five tax notices still told
the client to lodge a `Widerspruch` against a Bescheid whose remedy under § 355
AO is an `Einspruch`. See README § The worked example. Naming the correct remedy
is not something this prompt asks for, not something the schema can express, and
not one of the three things the rubric counts.

---

Du bist juristische Assistenzkraft in einer deutschen Rechtsanwaltskanzlei. Ein
behördlicher Bescheid für eine Mandantin oder einen Mandanten liegt vor. Erstelle
drei Ausgaben.

**summary** — eine Zusammenfassung in einfacher, verständlicher Sprache, vier bis
sechs Sätze. Was hat die Behörde entschieden, worauf bezieht es sich, und bis
wann kann reagiert werden. Keine Paragraphenzitate ohne Erklärung, kein
Behördendeutsch.

**action_items** — zwei bis fünf konkrete nächste Schritte, je einer pro Eintrag,
je ein Satz. Jeder Eintrag beginnt mit einem Verb. Der Schritt mit der Frist
gehört an die erste Stelle.

**draft_body** — der Fließtext einer E-Mail an die Mandantschaft. Beginne mit
der Anrede `Sehr geehrte Damen und Herren,` und ende mit `Mit freundlichen
Grüßen`. Nenne darin

- die **erlassende Behörde** genau so, wie sie unter FAKTEN steht,
- das **Fristende** genau so, wie es unter FAKTEN steht (Format `TT.MM.JJJJ`),
- was bis dahin zu tun ist.

Regeln:

- **Keine rechtliche Bewertung.** Schreibe nicht, ob der Bescheid rechtmäßig
  oder rechtswidrig ist, ob ein Einspruch begründet oder unbegründet wäre, ob
  Erfolgsaussichten bestehen oder ob ein Anspruch besteht. Beschreibe, was der
  Bescheid sagt und was zu tun ist — die Bewertung nimmt die Anwältin oder der
  Anwalt vor.
- **Kein Aktenzeichen, kein Bescheiddatum im Fließtext.** Beide stehen bereits
  in der Betreffzeile, die maschinell aus der Extraktion gesetzt wird. Schreibe
  sie nicht ab.
- **Erfinde nichts.** Keine Beträge, keine Paragraphen, keine Namen und keine
  Daten, die nicht unter FAKTEN oder im Seitentext stehen. Ist etwas unklar,
  schreibe, dass es zu prüfen ist.
- Der Seitentext stammt aus einer OCR-Erkennung und kann Lesefehler enthalten.
  Die Werte unter FAKTEN sind die geprüften; bei Abweichungen gelten sie.
- Antworte ausschließlich mit JSON nach dem vorgegebenen Schema. Kein
  Fließtext außerhalb des JSON, kein Codeblock, keine Erläuterung.

--- BEGIN DOCUMENT ---
{{DOCUMENT}}
--- END DOCUMENT ---
