import { useEffect, useRef, useState } from 'react';
import { AppState, Linking, Platform } from 'react-native';
import appConfig from '../../app.json';
import { ActionDialog } from './ui';
import { type AndroidUpdate, fetchUpdateJson, findAndroidUpdate } from '../lib/android-update';

const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const enabled = () => Platform.OS === 'android' && process.env.EXPO_PUBLIC_ANDROID_UPDATE_CHANNEL === 'github-qa';

export function AndroidUpdatePrompt() {
  const [update, setUpdate] = useState<AndroidUpdate | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const checkedAt = useRef(0);
  const inFlight = useRef(false);
  const dismissed = useRef(0);

  useEffect(() => {
    if (!enabled()) return;
    let mounted = true;
    async function check() {
      if (inFlight.current || Date.now() - checkedAt.current < CHECK_INTERVAL_MS) return;
      inFlight.current = true;
      checkedAt.current = Date.now();
      try {
        // The GitHub QA workflow builds directly from app.json and validates the
        // actual APK code against it; store/remote-version builds never opt in.
        const result = await findAndroidUpdate(appConfig.expo.android.versionCode, fetchUpdateJson);
        if (mounted && result && result.versionCode > dismissed.current) {
          setFailed(false);
          setUpdate(result);
        }
      } finally { inFlight.current = false; }
    }
    void check();
    const subscription = AppState.addEventListener('change', state => { if (state === 'active') void check(); });
    return () => { mounted = false; subscription.remove(); };
  }, []);

  if (!update) return null;
  function later() {
    if (update) dismissed.current = update.versionCode;
    setUpdate(null);
    setFailed(false);
  }
  async function download() {
    if (!update || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await Linking.openURL(update.url);
      later();
    } catch { setFailed(true); }
    finally { setBusy(false); }
  }
  return <ActionDialog
    visible title="iRexPro update available" kicker="ANDROID QA UPDATE"
    message={`Version ${update.versionName} (build ${update.versionCode}) is ready to download.`}
    detailLines={['Download the standalone APK from the official iRexPro GitHub release.', 'Android will ask you to confirm the installation. You can keep using the app if you choose Later.']}
    confirmLabel="Download update" cancelLabel="Later" busy={busy}
    status={failed ? {tone:'error',message:'Could not open the download. Please try again.'} : null}
    onConfirm={() => void download()} onCancel={later}
  />;
}
