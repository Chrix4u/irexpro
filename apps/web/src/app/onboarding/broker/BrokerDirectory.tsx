'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BrokerRegistryEntry } from '@irexpro/types';
import { deriveProviderCertificationState, isBrokerConnectionRuntimeReady } from '@irexpro/types';

// Official cTrader directory cards and broker images from its linked
// config.ctradercloud.com brand assets, checked 2026-12-31.
// This is an informational directory, never an execution allowlist.
const BROKERS = [
  { name: 'Pepperstone', icon: 'pepperstone', registryId: 'pepperstone-ctrader', href: 'https://ctrader.com/brokers/pepperstone' },
  { name: 'IC Markets', icon: 'icmarkets', registryId: 'icmarkets-ctrader', href: 'https://ctrader.com/brokers/icmarkets' },
  { name: 'FxPro', icon: 'fxpro', registryId: 'ctrader', href: 'https://ctrader.com/brokers/FxPro' },
] as const;

export function BrokerDirectory({ registry, onClose }: { registry: BrokerRegistryEntry[]; onClose: () => void }) {
  const close = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const entries = BROKERS.filter(b => b.name.toLowerCase().includes(query.trim().toLowerCase()));

  useEffect(() => {
    const prior = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    close.current?.focus();
    return () => {
      document.body.style.overflow = overflow;
      prior?.focus();
    };
  }, []);

  return createPortal(
    <div className="confirm-overlay broker-directory-overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={panel} className="confirm-dialog broker-directory" role="dialog" aria-modal="true" aria-labelledby="broker-directory-title" onKeyDown={e => {
        if (e.key === 'Escape') { e.preventDefault(); onClose(); }
        if (e.key === 'Tab') {
          const items = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input') ?? []);
          const first = items[0], last = items[items.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
        }
      }}>
        <header className="broker-directory__header">
          <div><h2 id="broker-directory-title">Choose a cTrader broker</h2><p className="muted">Compare providers, then open their official account page.</p></div>
          <button className="btn btn--secondary" type="button" ref={close} onClick={onClose} aria-label="Close broker directory">Close</button>
        </header>
        <div className="broker-directory__body">
          <label className="input-label" htmlFor="broker-directory-search">Search brokers</label>
          <input className="input" id="broker-directory-search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search by name" />
          <p className="muted text-sm">Check your country, account terms, regulatory entity and costs before signing up. A DEMO account is recommended to learn. Listing is not a recommendation or a promise of LIVE support.</p>
          {entries.length === 0 && <p role="status">No featured match. Use the full cTrader directory below.</p>}
          <div className="broker-directory__list">
            {entries.map(b => {
              const entry = registry.find(r => r.id === b.registryId);
              const ready = Boolean(entry?.adapterAvailable && isBrokerConnectionRuntimeReady(entry));
              const certified = b.registryId !== 'ctrader' && ready && (entry?.certificationState ?? deriveProviderCertificationState(entry?.productionLiveVerification)) === 'CERTIFIED';
              return <article key={b.name} className="broker-directory__row">
                {/* Logos are stored locally; browsing this dialog sends no request to brokers. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={'/brokers/' + b.icon + '.png'} width="52" height="52" alt="" />
                <div><h3>{b.name}</h3><p className="text-sm muted">{!ready ? 'Account setup / connection readiness must be checked' : certified ? 'iRexPro LIVE-certified provider; individual account checks still apply' : 'cTrader connection available for evaluation; LIVE certification not established'}</p></div>
                <a href={b.href} target="_blank" rel="noopener noreferrer" className="btn btn--secondary" aria-label={'View ' + b.name + ' on cTrader'}>View broker ↗</a>
              </article>;
            })}
          </div>
          <a className="btn btn--secondary" href="https://ctrader.com/en/brokers" target="_blank" rel="noopener noreferrer">All cTrader brokers ↗</a>
          <div className="broker-directory__steps">
            <strong>After registration</strong>
            <ol><li>Choose cTrader as the platform, and create a DEMO or LIVE trading account with the broker.</li><li>Verify your email and any identity documents on the broker’s official website. Use the cTrader ID associated with that account.</li><li>Return here and choose your broker or Other cTrader broker. Authorize and link the account you want.</li><li>Connect and verify your account before setting your trading preferences. LIVE involves real money and losses are possible.</li></ol>
          </div>
        </div>
      </div>
    </div>, document.body);
}
