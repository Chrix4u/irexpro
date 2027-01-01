"use client";

import { useId, useState } from "react";
import styles from "./TradingHelp.module.css";

/**
 * Contextual explanations use an in-flow disclosure, not an overlay.
 * This avoids covering trading actions and supports touch and keyboard alike.
 * Labels and content are explanatory only; never derive trading authority here.
 */
import { tradingHelpTopics as topics, type TradingHelpTopic } from "@irexpro/types/trading-help";
export type { TradingHelpTopic } from "@irexpro/types/trading-help";

export function TradingHelp({topic}: {topic: TradingHelpTopic}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const [label, text] = topics[topic];

  return (
    <span className={styles.root} data-expanded={expanded}>
      <button
        type="button"
        className={styles.trigger}
        aria-label={`Explain ${label}`}
        aria-expanded={expanded}
        aria-controls={id}
        aria-describedby={expanded ? id : undefined}
        onClick={() => setExpanded(value => !value)}
        onKeyDown={event => {
          if (event.key === "Escape" && expanded) {
            event.preventDefault();
            event.stopPropagation();
            setExpanded(false);
          }
        }}
      >
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true" focusable="false">
          <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.6"/>
          <path d="M12 10.5v6M12 7.5v.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/>
        </svg>
      </button>
      <span id={id} className={styles.note} hidden={!expanded}>{text}</span>
    </span>
  );
}
