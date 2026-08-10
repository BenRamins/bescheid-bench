import { errLine, installStreamGuards, outLine } from '../src/meta/cli.ts';
import { readAllResults } from '../src/extract/results.ts';
import { buildQueue, formatQueueLine, queueSummaryLine } from '../src/gate/queue.ts';
import { readLabels } from '../src/golden/labels.ts';
import { provenanceBanner } from '../src/eval/report.ts';
import { resolveConfig } from '../src/meta/config.ts';

installStreamGuards();

const config = resolveConfig();
const results = readAllResults(config);
const queue = buildQueue(results);

// stdout carries exactly one line per held document, so the queue can be piped
// into anything. Context goes to stderr.
errLine(provenanceBanner(readLabels()));
errLine(queueSummaryLine(queue.length, results.length, config.gateThreshold));

for (const entry of queue) outLine(formatQueueLine(entry));

if (queue.length === 0) errLine('nothing held — every document cleared the gate');
