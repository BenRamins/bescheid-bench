import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { errLine, flagString, installStreamGuards, outLine, parseArgs } from '../src/meta/cli.ts';
import type { GoldenLabel } from '../src/contracts/label.ts';
import { digestOf } from '../src/corpus/fetch.ts';
import type { Manifest } from '../src/corpus/manifest.ts';
import {
  collectFromEndpoint,
  coverageOf,
  droppedFields,
  keptFields,
  oparlDocId,
  OPARL_ENDPOINTS,
  OPARL_REGISTRY,
  type OparlCandidate,
} from '../src/corpus/oparl.ts';
import { assignSplit } from '../src/corpus/split.ts';
import { writeLabels } from '../src/golden/labels.ts';
import { writeSeal } from '../src/golden/seal.ts';
import { corpusPaths, dataPaths, resolveConfig } from '../src/meta/config.ts';

installStreamGuards();

/**
 * `pnpm fetch:oparl` — R3.T1 and R3.T2.
 *
 * Queries municipal OParl endpoints, keeps the `Paper` objects that carry both
 * usable metadata and an attached PDF, downloads each PDF, and writes
 * `manifest.oparl.json` plus `golden/labels.oparl.jsonl`.
 *
 * **No label here is written by judgement.** `Paper.reference` becomes
 * `aktenzeichen`, `Paper.date` becomes `bescheid_date`, the `Body`'s own `name`
 * becomes `issuing_authority` — verbatim, from the publisher's database, beside
 * the PDF carrying the same values. Nobody reads a document. That is why the
 * provenance is `oparl-metadata` and not `human`, which locked decision 1
 * forbids the agent from ever writing.
 *
 * Idempotent: a document already on disk with the right hash is not re-fetched.
 */

const args = parseArgs();
const config = resolveConfig();
const paths = corpusPaths('oparl');
const perEndpoint = Number.parseInt(flagString(args, 'per-endpoint') ?? '8', 10);

outLine(`querying ${OPARL_ENDPOINTS.length} OParl endpoint(s), up to ${perEndpoint} papers each`);
outLine(`endpoint list: ${OPARL_REGISTRY}`);

const candidates: OparlCandidate[] = [];
const perEndpointCounts: { endpoint: string; municipality: string; found: number; error: string | null }[] = [];

for (const endpoint of OPARL_ENDPOINTS) {
  try {
    const found = await collectFromEndpoint(endpoint, { perEndpoint });
    candidates.push(...found);
    perEndpointCounts.push({
      endpoint: endpoint.slug,
      municipality: endpoint.municipality,
      found: found.length,
      error: null,
    });
    outLine(`  ${endpoint.slug}: ${found.length} usable paper(s)`);
  } catch (error) {
    // One endpoint down is not a run down. The count that matters is the total,
    // and it is reported honestly rather than padded from elsewhere.
    perEndpointCounts.push({
      endpoint: endpoint.slug,
      municipality: endpoint.municipality,
      found: 0,
      error: (error as Error).message,
    });
    errLine(`  ${endpoint.slug}: ${(error as Error).message}`);
  }
}

// R3.T3 — coverage measured over everything *fetched*, before any filtering.
// Measuring it after would compute the share of a set selected for carrying the
// values, which is 100% by construction and says nothing.
const coverage = coverageOf(candidates.map((candidate) => candidate.truth));
const kept = keptFields(coverage);
const dropped = droppedFields(coverage);

outLine('');
outLine('field coverage over fetched papers:');
for (const row of coverage) {
  outLine(
    `  ${row.field.padEnd(20)} ${row.populated}/${row.total} ` +
      `(${(row.share * 100).toFixed(1)}%) ${row.kept ? 'kept' : 'DROPPED — below 60%'}`,
  );
}

// A corpus row needs every kept field, because `GoldenLabel` requires all three
// values. Papers missing one are counted in the coverage figure above and then
// left out — which is the honest order: the denominator is what was fetched.
const complete = candidates.filter((candidate) =>
  kept.every((field) => candidate.truth[field] !== null),
);

outLine('');
outLine(`${complete.length} of ${candidates.length} fetched papers carry every kept field`);

mkdirSync(dataPaths(config).corpus, { recursive: true });

const rows: Manifest['documents'] = [];
const labels: GoldenLabel[] = [];
let fetched = 0;
let cached = 0;

// The manifest from a previous run, so a document already on disk is not
// downloaded again — R3.T1's "re-running fetches nothing new". These are live
// public services and re-pulling twenty PDFs to arrive at the same twenty
// hashes is discourteous as well as slow.
const previous = existsSync(paths.manifest)
  ? (JSON.parse(readFileSync(paths.manifest, 'utf8')) as Manifest)
  : null;
const knownHash = new Map(
  (previous?.documents ?? []).map((row) => [row.doc_id, row.expected_sha256]),
);

/**
 * The `labelled_at` a document already carries, keyed by `doc_id` **and** hash.
 *
 * A fresh `new Date()` on every fetch made re-running this script rewrite every
 * label and therefore change `golden/SEAL.oparl.md`'s `test_split_sha256` — the
 * digest is taken over the whole label JSON, timestamp included. A seal exists
 * to say "the test split changed, so a metric computed against it is stale". One
 * that moves every time the same 23 documents are fetched again says that
 * falsely, and a signal that cries wolf is worse than no signal.
 *
 * So a document whose bytes are unchanged keeps the timestamp it already had.
 * Re-fetching the same corpus is now byte-identical, seal included, and a
 * changed digest means what it claims to mean.
 */
const knownLabelledAt = new Map<string, string>();
if (existsSync(paths.labels)) {
  for (const line of readFileSync(paths.labels, 'utf8').split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const row = JSON.parse(line) as { doc_id?: string; sha256?: string; labelled_at?: string };
      if (row.doc_id !== undefined && row.sha256 !== undefined && row.labelled_at !== undefined) {
        knownLabelledAt.set(`${row.doc_id}:${row.sha256}`, row.labelled_at);
      }
    } catch {
      // A half-written line is not a reason to refuse; it just means no reuse.
    }
  }
}
const sealedAt = knownLabelledAt.size > 0 ? null : new Date().toISOString();

for (const candidate of complete) {
  const docId = oparlDocId(candidate.endpoint, candidate.paper);
  const target = join(dataPaths(config).corpus, `${docId}.pdf`);

  let bytes: Uint8Array;
  const expected = knownHash.get(docId);
  const onDisk =
    expected !== undefined && existsSync(target) ? new Uint8Array(readFileSync(target)) : null;

  if (onDisk !== null && digestOf(onDisk) === expected) {
    bytes = onDisk;
    cached += 1;
  } else {
    try {
      const response = await fetch(candidate.pdfUrl, {
        signal: AbortSignal.timeout(60_000),
        headers: {
          'user-agent': 'bescheid-bench/2 (research; local evaluation harness)',
        },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      errLine(`  ${docId}: ${(error as Error).message}`);
      continue;
    }
    writeFileSync(target, bytes);
    fetched += 1;
  }

  const digest = digestOf(bytes);

  rows.push({
    doc_id: docId,
    source_url: candidate.pdfUrl,
    expected_sha256: digest,
    // A council paper, classified correctly and out of domain by construction.
    doctype_hint: 'kommunale_vorlage',
    tier: 'clean',
  });

  labels.push({
    doc_id: docId,
    sha256: digest,
    source_url: candidate.pdfUrl,
    doctype: 'kommunale_vorlage',
    split: assignSplit(docId),
    fields: {
      issuing_authority: candidate.truth.issuing_authority!,
      aktenzeichen: candidate.truth.aktenzeichen!,
      bescheid_date: candidate.truth.bescheid_date!,
    },
    // Not a Verwaltungsakt: there is no statutory period, so null is the correct
    // label rather than an unlabelled one.
    expected_deadline: null,
    label_version: 'oparl.v1',
    // Unchanged bytes keep the timestamp they already had — see knownLabelledAt.
    labelled_at: knownLabelledAt.get(`${docId}:${digest}`) ?? new Date().toISOString(),
    provenance: 'oparl-metadata',
  });
}

const manifest: Manifest = {
  version: 1,
  provenance: 'oparl-metadata',
  generated_by: `pnpm fetch:oparl over ${OPARL_ENDPOINTS.length} endpoints from ${OPARL_REGISTRY}`,
  documents: rows,
};

writeFileSync(paths.manifest, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
writeLabels(labels, paths.labels, true);

const splits = { dev: 0, test: 0 };
for (const label of labels) splits[label.split] += 1;
writeFileSync(
  paths.splits,
  JSON.stringify(
    {
      algorithm: 'sha256(doc_id) big-endian mod 100; < 60 dev, else test',
      dev_share: 60,
      counts: splits,
      assignments: Object.fromEntries(labels.map((l) => [l.doc_id, l.split])),
    },
    null,
    2,
  ) + '\n',
  'utf8',
);

// Locked decision 2: the second corpus gets its own seal on the same rule, and
// its test half is sealed too.
// Re-sealing an unchanged corpus keeps the original sealed_at too, so the file
// is byte-identical and the digest below is the only thing that could move.
const previousSeal = existsSync(paths.seal)
  ? /^sealed_at:s*(.*)$/m.exec(readFileSync(paths.seal, 'utf8'))?.[1]?.trim()
  : undefined;
writeSeal(
  {
    labels,
    provenance: 'oparl-metadata',
    sealedAt: sealedAt ?? previousSeal ?? new Date().toISOString(),
  },
  paths.seal,
);

outLine('');
outLine(`${fetched} fetched, ${cached} cached — ${rows.length} document(s) in manifest.oparl.json`);
outLine(`splits: dev ${splits.dev}, test ${splits.test} (test half sealed, reads 0)`);
outLine(
  `municipalities: ${new Set(complete.map((c) => c.endpoint.municipality)).size} — ` +
    perEndpointCounts.map((p) => `${p.endpoint}:${p.found}`).join(' '),
);
if (dropped.length > 0) {
  outLine(
    `dropped field(s) below 60% coverage: ${dropped.map((d) => `${d.field} (${(d.share * 100).toFixed(1)}%)`).join(', ')}`,
  );
}
