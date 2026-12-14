import { it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createRouter } from '../src/routes/homepage';

const configured = { GOOGLE_PLACES_API_KEY: 'fixture', GOOGLE_PLACE_ID: 'place' };
const get = env => request(express().use(createRouter(env))).get('/reviews');
afterEach(() => vi.unstubAllGlobals());

it('does not request Google when unconfigured', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  expect((await get({})).body.data).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it('returns attributed ratings with feedback and omits incomplete reviews', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ reviews: [
    { authorAttribution: { displayName: 'Fixture' }, rating: 4, text: { text: 'Feedback' } },
    { rating: 5 },
  ] }) }));
  const result = await get(configured);
  expect(result.body.data).toEqual([{ author: 'Fixture', rating: 4, feedback: 'Feedback' }]);
  expect(result.headers['cache-control']).toBe('no-store');
});

it('does not expose provider errors', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('private detail')));
  const response = await get(configured);
  expect(response.status).toBe(503);
  expect(response.text).not.toContain('private detail');
});
