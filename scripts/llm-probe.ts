import { errLine, installStreamGuards, outLine } from '../src/meta/cli.ts';
import { resolveConfig } from '../src/meta/config.ts';
import { selectLlmAdapter } from '../src/llm/select.ts';
import { DOCUMENT_END, DOCUMENT_START, LlmUnavailable } from '../src/llm/types.ts';

installStreamGuards();

/** The smallest schema that proves constrained decoding works end to end. */
const PROBE_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    doctype: { type: 'string' },
    note: { type: 'string' },
  },
  required: ['ok', 'doctype', 'note'],
  additionalProperties: false,
} as const;

const PROMPT = [
  'Antworte ausschliesslich mit JSON nach dem vorgegebenen Schema.',
  'Setze "ok" auf true, "doctype" auf den Typ des Dokuments und "note" auf eine kurze Bemerkung.',
  '',
  DOCUMENT_START,
  'Finanzamt München',
  'Bescheiddatum: 10.03.2026',
  'Bescheid über den Grundsteuermessbetrag',
  DOCUMENT_END,
].join('\n');

const config = resolveConfig();
const selection = await selectLlmAdapter(config);

if (selection.fellBack) {
  errLine(
    `No endpoint is serving the extraction model — F5.S1's fallback selected FixtureAdapter. ` +
      'Extraction quality is unmeasured for this run.',
  );
  if (selection.note !== undefined) errLine(`  ${selection.note}`);
} else if (selection.note !== undefined) {
  errLine(selection.note);
}

try {
  const completion = await selection.adapter.complete(PROMPT, PROBE_SCHEMA);
  outLine(
    JSON.stringify(
      {
        adapter: selection.adapter.name,
        mode: completion.mode,
        model: completion.model,
        endpoint: completion.endpoint ?? null,
        reachable: selection.reachable,
        repaired: completion.repaired,
        response: completion.value,
      },
      null,
      2,
    ),
  );
} catch (error) {
  if (error instanceof LlmUnavailable) {
    errLine(`LlmUnavailable: ${error.message}`);
    process.exit(1);
  }
  throw error;
}
