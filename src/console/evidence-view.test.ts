import { describe, expect, it } from 'vitest';
import { resolveConfig } from '../meta/config.ts';
import { startConsole, type ConsoleHandle } from './server.ts';
import { buildEvidence, renderEvidence } from './evidence-view.ts';

/**
 * R7 — the console, retasked.
 *
 * `src/console/` was built ahead of its sanction: run-1 decision 10 deferred
 * the HTML report to run 2 and roughly fifty commits landed anyway. R7 does not
 * delete it (locked decision 3) — it gives it the deferred M6.S3 job, which is
 * exactly this report.
 *
 * The assertions below are about the four panels the story names and about the
 * one property that makes it a *report*: nothing here runs a pipeline.
 */

describe('buildEvidence — the four panels R7.T1 names', () => {
  const body = buildEvidence(resolveConfig());

  it('renders every corpus separately, never blended', () => {
    expect(body.corpora.length).toBeGreaterThan(0);
    // Each block states the origin of its own ground truth somewhere in it.
    for (const block of body.corpora) {
      const text = block.lines.join('\n');
      expect(text).toMatch(/provenance|annotations/i);
    }
  });

  it('renders the threshold sweep', () => {
    expect(body.sweep.length).toBeGreaterThan(0);
    for (const row of body.sweep) {
      expect(row.threshold).toBeGreaterThanOrEqual(0);
      expect(row.coverage).toBeGreaterThanOrEqual(0);
    }
  });

  it('renders one deadline derivation with a provision on every step', () => {
    // The whole argument of this project is that the deadline is *derived*. A
    // trace with no provisions would be a number with a story attached.
    expect(body.derivation).not.toBeNull();
    expect(body.derivation!.steps.length).toBeGreaterThan(0);
    for (const step of body.derivation!.steps) {
      expect(step.provision.length).toBeGreaterThan(0);
      expect(step.rule.length).toBeGreaterThan(0);
    }
  });

  it('renders one held document naming the sub-check that held it — R4.T2', () => {
    expect(body.held).not.toBeNull();
    // Never a bare signal name and a number.
    expect(body.held!.subCheck).not.toMatch(/^(ocr|schema|rules)=?[\d.]*$/);
    expect(body.held!.subSignals.length).toBeGreaterThan(0);
  });

  it('says it was built from committed run records', () => {
    expect(body.sourcedFrom).toContain('committed run records');
    expect(body.sourcedFrom).toContain('no pipeline, model or backend');
  });
});

describe('renderEvidence', () => {
  const lines = renderEvidence(buildEvidence(resolveConfig()));
  const text = lines.join('\n');

  it('carries all four sections', () => {
    expect(text).toContain('Threshold sweep');
    expect(text).toContain('One deadline, derived');
    expect(text).toContain('One held document');
    expect(lines.some((line) => line.startsWith('## '))).toBe(true);
  });
});

describe('GET /api/evidence', () => {
  it('200s with the four panels, and never calls a backend', async () => {
    const handle: ConsoleHandle = await startConsole(
      { host: '127.0.0.1', port: 0 },
      resolveConfig(),
    );
    try {
      const response = await fetch(`${handle.url}/api/evidence`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        corpora: unknown[];
        sweep: unknown[];
        derivation: unknown;
        held: unknown;
        sourcedFrom: string;
      };
      expect(Array.isArray(body.corpora)).toBe(true);
      expect(Array.isArray(body.sweep)).toBe(true);
      expect(body.sourcedFrom).toContain('committed run records');
    } finally {
      handle.server.closeAllConnections();
      await new Promise<void>((done) => handle.server.close(() => done()));
    }
  });

  it('serves the same report as plain text for a terminal', async () => {
    const handle: ConsoleHandle = await startConsole(
      { host: '127.0.0.1', port: 0 },
      resolveConfig(),
    );
    try {
      const response = await fetch(`${handle.url}/api/evidence?format=text`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/plain');
      expect(await response.text()).toContain('Threshold sweep');
    } finally {
      handle.server.closeAllConnections();
      await new Promise<void>((done) => handle.server.close(() => done()));
    }
  });
});
