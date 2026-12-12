import { NextResponse } from 'next/server';
import { getCentralDatabase } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ status: 'unavailable', provider: 'cloudflare-d1' }, { status: 503 });
  try {
    const [tables, migration, shows] = await Promise.all([
      db.prepare("SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .first<{ total: number }>(),
      db.prepare('SELECT MAX(id) AS version FROM d1_migrations').first<{ version: number | null }>(),
      db.prepare('SELECT COUNT(*) AS total FROM shows').first<{ total: number }>(),
    ]);
    return NextResponse.json({
      status: 'ok',
      provider: 'cloudflare-d1',
      schemaVersion: Number(migration?.version || 0),
      applicationTables: Number(tables?.total || 0),
      showsCount: Number(shows?.total || 0),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ status: 'unavailable', provider: 'cloudflare-d1' }, { status: 503 });
  }
}
