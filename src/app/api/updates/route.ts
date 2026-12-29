import { NextResponse } from 'next/server';
import packageJson from '../../../../package.json';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type GitHubRelease = {
  tag_name?: string;
  name?: string | null;
  body?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string | null;
  html_url?: string;
  assets?: Array<{
    name?: string;
    browser_download_url?: string;
    content_type?: string;
    size?: number;
  }>;
};

function versionParts(value: string): { numbers: number[]; prerelease: boolean } | null {
  const match = String(value || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: Boolean(match[4]) };
}

export function compareReleaseVersions(left: string, right: string): number {
  const a = versionParts(left);
  const b = versionParts(right);
  if (!a || !b) return 0;
  for (let index = 0; index < 3; index += 1) {
    if (a.numbers[index] !== b.numbers[index]) return a.numbers[index] > b.numbers[index] ? 1 : -1;
  }
  if (a.prerelease !== b.prerelease) return a.prerelease ? -1 : 1;
  return 0;
}

export async function GET() {
  const currentVersion = String(packageJson.version || '0.0.0');
  const checkedAt = new Date().toISOString();

  try {
    const response = await fetch('https://api.github.com/repos/salbeheshti-lang/banke-rasane/releases?per_page=10', {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'BankResaneh-Update-Center',
      },
      cache: 'force-cache',
      next: { revalidate: 300 },
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) throw new Error('Release feed unavailable');

    const raw = await response.json() as GitHubRelease[];
    const releases = (Array.isArray(raw) ? raw : [])
      .filter((release) => !release.draft && release.tag_name)
      .map((release) => {
        const version = String(release.tag_name || '').replace(/^v/i, '');
        return {
          version,
          tag: String(release.tag_name || ''),
          title: String(release.name || release.tag_name || 'به‌روزرسانی بانک رسانه'),
          notes: String(release.body || ''),
          publishedAt: release.published_at || null,
          url: String(release.html_url || ''),
          prerelease: release.prerelease === true,
          assets: (Array.isArray(release.assets) ? release.assets : [])
            .filter((asset) => /\.(exe|apk)$/i.test(String(asset.name || '')) && /^https:\/\//i.test(String(asset.browser_download_url || '')))
            .map((asset) => ({
              name: String(asset.name || ''),
              url: String(asset.browser_download_url || ''),
              contentType: String(asset.content_type || ''),
              size: Number(asset.size || 0),
            })),
        };
      });

    releases.sort((left, right) => compareReleaseVersions(right.version, left.version));
    const latest = releases.find((release) => !release.prerelease) || null;
    const latestVersion = latest?.version || currentVersion;
    return NextResponse.json({
      currentVersion,
      latestVersion,
      updateAvailable: compareReleaseVersions(latestVersion, currentVersion) > 0,
      latestRelease: latest,
      releases,
      checkedAt,
      source: 'github-releases',
    }, {
      headers: {
        'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=600',
      },
    });
  } catch {
    return NextResponse.json({
      currentVersion,
      latestVersion: currentVersion,
      updateAvailable: false,
      latestRelease: null,
      releases: [],
      checkedAt,
      source: 'local-fallback',
      message: 'دریافت فهرست انتشارها موقتاً در دسترس نیست.',
    }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  }
}
