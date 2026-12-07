// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/** The optional result timestamp of score() and Benchmark.log() (results imported from elsewhere). */

import { beforeEach, describe, expect, it } from 'vitest';
import { hrTimeToMilliseconds } from '@opentelemetry/core';
import { score } from '../src/score.js';
import { Benchmark } from '../src/benchmark.js';
import { clearSpans, getFinishedLogRecords } from './setup.js';

const PAST = new Date('2026-11-02T10:30:00.123Z');

beforeEach(() => clearSpans());

const ms = (t: [number, number]) => hrTimeToMilliseconds(t);

describe('score() timestamp', () => {
  it('UT-SCO-035 a given Date is the event time; the observed time stays the export time', () => {
    const before = Date.now();
    score({ name: 'imported', value: 1, timestamp: PAST });
    const [r] = getFinishedLogRecords();
    expect(ms(r.hrTime)).toBe(PAST.getTime());
    expect(ms(r.hrTimeObserved)).toBeGreaterThanOrEqual(before - 1);
  });

  it('UT-SCO-035 without a timestamp the event time is now', () => {
    const before = Date.now();
    score({ name: 'now', value: 1 });
    const [r] = getFinishedLogRecords();
    expect(ms(r.hrTime)).toBeGreaterThanOrEqual(before - 1);
    expect(ms(r.hrTime)).toBeLessThanOrEqual(Date.now() + 1);
  });

  it('UT-SCO-035 a value that is not a valid Date throws a TypeError and sends nothing', () => {
    const bad: unknown[] = ['2026-11-02T10:30:00Z', 1764000000000, new Date('not a date'), null, {}];
    for (const timestamp of bad) {
      expect(() => score({ name: 'x', value: 1, timestamp: timestamp as Date })).toThrow(TypeError);
    }
    expect(() => score({ name: 'x', value: 1, timestamp: 'x' as unknown as Date })).toThrow(
      'score(): timestamp must be a valid Date; got the string "x"',
    );
    expect(() => score({ name: 'x', value: 1, timestamp: new Date(NaN) })).toThrow('got an invalid Date');
    expect(() => score({ name: 'x', value: 1, timestamp: null as unknown as Date })).toThrow('got null');
    expect(() => score({ name: 'x', value: 1, timestamp: 5 as unknown as Date })).toThrow('got a number');
    expect(getFinishedLogRecords()).toHaveLength(0);
  });
});

describe('Benchmark.log() timestamp', () => {
  it('UT-BEN-057 sets the time of every result of the call, through log() and the case handle', () => {
    const bench = new Benchmark('imported-suite');
    bench.log({ caseId: 'a', scores: { accuracy: 1, recall: 0.5 }, timestamp: PAST });
    const later = new Date(PAST.getTime() + 60_000);
    bench.case({ caseId: 'b' }, (handle) => handle.log({ scores: { accuracy: 1 }, timestamp: later }));
    const before = Date.now();
    bench.log({ caseId: 'c', scores: { accuracy: 1 } });
    bench.close();
    const records = getFinishedLogRecords();
    const byCase = (id: string) => records.filter((r) => r.attributes['test.case.id'] === id).map((r) => ms(r.hrTime));
    expect(byCase('a')).toEqual([PAST.getTime(), PAST.getTime()]);
    expect(byCase('b')).toEqual([later.getTime()]);
    expect(byCase('c')[0]).toBeGreaterThanOrEqual(before - 1);
  });

  it('UT-BEN-057 a value that is not a valid Date throws before anything is sent or recorded', () => {
    const bench = new Benchmark('bad-ts');
    expect(() => bench.log({ caseId: 'a', scores: { accuracy: 1 }, timestamp: '2026-11-02' as unknown as Date })).toThrow(
      'Benchmark.log(): timestamp must be a valid Date',
    );
    expect(getFinishedLogRecords()).toHaveLength(0);
    expect(bench.close().totalCases).toBe(0);
  });
});
