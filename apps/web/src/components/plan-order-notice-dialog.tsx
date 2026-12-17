import { ModalSheet } from '@/components/modal-sheet';
import { t } from '@/i18n';

export function PlanOrderNoticeDialog({ onClose }: { onClose: () => void }) {
  return (
    <ModalSheet onClose={onClose} className='md:w-100'>
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='font-semibold text-sm'>{t('perp-notice')}</div>
        <div className='text-[11px] text-muted-foreground leading-snug'>
          {t('perp-trigger-order-may-not-triggered-due')}
        </div>
        <button
          type='button'
          onClick={onClose}
          className='rounded-md bg-primary py-2.5 font-bold text-[13px] text-primary-foreground transition-[filter] hover:brightness-110'
        >
          {t('perp-ok')}
        </button>
      </div>
    </ModalSheet>
  );
}
