import { mkdirSync, writeFileSync } from 'node:fs';
import { installStreamGuards, outLine } from '../src/meta/cli.ts';
import { buildSplits } from '../src/corpus/split.ts';
import { readManifest } from '../src/corpus/manifest.ts';
import { repoPaths } from '../src/meta/config.ts';

installStreamGuards();

const manifest = readManifest();
const splits = buildSplits(manifest.documents.map((row) => row.doc_id));

mkdirSync(repoPaths.goldenDir, { recursive: true });
writeFileSync(repoPaths.splits, JSON.stringify(splits, null, 2) + '\n', 'utf8');

outLine(`assigned ${manifest.documents.length} documents`);
outLine(`dev: ${splits.counts.dev}, test: ${splits.counts.test}`);
