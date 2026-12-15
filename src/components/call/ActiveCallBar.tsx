'use client';

import { Icon } from '@/components/ui/Icon';
import { useTranslation } from '@/components/providers/LanguageProvider';

interface ActiveCallBarProps {
  visible: boolean;
  partnerName: string;
  callDuration: number;
  onRestore: () => void;
  onEnd: () => void;
}

function formatDuration(seconds: number) {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export function ActiveCallBar({
  visible,
  partnerName,
  callDuration,
  onRestore,
  onEnd,
}: ActiveCallBarProps) {
  const { t } = useTranslation();

  if (!visible) return null;

  return (
    <div className="fixed bottom-[calc(5.875rem+env(safe-area-inset-bottom,0px))] lg:bottom-4 left-1/2 z-[45] flex max-w-[calc(100vw-1.5rem)] -translate-x-1/2 items-center gap-2 sm:gap-3 rounded-full border border-slate-200 bg-slate-900 py-2 pl-3 sm:pl-4 pr-2 text-white shadow-lg">
      <span className="relative inline-flex size-2 shrink-0 rounded-full bg-success-500" aria-hidden="true">
        <span className="absolute inset-0 rounded-full bg-success-500 status-ping" />
      </span>
      <div className="min-w-0">
        <p className="truncate text-xs font-semibold leading-tight text-white">{partnerName}</p>
        <p className="font-mono text-[11px] tabular-nums text-slate-300">{formatDuration(callDuration)}</p>
      </div>
      <button
        type="button"
        onClick={onRestore}
        title={t.comms.voice.returnToCall}
        className="inline-flex shrink-0 whitespace-nowrap cursor-pointer items-center gap-1.5 rounded-full border border-slate-600 bg-slate-800 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
      >
        <Icon name="phone" className="size-3.5 shrink-0" />
        <span>{t.comms.voice.returnToCall}</span>
      </button>
      <button
        type="button"
        onClick={onEnd}
        title={t.comms.voice.endCall}
        className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-danger-600 text-white transition-colors hover:bg-danger-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
      >
        <Icon name="phoneOff" className="size-4" />
      </button>
    </div>
  );
}