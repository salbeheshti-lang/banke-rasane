import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type DailyRow = { day: string; users: number; events?: number };
type ShowRow = {
  num: number; name: string; category: string; summary: string; descriptionFa: string;
  size: string; viewers: string; style: string; effects: string; lighting: string;
  decor_summary: string; decor_description: string; space_type: string; color_mood: string;
  release_year: string; runtime: string; broadcast_status: string; source: string; country: string; format: string;
  program_images: string; images: string; decor_included: number | string | null;
};
type OnlineRow = { id: number; username: string; name: string; role: string; last_seen: number };

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}

function parseDateBoundary(value: string | null, endOfDay = false): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const timestamp = Date.parse(value + (endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z'));
  return Number.isFinite(timestamp) ? Math.floor(timestamp / 1000) : null;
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
  const requestedFrom = parseDateBoundary(url.searchParams.get('from'));
  const requestedToStart = parseDateBoundary(url.searchParams.get('to'));
  const requestedTo = requestedToStart !== null ? requestedToStart + 86400 - 1 : null;
  // Rollups are day-granular; align the implicit start boundary to UTC midnight.
  const since = requestedFrom ?? (requestedToStart !== null
    ? requestedToStart - days * 86400
    : Math.floor(now / 86400) * 86400 - days * 86400);
  const until = requestedTo ?? now;
  if (until < since) return fail('بازه زمانی نامعتبر است؛ تاریخ پایان باید بعد از تاریخ شروع باشد.', 400);
  const sinceDay = new Date(since * 1000).toISOString().slice(0, 10);
  const untilDay = new Date(until * 1000).toISOString().slice(0, 10);

  const [
    dailyResult, totals, activeUsersRow, topShowsResult, topExportsResult,
    showsResult, onlineResult, actionsResult, categoriesResult, dailyEventsResult,
    roleActivityResult,
  ] = await Promise.all([
    db.prepare(
      'SELECT day, COUNT(DISTINCT user_id) AS users FROM activity_daily_rollups WHERE day >= ? AND day <= ? AND user_id > 0 GROUP BY day ORDER BY day ASC',
    ).bind(sinceDay, untilDay).all<DailyRow>(),
    db.prepare(
      "SELECT SUM(event_count) AS events, SUM(CASE WHEN action = 'view_show' THEN event_count ELSE 0 END) AS views, SUM(CASE WHEN action = 'export_pdf' THEN event_count ELSE 0 END) AS pdfExports, SUM(CASE WHEN action = 'export_excel' THEN event_count ELSE 0 END) AS excelExports, SUM(CASE WHEN action IN ('publish_show', 'publish_social_post') THEN event_count ELSE 0 END) AS publishes, SUM(CASE WHEN SUBSTR(action, -7) = '_failed' THEN event_count ELSE 0 END) AS failedEvents, SUM(CASE WHEN SUBSTR(action, -10) = '_cancelled' THEN event_count ELSE 0 END) AS cancelledEvents FROM activity_daily_rollups WHERE day >= ? AND day <= ?",
    ).bind(sinceDay, untilDay).first<{ events: number; views: number; pdfExports: number; excelExports: number; publishes: number; failedEvents: number; cancelledEvents: number }>(),
    db.prepare(
      'SELECT COUNT(DISTINCT user_id) AS count FROM activity_daily_rollups WHERE day >= ? AND day <= ? AND user_id > 0',
    ).bind(sinceDay, untilDay).first<{ count: number }>(),
    db.prepare(
      "SELECT r.target_id AS num, COALESCE(s.name, 'برنامه شماره ' || r.target_id) AS name, SUM(r.event_count) AS views FROM activity_daily_rollups r LEFT JOIN shows s ON CAST(s.num AS TEXT) = r.target_id WHERE r.action = 'view_show' AND r.day >= ? AND r.day <= ? AND r.target_id <> '' GROUP BY r.target_id, s.name ORDER BY views DESC LIMIT 10",
    ).bind(sinceDay, untilDay).all<{ num: string; views: number }>(),
    db.prepare(
      "SELECT r.target_id AS num, COALESCE(s.name, 'برنامه شماره ' || r.target_id) AS name, SUM(r.event_count) AS exports FROM activity_daily_rollups r LEFT JOIN shows s ON CAST(s.num AS TEXT) = r.target_id WHERE r.action IN ('export_pdf', 'export_excel') AND r.day >= ? AND r.day <= ? AND r.target_id <> '' GROUP BY r.target_id, s.name ORDER BY exports DESC LIMIT 10",
    ).bind(sinceDay, untilDay).all<{ num: string; exports: number }>(),
    db.prepare(
      'SELECT num, name, category, summary, descriptionFa, size, viewers, style, effects, lighting, decor_summary, decor_description, space_type, color_mood, release_year, runtime, broadcast_status, source, country, format, program_images, images, decor_included FROM shows ORDER BY num',
    ).all<ShowRow>(),
    db.prepare(
      'SELECT id, username, name, role, last_seen FROM users WHERE is_active = 1 AND last_seen > ? ORDER BY last_seen DESC',
    ).bind(now - 120).all<OnlineRow>(),
    db.prepare(
      'SELECT action, SUM(event_count) AS count FROM activity_daily_rollups WHERE day >= ? AND day <= ? GROUP BY action ORDER BY count DESC, action',
    ).bind(sinceDay, untilDay).all<{ action: string; count: number }>(),
    db.prepare(
      "SELECT COALESCE(NULLIF(TRIM(category), ''), 'بدون دسته‌بندی') AS category, COUNT(*) AS count FROM shows GROUP BY category ORDER BY count DESC, category",
    ).all<{ category: string; count: number }>(),
    db.prepare(
      'SELECT day, SUM(event_count) AS events FROM activity_daily_rollups WHERE day >= ? AND day <= ? GROUP BY day ORDER BY day ASC',
    ).bind(sinceDay, untilDay).all<DailyRow>(),
    db.prepare(
      "SELECT COALESCE(u.role, 'نامشخص') AS role, SUM(r.event_count) AS count FROM activity_daily_rollups r LEFT JOIN users u ON u.id = r.user_id WHERE r.day >= ? AND r.day <= ? AND r.user_id > 0 GROUP BY role ORDER BY count DESC",
    ).bind(sinceDay, untilDay).all<{ role: string; count: number }>(),
  ]);

  const shows = showsResult.results || [];
  const incompletePrograms = shows.flatMap((show) => {
    const missing: string[] = [];
    if (!show.name?.trim()) missing.push('name');
    if (!show.summary?.trim()) missing.push('summary');
    if (!show.descriptionFa?.trim()) missing.push('descriptionFa');
    if (Number(show.decor_included || 0) === 1) {
      if (!show.decor_summary?.trim()) missing.push('decor_summary');
      if (!show.decor_description?.trim()) missing.push('decor_description');
      if (!show.style?.trim()) missing.push('style');
    }
    return missing.length ? [{ num: show.num, name: show.name, category: show.category, missing }] : [];
  });

  const hasImages = (value: unknown) => {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    return trimmed !== '' && trimmed !== '[]' && trimmed !== 'null';
  };
  const decorShows = shows.filter((show) => Number(show.decor_included || 0) === 1);
  const decorStats = {
    withSummary: decorShows.filter((show) => Boolean(show.decor_summary?.trim())).length,
    withDescription: decorShows.filter((show) => Boolean(show.decor_description?.trim())).length,
    withStyle: decorShows.filter((show) => Boolean(show.style?.trim())).length,
    withDetails: decorShows.filter((show) => Boolean(show.size?.trim() || show.viewers?.trim() || show.space_type?.trim() || show.color_mood?.trim() || show.effects?.trim() || show.lighting?.trim())).length,
    // This card is about décor references, not programme posters.
    withImages: decorShows.filter((show) => hasImages(show.images)).length,
    markedAsDecor: decorShows.length,
  };

  const onlineUsers = (onlineResult.results || []).map((online) => ({
    id: online.id,
    username: online.username,
    name: online.name,
    role: online.role,
    lastSeenSecondsAgo: Math.max(0, now - Number(online.last_seen || 0)),
  }));

  return NextResponse.json({
    windowDays: days,
    fromDate: new Date(since * 1000).toISOString().slice(0, 10),
    toDate: new Date(until * 1000).toISOString().slice(0, 10),
    generatedAt: now,
    dailyActive: dailyResult.results || [],
    dailyEvents: dailyEventsResult.results || [],
    totals: {
      events: Number(totals?.events || 0),
      views: Number(totals?.views || 0),
      pdfExports: Number(totals?.pdfExports || 0),
      excelExports: Number(totals?.excelExports || 0),
      publishes: Number(totals?.publishes || 0),
      failedEvents: Number(totals?.failedEvents || 0),
      cancelledEvents: Number(totals?.cancelledEvents || 0),
    },
    activeUsers: Number(activeUsersRow?.count || 0),
    actionsByType: actionsResult.results || [],
    activityByRole: roleActivityResult.results || [],
    categoryDistribution: categoriesResult.results || [],
    decorStats,
    topShows: topShowsResult.results || [],
    topExports: topExportsResult.results || [],
    incompletePrograms,
    incompleteCount: incompletePrograms.length,
    totalShows: shows.length,
    onlineUsers,
    onlineCount: onlineUsers.length,
  }, { headers: { 'Cache-Control': 'no-store, private' } });
}
