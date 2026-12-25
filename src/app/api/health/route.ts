import { NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';
export function GET() {
  return NextResponse.json({ status: 'ok', service: 'bankresaneh', time: Date.now() }, {
    headers: { 'Cache-Control': 'no-store, private' },
  });
}
