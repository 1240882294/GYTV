/* global describe, expect, it, jest */

const {
  DEFAULT_SEARCH_BUDGET_MS,
  MAX_SEARCH_BUDGET_MS,
  MIN_SEARCH_BUDGET_MS,
  SEARCH_AGGREGATE_COMPLETE_TTL_MS,
  SEARCH_AGGREGATE_PARTIAL_TTL_MS,
  SearchAggregateCache,
  buildSearchAggregateKey,
  collectWithBudget,
  resolveSearchBudgetMs,
} = require('../src/lib/search-budget');

describe('search budget helpers', () => {
  it('resolves budget from request, env and default with clamping', () => {
    expect(resolveSearchBudgetMs(null, undefined)).toBe(DEFAULT_SEARCH_BUDGET_MS);
    expect(resolveSearchBudgetMs('', '')).toBe(DEFAULT_SEARCH_BUDGET_MS);
    expect(resolveSearchBudgetMs('1200', '4000')).toBe(1200);
    expect(resolveSearchBudgetMs(null, '4500')).toBe(4500);
    expect(resolveSearchBudgetMs('50', undefined)).toBe(MIN_SEARCH_BUDGET_MS);
    expect(resolveSearchBudgetMs('999999', undefined)).toBe(MAX_SEARCH_BUDGET_MS);
    expect(resolveSearchBudgetMs('not-a-number', '2200')).toBe(2200);
  });

  it('returns completed sources without waiting for slow ones', async () => {
    const tasks = [
      () => Promise.resolve(['fast-1', 'fast-2']),
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve(['slow-1']), 300);
        }),
    ];

    const startedAt = Date.now();
    const outcome = await collectWithBudget(tasks, 80);
    const elapsed = Date.now() - startedAt;

    expect(outcome.items).toEqual(['fast-1', 'fast-2']);
    expect(outcome.completed).toBe(1);
    expect(outcome.total).toBe(2);
    expect(outcome.partial).toBe(true);
    expect(elapsed).toBeLessThan(280);
  });

  it('waits for all tasks when they finish within budget', async () => {
    const outcome = await collectWithBudget(
      [
        () => Promise.resolve(['a']),
        () => new Promise((resolve) => setTimeout(() => resolve(['b']), 20)),
      ],
      500,
    );

    expect(outcome.items.sort()).toEqual(['a', 'b']);
    expect(outcome.completed).toBe(2);
    expect(outcome.total).toBe(2);
    expect(outcome.partial).toBe(false);
  });

  it('counts rejected tasks as settled and reports errors', async () => {
    const errors = [];
    const outcome = await collectWithBudget(
      [
        () => Promise.reject(new Error('boom')),
        () => Promise.resolve(['ok']),
      ],
      500,
      (index, error) => errors.push(`${index}:${error.message}`),
    );

    expect(outcome.items).toEqual(['ok']);
    expect(outcome.completed).toBe(2);
    expect(outcome.partial).toBe(false);
    expect(errors).toEqual(['0:boom']);
  });

  it('handles an empty task list immediately', async () => {
    const outcome = await collectWithBudget([], 3000);
    expect(outcome).toEqual({
      items: [],
      completed: 0,
      total: 0,
      partial: false,
      elapsedMs: 0,
    });
  });
});

describe('search aggregate cache', () => {
  it('caches complete results longer than partial results', () => {
    const cache = new SearchAggregateCache(10);
    const now = 1_000_000;

    cache.set(
      'complete',
      { results: [], completedSources: 2, totalSources: 2, partial: false },
      now,
    );
    cache.set(
      'partial',
      { results: [], completedSources: 1, totalSources: 2, partial: true },
      now,
    );

    expect(cache.get('complete', now + SEARCH_AGGREGATE_COMPLETE_TTL_MS - 1)).not.toBeNull();
    expect(cache.get('complete', now + SEARCH_AGGREGATE_COMPLETE_TTL_MS + 1)).toBeNull();
    expect(cache.get('partial', now + SEARCH_AGGREGATE_PARTIAL_TTL_MS - 1)).not.toBeNull();
    expect(cache.get('partial', now + SEARCH_AGGREGATE_PARTIAL_TTL_MS + 1)).toBeNull();
  });

  it('evicts oldest entries when capacity is exceeded', () => {
    const cache = new SearchAggregateCache(2);
    cache.set('a', { results: [], completedSources: 1, totalSources: 1, partial: false });
    cache.set('b', { results: [], completedSources: 1, totalSources: 1, partial: false });
    cache.set('c', { results: [], completedSources: 1, totalSources: 1, partial: false });

    expect(cache.size()).toBe(2);
    expect(cache.get('a')).toBeNull();
    expect(cache.get('b')).not.toBeNull();
    expect(cache.get('c')).not.toBeNull();
  });

  it('builds stable cache keys independent of source order', () => {
    const base = {
      normalizedQuery: '三体',
      rawQuery: '三体',
      searchQueries: ['三体'],
      adultFilter: true,
      resolution: {},
    };
    const keyA = buildSearchAggregateKey({
      ...base,
      siteKeys: ['b', 'a'],
    });
    const keyB = buildSearchAggregateKey({
      ...base,
      siteKeys: ['a', 'b'],
    });
    expect(keyA).toBe(keyB);
    expect(keyA).not.toBe(
      buildSearchAggregateKey({ ...base, siteKeys: ['a'], resolution: { minResolution: '1080' } }),
    );
  });
});
