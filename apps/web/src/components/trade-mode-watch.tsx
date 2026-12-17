import { useEffect } from 'react';
import { toast } from 'react-toastify';
import { t } from '@/i18n';
import { TRADE_MODE, type TradeMode } from '@/lib/paper-mode';
import {
  modeChangedElsewhere,
  PAPER_PROBLEM_MESSAGE,
  takeFallbackNotice,
} from '@/lib/paper-switch/fallback';

function sessionStore(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Live host only (mounted where `CAN_SWITCH_TRADE_MODE`), renders nothing
 * (#2352):
 *
 * - After a fallback to live (lib/paper-switch/fallback.ts) the reason was
 *   carried across the reload; say it once, now that the page — and its
 *   toast container — is up.
 * - Another tab switching modes doesn't touch this one (each page keeps the
 *   mode it loaded in, and every request it sends says so, so it can't
 *   trade on the wrong side), but the two tabs now disagree. Offer a reload
 *   rather than doing it: this page may hold a half-filled order form.
 *
 * `mode` / `storage` override the page's (tests)
 */
export function TradeModeWatch({
  mode = TRADE_MODE,
  storage = sessionStore(),
}: {
  mode?: TradeMode;
  storage?: Pick<Storage, 'getItem' | 'removeItem'> | null;
} = {}) {
  useEffect(() => {
    if (mode === 'live') {
      const problem = takeFallbackNotice(storage);
      if (problem) {
        toast.warning(t(PAPER_PROBLEM_MESSAGE[problem]), {
          toastId: 'paper-fallback',
        });
      }
    }
    const onStorage = (e: StorageEvent) => {
      if (!modeChangedElsewhere(e, mode)) return;
      toast.info(t('paper-mode-changed-elsewhere'), {
        toastId: 'trade-mode-changed-elsewhere',
        autoClose: false,
        closeOnClick: false,
        onClick: () => location.reload(),
      });
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [mode, storage]);
  return null;
}
