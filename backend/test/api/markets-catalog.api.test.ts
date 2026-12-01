/**
 * FR-04 market catalog: list, filters, search, pagination, market card
 * (GET /markets, GET /markets/:id, GET /markets/categories).
 */
import { API, createTestApp } from '../helpers/app';
import { createCategory, createMarket, createUser } from '../helpers/db';

describe('FR-04 market catalog (GET /markets, /markets/:id)', () => {
  let t: ReturnType<typeof createTestApp>;
  let creator: Awaited<ReturnType<typeof createUser>>;
  let politics: { id: string; name: string; slug: string };
  let crypto: { id: string; name: string; slug: string };
  let ids: Record<string, string>;

  beforeAll(() => {
    t = createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  beforeEach(async () => {
    creator = await createUser({ username: 'catalog_creator' });
    politics = await createCategory({ name: 'Politics', slug: 'politics' });
    crypto = await createCategory({ name: 'Crypto', slug: 'crypto' });

    // Distinct English titles so full-text search can pick them out.
    ids = {
      election: await createMarket(creator.id, {
        title: 'Will the asteroid election happen in Zimbabwe?',
        description: 'Catalog fixture about the Zimbabwe asteroid election event.',
        categoryId: politics.id,
        tags: ['politics', 'headline'],
        featured: true,
        volumeTotal: 300,
        volume24h: 30,
        tradeCount: 3,
      }),
      bitcoin: await createMarket(creator.id, {
        title: 'Will bitcoin hashrate set a new all-time high?',
        description: 'Catalog fixture about the bitcoin hashrate milestone.',
        categoryId: crypto.id,
        tags: ['crypto'],
        featured: false,
        volumeTotal: 100,
        volume24h: 10,
        tradeCount: 1,
      }),
      sports: await createMarket(creator.id, {
        title: 'Will the wolverine football team win the playoff?',
        description: 'Catalog fixture about the wolverine football playoff game.',
        volumeTotal: 200,
        volume24h: 20,
        tradeCount: 2,
      }),
      paused: await createMarket(creator.id, {
        title: 'Paused market should stay hidden in the default catalog',
        description: 'This paused market must not appear unless status=paused is requested.',
        status: 'paused',
      }),
      pending: await createMarket(creator.id, {
        title: 'Pending market should stay hidden in the default catalog',
        description: 'This pending market must not appear unless status=pending is requested.',
        status: 'pending',
      }),
      resolved: await createMarket(creator.id, {
        title: 'Resolved xerophyte harvest forecast already settled',
        description: 'A resolved market still belongs in the default catalog listing.',
        status: 'resolved',
        volumeTotal: 50,
      }),
    };
  });

  function list(qs = '') {
    return t.api().get(`${API}/markets${qs}`);
  }

  it('default list returns only active and resolved markets, with pagination meta and card fields', async () => {
    const res = await list('?sortBy=created_at&sortOrder=desc');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const body = res.body.data;
    expect(body).toMatchObject({ page: 1, limit: 20 });
    expect(body.total).toBe(4); // election, bitcoin, sports, resolved — not paused/pending
    const returned = body.data.map((m: { id: string; status: string }) => ({ id: m.id, status: m.status }));
    expect(returned.map((m: { id: string }) => m.id).sort()).toEqual(
      [ids.election, ids.bitcoin, ids.sports, ids.resolved].sort()
    );
    expect(returned.every((m: { status: string }) => m.status === 'active' || m.status === 'resolved')).toBe(true);
    const card = body.data.find((m: { id: string }) => m.id === ids.election);
    expect(card).toMatchObject({
      id: ids.election,
      title: 'Will the asteroid election happen in Zimbabwe?',
      status: 'active',
      isFeatured: true,
      tags: expect.arrayContaining(['politics', 'headline']),
      prices: { yes: expect.any(Number), no: expect.any(Number) },
      stats: expect.objectContaining({ volumeTotal: 300, volume24h: 30, tradeCount: 3 }),
    });
    expect(card.category).toMatchObject({ id: politics.id, name: 'Politics', slug: 'politics' });
    expect(card.closesAt).toBeTruthy();
  });

  it('status, categoryId, featured and tag filters narrow the catalog independently', async () => {
    const paused = await list('?status=paused');
    expect(paused.status).toBe(200);
    expect(paused.body.data.data.map((m: { id: string }) => m.id)).toEqual([ids.paused]);

    const pending = await list('?status=pending');
    expect(pending.body.data.data.map((m: { id: string }) => m.id)).toEqual([ids.pending]);

    const resolved = await list('?status=resolved');
    expect(resolved.body.data.data.map((m: { id: string }) => m.id)).toEqual([ids.resolved]);

    const byCat = await list(`?categoryId=${crypto.id}`);
    expect(byCat.status).toBe(200);
    expect(byCat.body.data.data.map((m: { id: string }) => m.id)).toEqual([ids.bitcoin]);

    const featured = await list('?featured=true');
    expect(featured.status).toBe(200);
    expect(featured.body.data.data.map((m: { id: string }) => m.id)).toEqual([ids.election]);

    const tagged = await list('?tag=crypto');
    expect(tagged.status).toBe(200);
    expect(tagged.body.data.data.map((m: { id: string }) => m.id)).toEqual([ids.bitcoin]);

  });

  it.failing('[BUG-15] featured=false lists only non-featured markets (z.coerce.boolean treats the string "false" as true)', async () => {
    const notFeatured = await list('?featured=false');
    expect(notFeatured.status).toBe(200);
    const notFeatIds = notFeatured.body.data.data.map((m: { id: string }) => m.id).sort();
    expect(notFeatIds).toEqual([ids.bitcoin, ids.sports, ids.resolved].sort());
    expect(notFeatIds).not.toContain(ids.election);
  });

  it('search matches title or description and does not return unrelated markets', async () => {
    const res = await list('?search=Zimbabwe');
    expect(res.status).toBe(200);
    expect(res.body.data.data.map((m: { id: string }) => m.id)).toEqual([ids.election]);

    const hash = await list('?search=hashrate');
    expect(hash.body.data.data.map((m: { id: string }) => m.id)).toEqual([ids.bitcoin]);

    const miss = await list('?search=unobtaniumxyz');
    expect(miss.status).toBe(200);
    expect(miss.body.data.data).toEqual([]);
  });

  it('pagination splits the catalog without overlap and reports total/totalPages', async () => {
    const page1 = await list('?sortBy=volume_total&sortOrder=desc&limit=2&page=1');
    const page2 = await list('?sortBy=volume_total&sortOrder=desc&limit=2&page=2');
    const page3 = await list('?sortBy=volume_total&sortOrder=desc&limit=2&page=3');

    expect(page1.status).toBe(200);
    expect(page1.body.data).toMatchObject({ total: 4, page: 1, limit: 2, totalPages: 2 });
    expect(page1.body.data.data).toHaveLength(2);
    expect(page2.body.data.data).toHaveLength(2);
    expect(page3.body.data.data).toHaveLength(0);

    const ids1 = page1.body.data.data.map((m: { id: string }) => m.id);
    const ids2 = page2.body.data.data.map((m: { id: string }) => m.id);
    expect(ids1).toEqual([ids.election, ids.sports]); // 300, then 200
    expect(ids2).toEqual([ids.bitcoin, ids.resolved]); // 100, then 50
    expect(new Set([...ids1, ...ids2]).size).toBe(4);
  });

  it('GET /markets/:id returns the market card; unknown id is 404', async () => {
    const res = await t.api().get(`${API}/markets/${ids.bitcoin}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const card = res.body.data;
    expect(card).toMatchObject({
      id: ids.bitcoin,
      title: 'Will bitcoin hashrate set a new all-time high?',
      description: 'Catalog fixture about the bitcoin hashrate milestone.',
      status: 'active',
      isFeatured: false,
      tags: ['crypto'],
      prices: { yes: 0.5, no: 0.5 },
      category: { id: crypto.id, name: 'Crypto', slug: 'crypto' },
      creator: { username: 'catalog_creator' },
    });
    expect(card.resolutionCriteria).toBeTruthy();
    expect(card.closesAt).toBeTruthy();
    expect(card.stats).toMatchObject({ volumeTotal: 100, tradeCount: 1 });

    const missing = await t.api().get(`${API}/markets/00000000-0000-4000-8000-000000000000`);
    expect(missing.status).toBe(404);
  });

  it('GET /markets/categories lists active categories', async () => {
    const inactive = await createCategory({ name: 'Archived', slug: 'archived', active: false });
    const res = await t.api().get(`${API}/markets/categories`);
    expect(res.status).toBe(200);
    const slugs = res.body.data.map((c: { slug: string }) => c.slug);
    expect(slugs).toEqual(expect.arrayContaining(['politics', 'crypto']));
    expect(slugs).not.toContain(inactive.slug);
  });

  it('invalid list query (limit too large, bad sortBy, non-uuid categoryId) is rejected', async () => {
    expect((await list('?limit=101')).status).toBe(422);
    expect((await list('?sortBy=popularity')).status).toBe(422);
    expect((await list('?categoryId=not-a-uuid')).status).toBe(422);
  });
});
