/* global describe, expect, it */

const {
  buildPlayRecordContentKey,
  dedupePlayRecords,
  normalizePlayRecordTitle,
} = require('../src/lib/play-record-dedupe');

const record = (overrides = {}) => ({
  title: '庆余年 第二季',
  source_name: '源A',
  cover: '',
  year: '2024',
  index: 1,
  total_episodes: 36,
  play_time: 120,
  total_time: 2700,
  save_time: 1700000000000,
  search_title: '庆余年',
  ...overrides,
});

describe('play record content key', () => {
  it('normalizes spaces, punctuation and width', () => {
    expect(normalizePlayRecordTitle('庆余年 第二季')).toBe('庆余年第二季');
    expect(normalizePlayRecordTitle('庆余年·第二季！')).toBe('庆余年第二季');
    expect(normalizePlayRecordTitle('ＡＢＣ  Show')).toBe('abcshow');
  });

  it('builds the same key for the same title/year across sources', () => {
    const a = buildPlayRecordContentKey(record({ source_name: '源A' }));
    const b = buildPlayRecordContentKey(
      record({ title: '庆余年第二季', year: '2024年', source_name: '源B' }),
    );
    expect(a).toBe('庆余年第二季|2024');
    expect(b).toBe(a);
  });

  it('prefers explicit content_key when provided', () => {
    expect(
      buildPlayRecordContentKey(record({ content_key: 'custom-key' })),
    ).toBe('custom-key');
  });

  it('separates different years (remakes)', () => {
    expect(buildPlayRecordContentKey(record({ year: '2024' }))).not.toBe(
      buildPlayRecordContentKey(record({ year: '1994' })),
    );
  });
});

describe('dedupePlayRecords', () => {
  it('keeps only the latest record per content across sources', () => {
    const result = dedupePlayRecords({
      'srcA+1': record({ source_name: '源A', save_time: 100 }),
      'srcB+2': record({ source_name: '源B', save_time: 200 }),
      'srcC+3': record({ title: '另一部剧', year: '2020', save_time: 150 }),
    });
    expect(Object.keys(result.records).sort()).toEqual(['srcB+2', 'srcC+3']);
    expect(result.replacedKeys).toEqual(['srcA+1']);
    expect(result.records['srcB+2'].source_name).toBe('源B');
  });

  it('keeps records with different episodes of same content to one entry', () => {
    const result = dedupePlayRecords({
      'srcA+1': record({ index: 1, save_time: 100 }),
      'srcB+2': record({ index: 3, save_time: 300 }),
    });
    expect(Object.keys(result.records)).toEqual(['srcB+2']);
    expect(result.records['srcB+2'].index).toBe(3);
  });
});
