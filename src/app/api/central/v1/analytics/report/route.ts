import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type DailyRow = { day: string; users: number };
type ShowRow = {
  num: number; name: string; summary: string; descriptionFa: string;
  materials: string; style: string; colors: string; layout: string;
};
type OnlineRow = { id: number; username: string; name: string; role: string; last_seen: number };

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('Unauthorized', 401);
  if (!hasCentralPermission(user, 'export_reports')) return fail('شما اجازه دریافت گزارش‌ها را ندارید', 403);

  const url = new URL(request.url);
  const rawDays = Number.parseInt(url.searchParams.get('days') || '30', 10);
  const days = Number.isFinite(rawDays) ? Math.max(1, Math.min(rawDays, 365)) : 30;
  const now = Math.floor(Date.now() / 1000);
  const since = now - days * 86400;

  const [dailyResult, totals, topShowsResult, topExportsResult, showsResult, onlineResult] = await Promise.all([
    db.prepare(
      "SELECT date(created_at, 'unixepoch') AS day, COUNT(DISTINCT user_id) AS users FROM activity_log WHERE created_at >= ? AND user_id > 0 GROUP BY day ORDER BY day ASC",
    ).bind(since).all<DailyRow>(),
    db.prepare(
      "SELECT SUM(CASE WHEN action = 'view_show' THEN 1 ELSE 0 END) AS views, SUM(CASE WHEN action = 'export_pdf' THEN 1 ELSE 0 END) AS pdfExports, SUM(CASE WHEN action = 'export_excel' THEN 1 ELSE 0 END) AS excelExports, SUM(CASE WHEN action = 'publish_show' THEN 1 ELSE 0 END) AS publishes FROM activity_log WHERE created_at >= ?",
    ).bind(since).first<{ views: number; pdfExports: number; excelExports: number; publishes: number }>(),
    db.prepare(
      "SELECT target_id AS num, COUNT(*) AS views FROM activity_log WHERE action = 'view_show' AND created_at >= ? AND target_id <> '' GROUP BY target_id ORDER BY views DESC LIMIT 10",
    ).bind(since).all<{ num: string; views: number }>(),
    db.prepare(
      "SELECT target_id AS num, COUNT(*) AS exports FROM activity_log WHERE action IN ('export_pdf', 'export_excel') AND created_at >= ? AND target_id <> '' GROUP BY target_id ORDER BY exports DESC LIMIT 10",
    ).bind(since).all<{ num: string; exports: number }>(),
    db.prepare(
      'SELECT num, name, summary, descriptionFa, materials, style, colors, layout FROM shows ORDER BY num',
    ).all<ShowRow>(),
    db.prepare(
      'SELECT id, username, name, role, last_seen FROM users WHERE is_active = 1 AND last_seen > ? ORDER BY last_seen DESC',
    ).bind(now - 120).all<OnlineRow>(),
  ]);

  const incompletePrograms = (showsResult.results || []).flatMap((show) => {
    const missing: string[] = [];
    if (!show.name?.trim()) missing.push('name');
    if (!show.summary?.trim()) missing.push('summary');
    if (!show.descriptionFa?.trim()) missing.push('descriptionFa');
    if (!show.materials?.trim()) missing.push('materials');
    if (!show.style?.trim()) missing.push('style');
    if (!show.colors?.trim()) missing.push('colors');
    if (!show.layout?.trim()) missing.push('layout');
    return missing.length ? [{ num: show.num, name: show.name, missing }] : [];
  });

  const onlineUsers = (onlineResult.results || []).map((online) => ({
    id: online.id,
    username: online.username,
    name: online.name,
    role: online.role,
    lastSeenSecondsAgo: Math.max(0, now - Number(online.last_seen || 0)),
  }));

  return NextResponse.json({
    windowDays: days,
    dailyActive: dailyResult.results || [],
    totals: {
      views: Number(totals?.views || 0),
      pdfExports: Number(totals?.pdfExports || 0),
      excelExports: Number(totals?.excelExports || 0),
      publishes: Number(totals?.publishes || 0),
    },
    topShows: topShowsResult.results || [],
    topExports: topExportsResult.results || [],
    incompletePrograms,
    incompleteCount: incompletePrograms.length,
    totalShows: showsResult.results?.length || 0,
    onlineUsers,
    onlineCount: onlineUsers.length,
  }, { headers: { 'Cache-Control': 'no-store, private' } });
}
