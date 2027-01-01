import { findAndroidUpdate, type FetchJson, QA_SIGNER_SHA256 } from '../android-update';

const checksum = 'a'.repeat(64);
const manifestDigest = 'b'.repeat(64);
const makeRelease = (versionCode: number, versionName = '0.1.9') => {
  const tag = `irexpro-android-qa-v${versionName}-build${versionCode}`;
  const url = `https://github.com/Chrix4u/irexpro/releases/download/${tag}`;
  return {
    tag_name: tag, draft: false, prerelease: true, published_at: '2027-01-01T00:00:00Z',
    assets: [
      { name: 'app-release.apk', state: 'uploaded', size: 62400000, digest: 'sha256:' + checksum, browser_download_url: url + '/app-release.apk' },
      { name: 'irexpro-android-update.json', state: 'uploaded', size: 404, digest: 'sha256:' + manifestDigest, browser_download_url: url + '/irexpro-android-update.json' },
    ],
  };
};
const makeManifest = (versionCode: number, overrides = {}) => ({
  schemaVersion: 1, channel: 'github-qa', packageName: 'com.irexpro.mobile',
  versionName: '0.1.9', versionCode, signerSha256: QA_SIGNER_SHA256,
  apkSha256: checksum, apkSize: 62400000, ...overrides,
});
const fetcher = (releases: unknown, manifest: unknown): FetchJson => jest.fn(async url =>
  url.startsWith('https://api.github.com/') ? releases : manifest,
);

test('selects a strictly newer published QA APK and links directly to the exact asset', async () => {
  const result = await findAndroidUpdate(9, fetcher([makeRelease(10), makeRelease(8)], makeManifest(10)));
  expect(result).toEqual({versionCode:10,versionName:'0.1.9',url:'https://github.com/Chrix4u/irexpro/releases/download/irexpro-android-qa-v0.1.9-build10/app-release.apk'});
});
test('does not offer same/older versions, drafts, normal unrelated releases or ZIPs', async () => {
  const draft = {...makeRelease(12),draft:true};
  const unrelated = {...makeRelease(13),prerelease:false};
  const zip = makeRelease(14); zip.assets[0].name = 'app-release.zip';
  const f = fetcher([makeRelease(9),makeRelease(8),draft,unrelated,zip],makeManifest(14));
  await expect(findAndroidUpdate(9,f)).resolves.toBeNull();
  expect(f).toHaveBeenCalledTimes(1);
});
test.each([
  {packageName:'another.app'},{signerSha256:'f'.repeat(64)},{apkSha256:'c'.repeat(64)},
  {apkSize:123},{versionCode:9},{channel:'production'},
])('rejects incompatible manifest %p', async overrides => {
  await expect(findAndroidUpdate(9,fetcher([makeRelease(10)],makeManifest(10,overrides)))).resolves.toBeNull();
});
test('rejects untrusted APK URL and missing asset digest', async () => {
  const bad = makeRelease(10); bad.assets[0].browser_download_url = 'https://outside.example/app-release.apk';
  const noDigest = makeRelease(11); noDigest.assets[0].digest = '';
  await expect(findAndroidUpdate(9,fetcher([bad,noDigest],makeManifest(10)))).resolves.toBeNull();
});
test('offline or malformed responses are nonblocking', async () => {
  await expect(findAndroidUpdate(9,async () => {throw Error('offline')})).resolves.toBeNull();
  await expect(findAndroidUpdate(9,fetcher({message:'rate limited'},null))).resolves.toBeNull();
});
