import type { D1Database } from '@cloudflare/workers-types';
import { canonical, customerManifest, hash, parseDraftManifest, ProviderDraftError } from './douyinloop-provider-drafts';
import type { DraftManifest, DraftPersistence, DraftRow, DraftState } from './douyinloop-provider-drafts';

export async function importProviderManifest(db: D1Database, value: unknown, at = Math.floor(Date.now() / 1000)) {
  const manifest = parseDraftManifest(value), fingerprint = await hash(manifest);
  const previous = await readProviderManifest(db, manifest.namespace);
  if (previous) {
    if (await hash(previous) === fingerprint || (previous.version === 1 && manifest.version === 2 && await hash(customerManifest(previous)) === fingerprint))
      return previous; // Preserve the original immutable body/hash, row states and existing provider nonce.
    throw new ProviderDraftError('draft_conflict');
  }
  if (manifest.version !== 2) throw new ProviderDraftError('invalid_draft');
  await db.batch([
    db.prepare('INSERT INTO douyinloop_provider_draft_batches(namespace,manifest_hash,manifest_json,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(namespace) DO NOTHING')
      .bind(manifest.namespace, fingerprint, canonical(manifest), at, at),
    ...manifest.offers.map(offer => db.prepare("INSERT INTO douyinloop_provider_drafts(namespace,offer_id,state,updated_at) VALUES(?,?,'imported',?) ON CONFLICT(namespace,offer_id) DO NOTHING")
      .bind(manifest.namespace, offer.id, at)),
  ]);
  const accepted = await readProviderManifest(db, manifest.namespace);
  if (!accepted || await hash(accepted) !== fingerprint) throw new ProviderDraftError('draft_conflict');
  return accepted;
}
export async function readProviderManifest(db: D1Database, namespace: string): Promise<DraftManifest | null> {
  const row = await db.prepare('SELECT manifest_hash,manifest_json FROM douyinloop_provider_draft_batches WHERE namespace=?')
    .bind(namespace).first<{ manifest_hash: string; manifest_json: string }>();
  if (!row) return null;
  const manifest = parseDraftManifest(JSON.parse(row.manifest_json));
  if (manifest.namespace !== namespace || await hash(manifest) !== row.manifest_hash) throw new ProviderDraftError('draft_conflict');
  return manifest;
}
export async function providerRows(db: D1Database, namespace: string): Promise<DraftRow[]> {
  const result = await db.prepare('SELECT namespace,offer_id,state,provider_id,before_ids_json,started_at,safe_error,create_nonce FROM douyinloop_provider_drafts WHERE namespace=? ORDER BY offer_id').bind(namespace).all<DraftRow>();
  return result.results;
}
export function draftStore(db: D1Database): DraftPersistence {
  return {
    row: (namespace, id) => db.prepare('SELECT * FROM douyinloop_provider_drafts WHERE namespace=? AND offer_id=?').bind(namespace, id).first<DraftRow>(),
    async claim(namespace, id, beforeIds, now, nonce) {
      return !!await db.prepare("UPDATE douyinloop_provider_drafts SET state='creating',before_ids_json=?,started_at=?,create_nonce=?,safe_error=NULL,updated_at=? WHERE namespace=? AND offer_id=? AND state='imported' RETURNING offer_id")
        .bind(JSON.stringify(beforeIds), now, nonce, now, namespace, id).first();
    },
    async created(namespace, id, providerId) {
      const changed = await db.prepare("UPDATE douyinloop_provider_drafts SET provider_id=?,state='created',updated_at=? WHERE namespace=? AND offer_id=? AND state IN('creating','created','uncertain') AND (provider_id IS NULL OR provider_id=?) RETURNING offer_id")
        .bind(providerId, Math.floor(Date.now() / 1000), namespace, id, providerId).first();
      if (!changed) throw new ProviderDraftError('draft_conflict');
    },
    async state(namespace, id, state: DraftState, error = '') {
      const changed = await db.prepare('UPDATE douyinloop_provider_drafts SET state=?,safe_error=?,updated_at=? WHERE namespace=? AND offer_id=? RETURNING offer_id')
        .bind(state, error, Math.floor(Date.now() / 1000), namespace, id).first();
      if (!changed) throw new ProviderDraftError('draft_conflict');
    },
  };
}
