/** GitHub sideload QA is a separate signing/distribution lineage from the store builds. */
export const QA_SIGNER_SHA256 = 'fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c';
const PACKAGE = 'com.irexpro.mobile';
const REPOSITORY = 'https://github.com/Chrix4u/irexpro';
const RELEASES = 'https://api.github.com/repos/Chrix4u/irexpro/releases?per_page=30';
const APK = 'app-release.apk';
const MANIFEST = 'irexpro-android-update.json';
const HASH = /^[a-f0-9]{64}$/;
const TAG = /^irexpro-android-qa-v(\d{1,5}\.\d{1,5}\.\d{1,5})-build([1-9]\d{0,9})$/;
export type AndroidUpdate = { versionCode: number; versionName: string; url: string };
export type FetchJson = (url: string) => Promise<unknown>;
type ObjectValue = Record<string, unknown>;
const obj = (value: unknown): ObjectValue | null => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as ObjectValue : null;
const int = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max;

function asset(release: ObjectValue, name: string, base: string, max: number) {
  if (!Array.isArray(release.assets)) return null;
  const matches = release.assets.map(obj).filter(x => x?.name === name);
  const a = matches.length === 1 ? matches[0] : null;
  if (!a || a.state !== 'uploaded' || !int(a.size, max) || a.browser_download_url !== base + '/' + name ||
      typeof a.digest !== 'string' || !a.digest.startsWith('sha256:') || !HASH.test(a.digest.slice(7))) return null;
  return { size: a.size, sha256: a.digest.slice(7), url: base + '/' + name };
}
function candidate(value: unknown, installed: number) {
  const release = obj(value);
  if (!release || release.draft !== false || release.prerelease !== true ||
      typeof release.published_at !== 'string' || !Number.isFinite(Date.parse(release.published_at)) ||
      typeof release.tag_name !== 'string') return null;
  const match = TAG.exec(release.tag_name);
  if (!match) return null;
  const versionCode = Number(match[2]);
  if (!int(versionCode, 2_100_000_000) || versionCode <= installed) return null;
  const base = REPOSITORY + '/releases/download/' + release.tag_name;
  const apk = asset(release, APK, base, 250 * 1024 * 1024);
  const manifest = asset(release, MANIFEST, base, 4096);
  return apk && manifest ? {versionCode, versionName: match[1], apk, manifest} : null;
}

/** Only exact published QA release assets are accepted. Android still verifies
 * the downloaded APK's actual signing certificate when the user installs it. */
export async function findAndroidUpdate(installedVersionCode: number, fetchJson: FetchJson): Promise<AndroidUpdate | null> {
  if (!int(installedVersionCode, 2_100_000_000)) return null;
  try {
    const releases = await fetchJson(RELEASES);
    if (!Array.isArray(releases)) return null;
    const candidates = releases.map(value => candidate(value, installedVersionCode)).filter(x => x !== null)
      .sort((a,b) => b.versionCode - a.versionCode);
    const latest = candidates[0];
    if (!latest || candidates[1]?.versionCode === latest.versionCode) return null;
    const m = obj(await fetchJson(latest.manifest.url));
    if (!m || m.schemaVersion !== 1 || m.channel !== 'github-qa' || m.packageName !== PACKAGE ||
      m.versionName !== latest.versionName || m.versionCode !== latest.versionCode ||
      m.signerSha256 !== QA_SIGNER_SHA256 || m.apkSha256 !== latest.apk.sha256 || m.apkSize !== latest.apk.size) return null;
    return { versionName: latest.versionName, versionCode: latest.versionCode, url: latest.apk.url };
  } catch {
    return null; // Offline, rate-limited or invalid data cannot block trading or authentication.
  }
}

/** Public request only: never send account data, credentials or device identifiers. */
export async function fetchUpdateJson(url: string): Promise<unknown> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 8000);
  try {
    const response = await fetch(url, { signal: abort.signal, headers: { Accept: 'application/json' } });
    if (!response.ok) throw Error('Update check unavailable');
    const body = await response.text();
    if (body.length > 512 * 1024) throw Error('Update response too large');
    return JSON.parse(body);
  } finally { clearTimeout(timer); }
}
