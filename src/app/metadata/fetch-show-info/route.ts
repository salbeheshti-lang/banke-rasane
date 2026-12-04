import { NextRequest } from 'next/server';
import { POST as resolveMetadata } from '@/app/api/fetch-show-info/route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// A dedicated same-origin path avoids the generic /api/* proxy route and
// guarantees that metadata imports use the exact-title validation pipeline.
export async function POST(request: NextRequest) {
  return resolveMetadata(request);
}
