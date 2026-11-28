import { describe, it, expect, beforeAll } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { applyCatalog } from '../../services/catalog-sync.js';

// Our copy's contract (card 14): a model WE add from a provider's own public
// model list must survive every catalog sync, including the monthly free-tier
// snapshot, without patching the sync itself. The rule we rely on is the
// source column: 'user' rows are never updated, adopted or deleted by
// applyCatalog. The contrast case shows why we must NOT write 'discovered':
// those rows are deleted as soon as the catalog manages the platform.

type AnyCatalog = Parameters<typeof applyCatalog>[1];
type CatalogModel = AnyCatalog['models'][number];

function catalogModel(over: Partial<CatalogModel> = {}): CatalogModel {
  return {
    platform: 'groq',
    modelId: 'catalog-listed-model',
    displayName: 'Catalog Listed',
    intelligenceRank: 10,
    speedRank: 5,
    sizeLabel: 'Medium',
    limits: { rpm: 30, rpd: 1000, tpm: 6000, tpd: null },
    monthlyTokenBudget: '~1M',
    contextWindow: 8192,
    enabled: true,
    supportsVision: false,
    supportsTools: true,
    ...over,
  };
}

function catalogOf(models: CatalogModel[]): AnyCatalog {
  return { version: '2099.01.01', generatedAt: new Date().toISOString(), tier: 'free', models, quirks: [] };
}

function addOurModel(modelId: string, source: 'user' | 'discovered'): number {
  const db = getDb();
  const r = db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                        context_window, enabled, supports_tools, source)
    VALUES ('groq', ?, 'Ours ' || ?, 42, 7, 'Large', 131072, 1, 1, ?)
  `).run(modelId, modelId, source);
  const id = Number(r.lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 9000, 1)').run(id);
  return id;
}

function row(modelId: string) {
  return getDb()
    .prepare("SELECT id, display_name, intelligence_rank, context_window, enabled, source FROM models WHERE platform = 'groq' AND model_id = ?")
    .get(modelId) as { id: number; display_name: string; intelligence_rank: number; context_window: number; enabled: number; source: string } | undefined;
}

describe('ours: hand-added models survive catalog syncs', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it("a source='user' model the catalog does not list survives two syncs, untouched", () => {
    const id = addOurModel('ours-new-model', 'user');
    // The catalog manages groq (it lists another groq model) but not ours.
    applyCatalog(getDb(), catalogOf([catalogModel()]));
    applyCatalog(getDb(), catalogOf([catalogModel({ displayName: 'Catalog Listed v2' })]));

    const r = row('ours-new-model');
    expect(r).toBeDefined();
    expect(r!.id).toBe(id);
    expect(r!.source).toBe('user');
    expect(r!.display_name).toBe('Ours ours-new-model');
    expect(r!.intelligence_rank).toBe(42);
    expect(r!.context_window).toBe(131072);
    expect(r!.enabled).toBe(1);
    expect(getDb().prepare('SELECT id FROM fallback_config WHERE model_db_id = ?').get(id)).toBeTruthy();
  });

  it('on a collision our row wins: the catalog neither overwrites nor adopts it', () => {
    const id = addOurModel('ours-collides', 'user');
    applyCatalog(getDb(), catalogOf([
      catalogModel(),
      catalogModel({ modelId: 'ours-collides', displayName: 'Catalog Says', intelligenceRank: 1, contextWindow: 4096 }),
    ]));

    const r = row('ours-collides');
    expect(r!.id).toBe(id);
    expect(r!.source).toBe('user');
    expect(r!.display_name).toBe('Ours ours-collides');
    expect(r!.intelligence_rank).toBe(42);
    expect(r!.context_window).toBe(131072);
    const n = getDb().prepare("SELECT COUNT(*) AS n FROM models WHERE platform = 'groq' AND model_id = 'ours-collides'").get() as { n: number };
    expect(n.n).toBe(1);

    // The catalog then drops it again: still ours, still there.
    applyCatalog(getDb(), catalogOf([catalogModel()]));
    expect(row('ours-collides')?.id).toBe(id);
  });

  it("contrast: a source='discovered' row is deleted once the catalog manages the platform", () => {
    addOurModel('ours-as-discovered', 'discovered');
    applyCatalog(getDb(), catalogOf([catalogModel()]));
    expect(row('ours-as-discovered')).toBeUndefined();
  });
});
