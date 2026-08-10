import { describe, expect, it } from 'vitest';
import {
  PREFLIGHT_DEFAULTS,
  PREFLIGHT_KEYS,
  parseDotenv,
  resolveDataDir,
  resolvePreflight,
  serialiseDotenv,
} from './env.ts';
import { resolveConfig } from './config.ts';
import { PREFLIGHT_ENV_KEYS } from '../../vitest.fixture-env.ts';

describe('dotenv parsing', () => {
  it('reads KEY=value lines and ignores comments and blanks', () => {
    const parsed = parseDotenv(['# a comment', '', 'A=1', 'B = two ', 'not-a-pair'].join('\n'));
    expect(parsed).toEqual({ A: '1', B: 'two' });
  });

  it('strips surrounding quotes', () => {
    expect(parseDotenv('A="quoted"\nB=\'single\'')).toEqual({ A: 'quoted', B: 'single' });
  });

  it('round-trips every preflight key', () => {
    const written = serialiseDotenv({});
    const parsed = parseDotenv(written);
    for (const key of PREFLIGHT_KEYS) {
      expect(parsed[key]).toBe(PREFLIGHT_DEFAULTS[key]);
    }
  });

  it('agrees with the copy of the key list the suite harness holds', () => {
    // `vitest.fixture-env.ts` names the same keys and may not import this
    // module — `vitest.config.ts` loads it, and pulling repo code into the
    // config is how a config comes to depend on the thing it configures. Two
    // hand-kept lists need one assertion that they still agree, or a key added
    // here would silently stop being cleared from the environment there.
    expect([...PREFLIGHT_ENV_KEYS].sort()).toEqual([...PREFLIGHT_KEYS].sort());
  });
});

describe('preflight precedence', () => {
  it('takes the built-in default when nothing else supplies a value', () => {
    const resolved = resolvePreflight({}, {});
    expect(resolved.OCR_ADAPTER).toBe('local');
    expect(resolved.GATE_THRESHOLD).toBe('0.85');
  });

  it('prefers the .env file over the default', () => {
    expect(resolvePreflight({ LLM_ADAPTER: 'fixture' }, {}).LLM_ADAPTER).toBe('fixture');
  });

  it('prefers the process environment over the .env file', () => {
    const resolved = resolvePreflight({ GATE_THRESHOLD: '0.5' }, { GATE_THRESHOLD: '0.99' });
    expect(resolved.GATE_THRESHOLD).toBe('0.99');
  });

  it('ignores host variables outside the known preflight keys', () => {
    const resolved = resolvePreflight({}, { PATH: '/somewhere', HOME: '/home' });
    expect(Object.keys(resolved).sort()).toEqual([...PREFLIGHT_KEYS].sort());
  });
});

describe('resolveConfig', () => {
  it('coerces the threshold to a number and the data dir to an absolute path', () => {
    const config = resolveConfig({ GATE_THRESHOLD: '0.42', DATA_DIR: './data' }, {});
    expect(config.gateThreshold).toBeCloseTo(0.42);
    expect(config.dataDir).toBe(resolveDataDir('./data'));
  });

  it('falls back to the default threshold when the value is not a probability', () => {
    expect(resolveConfig({ GATE_THRESHOLD: 'nonsense' }, {}).gateThreshold).toBeCloseTo(0.85);
    expect(resolveConfig({ GATE_THRESHOLD: '7' }, {}).gateThreshold).toBeCloseTo(0.85);
  });

  it('passes the adapter name through unvalidated — src/llm/select.ts owns the registry (AMT-45)', () => {
    expect(resolveConfig({ LLM_ADAPTER: 'fixture' }, {}).llmAdapter).toBe('fixture');
    expect(resolveConfig({ LLM_ADAPTER: 'azure' }, {}).llmAdapter).toBe('azure');
  });

  it.each(['0', 'abc', '99'])(
    'falls back to the default concurrency for PIPELINE_CONCURRENCY=%j — below range, unparseable, above range',
    (raw) => {
      expect(resolveConfig({ PIPELINE_CONCURRENCY: raw }, {}).pipelineConcurrency).toBe(1);
    },
  );

  it('accepts a valid PIPELINE_CONCURRENCY', () => {
    expect(resolveConfig({ PIPELINE_CONCURRENCY: '4' }, {}).pipelineConcurrency).toBe(4);
  });
});
