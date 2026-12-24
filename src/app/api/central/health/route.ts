import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type D1Result = { count: number };
type CentralEnv = { BANKRESANEH_DB_NAME?: string; BANKRESANEH_DB?: {
  prepare: (sql: string) => { first: <T>() => Promise<T | null> };
} };

export async function GET() {
  try {
    const context = getCloudflareContext();
    const env = context.env as CentralEnv;
    const db = env.BANKRESANEH_DB;
    if (!db) {
      return NextResponse.json({ status: 'unavailable', error: 'Central D1 binding is not configured' }, { status: 503 });
    }

    const [shows, users, schema] = await Promise.all([
      db.prepare('SELECT COUNT(*) AS count FROM shows').first<D1Result>(),
      db.prepare('SELECT COUNT(*) AS count FROM users').first<D1Result>(),
      db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'shows_fts_%' AND name <> '_cf_KV'").first<D1Result>(),
    ]);

    return NextResponse.json({
      status: 'ok',
      provider: 'cloudflare-d1',
      database: env.BANKRESANEH_DB_NAME || 'unknown',
      showsCount: Number(shows?.count || 0),
      usersCount: Number(users?.count || 0),
      applicationTables: Number(schema?.count || 0),
      dataImported: false,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Cloudflare D1 is not available in this runtime';
    return NextResponse.json({ status: 'unavailable', error: message.slice(0, 240) }, { status: 503 });
  }
}
