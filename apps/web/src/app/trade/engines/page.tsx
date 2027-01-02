import { TradingEnginesPanel } from '@/components/trading/TradingEnginesPanel';

export const metadata = {
  title: 'Trading Engines — iRexPro',
  description: 'Configure the Standard AI, Rapid AI Scalping and Extended AI Scalping engines.',
};

export default function TradingEnginesPage() {
  return (
    <main className="trading-engines-page">
      <h1>Trading Engines</h1>
      <p>
        Enable any combination of the three engines. Each engine runs independently and
        concurrently; disabling one drains it (no new entries, open positions keep being
        managed) without affecting the others.
      </p>
      <TradingEnginesPanel />
    </main>
  );
}
