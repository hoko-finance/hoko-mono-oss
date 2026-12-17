import { NotificationSettingsPanel } from '@/components/notification-settings';
import { PageBreadcrumb } from '@/components/page-breadcrumb';
import { t } from '@/i18n';

/**
 * Standalone notification settings page (`/notifications/settings`).
 *
 * It exists for small screens: on narrow screens `/notifications` shows only
 * the message list (the settings column would take a screen and a half,
 * pushing the messages you actually want below the fold), so settings are
 * reached here via "我的 → 通知设置" (Me → Notification settings) instead.
 * On large screens both paths work: edit in place in the right column, or
 * open this page directly; both render the same panel component.
 */
export function NotificationSettingsPage() {
  return (
    <section className='mx-auto max-w-180 px-4 py-4 md:px-6 md:py-6'>
      <PageBreadcrumb current={t('shell-notification-settings')} />
      <div className='rounded-lg border border-input bg-card p-4.5'>
        <NotificationSettingsPanel />
      </div>
    </section>
  );
}
