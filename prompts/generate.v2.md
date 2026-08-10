# generate.v2

`generate.v1` with one thing added: the **remedy** is now a stated fact rather
than something the model is left to infer.

Under v1, two of the five admitted tax notices on the dev split told the client
to lodge a `Widerspruch` against a Bescheid whose remedy under § 355 AO is an
`Einspruch`. The prompt never named the remedy, the schema could not express it,
and the rubric's three checks did not look — so twelve drafts scored 12/12 and
two of them were wrong. See README § 4.

The v1 header records an earlier attempt at the same error: the OCR caveat once
read *bei einem Widerspruch*, "on a contradiction", two paragraphs above asking
the model to get a remedy right. Removing the collision was correct and **did
not fix it**. What fixes it is telling the model the answer: `Angewandte Regel`
and `Statthafter Rechtsbehelf` both come from the rule engine, which derived
them from the statute, and the prompt below forbids the other remedy by name.

The pairing is deliberate. `src/rules/deadline.ts`'s `remedyForRuleApplied`
produces the value that reaches the FAKTEN block *and* the value
`src/eval/rubric.ts`'s fourth check grades the draft against — one function, so
the constraint and the check cannot drift apart. The check is not thereby
unfailable: it reads the model's output, and a model can ignore a constraint.
That is what makes the before-and-after count in README § 4 worth printing.

Two edits follow from that one and are worth naming, because neither is about
the remedy on its face. `draft_body` gains a fourth bullet, so the remedy is
required in the email rather than merely permitted. And the no-legal-conclusion
rule, which read *ob ein **Einspruch** begründet oder unbegründet wäre*, now
reads *ob ein **Rechtsbehelf**…*: a rule that names one remedy while the
constraint above forbids it on the municipal branch is a prompt arguing with
itself.

The rest is v1 verbatim, including the two things this prompt still does not
control:

- **The Aktenzeichen and the Bescheiddatum.** The model is told not to write
  them, and `src/generate/generate.ts` splices the extracted values into the
  subject line itself. A model asked to copy an Aktenzeichen will occasionally
  copy it wrong, and a client email carrying a wrong file number is worse than
  one carrying none.
- **The deadline.** That one *is* asked for, on purpose, and is exactly what
  `src/eval/rubric.ts`'s first check then measures. Splicing it too would make
  the check unfailable and therefore worthless.

The facts block is assembled by `buildGenerationInput`. Everything in it is
already established: the fields came from `extract.v2`, the deadline and the
remedy from the rule engine in `src/rules/`, and the document only reached this
prompt because the gate admitted it.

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
- den **statthaften Rechtsbehelf** genau so, wie er unter FAKTEN steht,
- was bis dahin zu tun ist.

Regeln:

- **Der Rechtsbehelf steht fest.** Unter FAKTEN steht `Statthafter
  Rechtsbehelf`. Dieser Wert ist aus der angewandten Regel abgeleitet und
  verbindlich. Verwende ausschließlich diese Bezeichnung. Steht dort
  `Einspruch`, dann schreibe niemals `Widerspruch`; steht dort `Widerspruch`,
  dann schreibe niemals `Einspruch`. Ein Einspruch richtet sich gegen einen
  Steuerbescheid (§ 355 AO), ein Widerspruch gegen einen Verwaltungsakt nach
  der VwGO (§ 70 VwGO) — die beiden sind nicht austauschbar, und die falsche
  Bezeichnung in einem Mandantenschreiben ist ein Fehler, auch wenn die Frist
  stimmt. Benutze das Wort `Widerspruch` auch nicht in seiner
  allgemeinsprachlichen Bedeutung; schreibe dafür `Abweichung`.
- **Keine rechtliche Bewertung.** Schreibe nicht, ob der Bescheid rechtmäßig
  oder rechtswidrig ist, ob ein Rechtsbehelf begründet oder unbegründet wäre, ob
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
