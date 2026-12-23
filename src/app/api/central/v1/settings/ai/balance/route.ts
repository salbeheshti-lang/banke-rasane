import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function canViewBalance(user: Awaited<ReturnType<typeof authenticateCentralRequest>>): boolean {
  return !!user && (user.role === 'manager' || hasCentralPermission(user, 'manage_ai_models'));
}

function getDeepSeekApiKey(): string {
  let env: Record<string, unknown> = {};
  try { env = getCloudflareContext().env as Record<string, unknown>; } catch { /* Node test runtime */ }
  const candidates = [env.DEEPSEEK_TEXT_API_KEY, env.DEEPSEEK_API_KEY, env.DEEPSEEK_KEY, process.env.DEEPSEEK_TEXT_API_KEY, process.env.DEEPSEEK_API_KEY, process.env.DEEPSEEK_KEY];
  const value = candidates.find(candidate => typeof candidate === 'string' && candidate.trim());
  return typeof value === 'string' ? value.trim() : '';
}

type BalanceInfo = { currency: 'USD' | 'CNY'; totalBalance: string; grantedBalance: string; toppedUpBalance: string };
const amount = (value: unknown): string => {
  const text = String(value ?? '').trim();
  return /^\d+(?:\.\d{1,8})?$/.test(text) ? text : '0';
};

export async function GET(request: Request) {
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'احراز هویت لازم است' }, { status: 401 });
  if (!canViewBalance(user)) return NextResponse.json({ error: 'دسترسی مشاهده اعتبار هوش مصنوعی مجاز نیست' }, { status: 403 });

  const apiKey = getDeepSeekApiKey();
  if (!apiKey) return NextResponse.json({ configured: false, error: 'کلید API متنی DeepSeek تنظیم نشده است' }, { status: 200, headers: { 'Cache-Control': 'no-store, private' } });

  try {
    const response = await fetch('https://api.deepseek.com/user/balance', {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(12000),
      cache: 'no-store',
    });
    if (!response.ok) {
      const status = response.status === 401 || response.status === 403 ? 502 : response.status === 429 ? 503 : 502;
      const error = response.status === 401 || response.status === 403
        ? 'کلید DeepSeek معتبر نیست یا اجازه مشاهده موجودی ندارد'
        : response.status === 429
          ? 'سرویس موجودی DeepSeek موقتاً محدودیت درخواست اعمال کرده است'
          : 'دریافت موجودی از DeepSeek ناموفق بود';
      return NextResponse.json({ configured: true, error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
    }
    const payload = await response.json() as { is_available?: unknown; balance_infos?: unknown };
    const source = Array.isArray(payload.balance_infos) ? payload.balance_infos : [];
    const balances: BalanceInfo[] = source.flatMap((entry: any): BalanceInfo[] => {
      const currency = String(entry?.currency || '').toUpperCase();
      if (currency !== 'USD' && currency !== 'CNY') return [];
      return [{
        currency,
        totalBalance: amount(entry.total_balance),
        grantedBalance: amount(entry.granted_balance),
        toppedUpBalance: amount(entry.topped_up_balance),
      }];
    }).slice(0, 4);
    if (!balances.length || typeof payload.is_available !== 'boolean') {
      return NextResponse.json({ configured: true, error: 'پاسخ موجودی DeepSeek ساختار معتبر ندارد' }, { status: 502, headers: { 'Cache-Control': 'no-store, private' } });
    }
    return NextResponse.json({
      configured: true,
      isAvailable: payload.is_available,
      balances,
      checkedAt: new Date().toISOString(),
    }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch {
    return NextResponse.json({ configured: true, error: 'ارتباط با سرویس موجودی DeepSeek برقرار نشد' }, { status: 503, headers: { 'Cache-Control': 'no-store, private' } });
  }
}
