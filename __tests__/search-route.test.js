/** @jest-environment node */

/* global describe, expect, it, jest, beforeEach */

const mockSearchFromApi = jest.fn();

jest.mock('@/lib/auth', () => ({
  verifyApiAuth: jest.fn(() => ({ isValid: true, isLocalMode: true })),
  getAuthInfoFromCookie: jest.fn(() => null),
}));

jest.mock('@/lib/chinese', () => ({
  toSimplified: jest.fn(async (query) => query),
}));

jest.mock('@/lib/config', () => ({
  getConfig: jest.fn(async () => ({
    SiteConfig: { DisableYellowFilter: true },
  })),
  getAvailableApiSites: jest.fn(async () => [
    { key: 'fast', name: '快源', api: 'http://fast.example', is_adult: false },
    { key: 'slow', name: '慢源', api: 'http://slow.example', is_adult: false },
  ]),
  getCacheTime: jest.fn(async () => 60),
}));

jest.mock('@/lib/downstream', () => ({
  searchFromApi: (...args) => mockSearchFromApi(...args),
}));

jest.mock('@/lib/episode-rewriter', () => ({
  rewriteEpisodesForAdFilterMany: jest.fn(async (results) => results),
}));

const { NextRequest } = require('next/server');
const { GET } = require('../src/app/api/search/route');

function buildResult(source, id) {
  return {
    id,
    source,
    source_key: source,
    source_name: `${source}源`,
    title: '三体',
    year: '2024',
    episodes: ['https://cdn.example.com/1.m3u8'],
    episodes_titles: ['第1集'],
  };
}

describe('GET /api/search budgeted aggregation', () => {
  beforeEach(() => {
    mockSearchFromApi.mockReset();
  });

  it('returns fast source results within budget and marks the response partial', async () => {
    mockSearchFromApi.mockImplementation((site) => {
      if (site.key === 'fast') {
        return Promise.resolve([buildResult('fast', 'fast-1')]);
      }
      return new Promise((resolve) => {
        setTimeout(() => resolve([buildResult('slow', 'slow-1')]), 650);
      });
    });

    const request = new NextRequest(
      'http://localhost:3000/api/search?q=%E4%B8%89%E4%BD%93&budgetMs=500',
    );
    const startedAt = Date.now();
    const response = await GET(request);
    const elapsed = Date.now() - startedAt;
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(elapsed).toBeLessThan(900);
    expect(body.partial).toBe(true);
    expect(body.sourcesCompleted).toBe(1);
    expect(body.sourcesTotal).toBe(2);
    expect(body.results).toHaveLength(1);
    expect(body.results[0].source).toBe('fast');
    expect(response.headers.get('x-gytv-search-partial')).toBe('1');
    expect(response.headers.get('x-gytv-search-budget')).toBe('500ms');
  });

  it('serves repeat searches from the aggregate cache', async () => {
    mockSearchFromApi.mockImplementation((site) =>
      Promise.resolve([buildResult(site.key, `${site.key}-1`)]),
    );

    const url =
      'http://localhost:3000/api/search?q=%E6%9A%97%E6%81%8B&budgetMs=1000';
    const first = await GET(new NextRequest(url));
    const firstBody = await first.json();
    expect(firstBody.partial).toBe(false);
    expect(firstBody.results).toHaveLength(2);
    expect(first.headers.get('x-gytv-search-cache')).toBe('miss');
    const callsAfterFirst = mockSearchFromApi.mock.calls.length;

    const second = await GET(new NextRequest(url));
    const secondBody = await second.json();
    expect(second.headers.get('x-gytv-search-cache')).toBe('hit');
    expect(secondBody.results).toHaveLength(2);
    expect(mockSearchFromApi.mock.calls.length).toBe(callsAfterFirst);
  });
});
