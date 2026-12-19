import { useEffect, useRef, type ReactNode } from "react";

export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  danger,
  alternative,
  onConfirm,
  onCancel,
}: {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  /** A second way to go ahead, shown before the main one. */
  alternative?: { label: string; onClick: () => void };
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div
        className="modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="confirm-title">{title}</h2>
        <div className="modal-body">{body}</div>
        <div className="modal-actions">
          <button className="btn" ref={cancelRef} onClick={onCancel}>
            Cancel
          </button>
          {alternative && (
            <button className="btn" onClick={alternative.onClick} data-testid="confirm-alternative">
              {alternative.label}
            </button>
          )}
          <button className={`btn ${danger ? "btn-danger" : "btn-primary"}`} onClick={onConfirm} data-testid="confirm-btn">
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
