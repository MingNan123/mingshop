import type { D1Database } from '@cloudflare/workers-types';
import { LIVE_ORDER_CONDITION } from '../orders/live';

const failures = `FROM order_notifications n JOIN orders o ON o.id = n.order_id
  WHERE n.state IN ('pending','dead') AND n.last_error IS NOT NULL AND ${LIVE_ORDER_CONDITION}`;

export async function countFailedOrderEmails(db: D1Database) {
  return (await db.prepare(`SELECT COUNT(*) AS count ${failures}`).first<number>('count')) ?? 0;
}

export function listFailedOrderEmails(db: D1Database, limit: number, offset: number) {
  return db.prepare(`SELECT o.id, o.public_id, n.kind, n.state, n.last_error, n.attempts
    ${failures} ORDER BY n.created_at DESC, o.id DESC, n.kind LIMIT ? OFFSET ?`)
    .bind(limit, offset).all<{
      id: number; public_id: string; kind: string; state: string; last_error: string; attempts: number;
    }>();
}
