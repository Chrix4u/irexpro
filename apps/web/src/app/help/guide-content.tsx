'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { GuideIcon } from '@/components/icons';
import { matchingGuideTopics } from './guide-topics';

export function GuideContent() {
  const [query, setQuery] = useState('');
  const topics = matchingGuideTopics(query);
  const hasQuery = query.trim().length > 0;
  // The auth shell may finish restoring after the browser first navigates to
  // a topic hash. Resolve it after this guide mounts so contextual help links
  // land on the requested article, including after a hard refresh.
  useEffect(() => {
    const target = document.getElementById(window.location.hash.slice(1));
    if (target) target.scrollIntoView?.({ block: 'start' });
  }, []);

  return (
    <main className="irex-guide" id="guide-top">
      <header className="irex-guide__hero">
        <div className="irex-guide__eyebrow"><GuideIcon size={22} /> USER GUIDE</div>
        <h1>Help &amp; guides</h1>
        <p>Learn iRexPro from registration to reading your results. Follow the practice walkthrough if this is your first time, or search for a control or a message you see in the app.</p>
        <div className="irex-guide__risk">
          <strong>Start with practice funds.</strong> Automated forex trading involves risk and never guarantees a profit. LIVE can lose real money. This guide describes app controls and does not recommend real-money trades or risk settings.
        </div>
      </header>

      <section className="irex-guide__search" aria-label="Find a guide topic">
        <label htmlFor="guide-search">Search the guide</label>
        <div className="irex-guide__search-row">
          <input id="guide-search" className="input" type="search" value={query}
            placeholder="e.g. broker, daily loss, margin, reports"
            onChange={event => setQuery(event.target.value)} />
          {query.length > 0 && <button type="button" className="btn btn--secondary" onClick={() => setQuery('')}>Clear search</button>}
        </div>
        <p role="status">{hasQuery ? `${topics.length} matching topics` : `${topics.length} guide topics`}</p>
      </section>

      {topics.length > 0 ? <>
        <nav aria-label="Guide topics" className="irex-guide__topics">
          {(['Getting started', 'AI Trading', 'Account & reports'] as const).map(category => {
            const group = topics.filter(topic => topic.category === category);
            return group.length > 0 && (
              <div key={category} className="irex-guide__topic-group">
                <h2>{category}</h2>
                <ul>{group.map(topic => (
                  <li key={topic.id}><a href={`#${topic.id}`}>{topic.title}<span aria-hidden="true">↓</span></a></li>
                ))}</ul>
              </div>
            );
          })}
        </nav>
        <div className="irex-guide__articles">
          {topics.map(topic => (
            <article key={topic.id} id={topic.id} tabIndex={-1} aria-labelledby={`heading-${topic.id}`} className="irex-guide__article">
              <span className="irex-guide__category">{topic.category}</span>
              <h2 id={`heading-${topic.id}`}>{topic.title}</h2>
              <p>{topic.intro}</p>
              {topic.sections.map(section => {
                const List = section.numbered ? 'ol' : 'ul';
                return <section key={section.title} className="irex-guide__section">
                  <h3>{section.title}</h3>
                  <List>{section.items.map(item => <li key={item}>{item}</li>)}</List>
                </section>;
              })}
              <footer className="irex-guide__links">
                {topic.links.map(link => <Link prefetch={false} key={link.href} href={link.href} className="btn btn--secondary btn--sm">{link.label}<span aria-hidden="true">↗</span></Link>)}
                <a className="irex-guide__up" href="#guide-top">Back to topics ↑</a>
              </footer>
            </article>
          ))}
        </div>
      </> : <div className="irex-guide__empty">
        <p><strong>No topics match your search.</strong></p>
        <p>Try a shorter phrase such as broker, risk, password or reports.</p>
      </div>}
    </main>
  );
}
