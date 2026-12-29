"use client";

import { useEffect, useId, useRef, type ReactNode, type RefObject } from "react";

export function RiskSettingsDialog({ title, description, busy, triggerRef, onClose, children, className, testId }: {
  title: string;
  description: string;
  busy: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    const trigger = triggerRef.current;
    if (!dialog) return;
    dialog.showModal();
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      dialog.close();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [triggerRef]);

  return (
    <dialog ref={dialogRef} className={["live-policy-modal", className].filter(Boolean).join(" ")} data-testid={testId} aria-labelledby={titleId}
      aria-describedby={descriptionId} onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
      <header className="live-policy-modal__header">
        <div>
          <h3 id={titleId}>{title}</h3>
          <p id={descriptionId}>{description}</p>
        </div>
        <button ref={closeRef} type="button" className="live-policy__refresh" onClick={onClose} disabled={busy}>Close</button>
      </header>
      <div className="live-policy-modal__body">{children}</div>
    </dialog>
  );
}
