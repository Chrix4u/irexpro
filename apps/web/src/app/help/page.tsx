'use client';

import Link from 'next/link';
import { DashboardShell, LoadingSpinner } from '@/components/ui';
import { useAuth } from '@/context/auth-context';
import { GuideContent } from './guide-content';
import './help.css';

export default function HelpPage() {
  const { user, logout, restoring } = useAuth();
  if (restoring) return <div className="irex-guide--public"><LoadingSpinner text="Restoring session…" /></div>;

  if (!user) return (
    <div className="irex-guide--public">
      <header className="irex-guide__public-header">
        <Link href="/" prefetch={false}>iRexPro</Link>
        <div><Link href="/login" className="btn btn--secondary btn--sm">Log in</Link> <Link href="/register" className="btn btn--primary btn--sm">Create account</Link></div>
      </header>
      <GuideContent />
    </div>
  );
  return (
    <DashboardShell user={user} onLogout={logout} activeRoute="/help" title="Help & guides">
      <GuideContent />
    </DashboardShell>
  );
}
