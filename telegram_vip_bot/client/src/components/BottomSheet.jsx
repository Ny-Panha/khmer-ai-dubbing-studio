import React, { useEffect } from 'react';
import { X } from '@phosphor-icons/react';
import { tg } from '../utils/telegram';

export default function BottomSheet({ open, onClose, title, subtitle, children }) {
  useEffect(() => {
    if (!open || !tg?.BackButton) return;
    try {
      tg.BackButton.show();
      const handler = () => onClose?.();
      tg.BackButton.onClick(handler);
      return () => {
        tg.BackButton.offClick?.(handler);
        tg.BackButton.hide();
      };
    } catch {
      return undefined;
    }
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
    >
      <div
        className="animate-sheet-up w-full max-w-[540px] max-h-[88vh] overflow-y-auto rounded-t-[24px] border-t border-white/[0.1] bg-[#161618] px-4 pt-2"
        style={{ paddingBottom: 'calc(20px + var(--safe-bottom))' }}
      >
        <div className="mx-auto mb-3.5 mt-1 h-1 w-9 rounded-full bg-white/20" />
        <div className="mb-4 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="truncate text-[16px] font-semibold tracking-[-0.01em] text-[#F4F4F5]">{title}</h3>
            {subtitle && <p className="truncate text-xs text-zinc-400">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-white/[0.08] text-zinc-300 active:scale-95"
          >
            <X size={16} weight="bold" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
