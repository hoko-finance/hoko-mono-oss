import { cn } from '@hoko/ui';
import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Compass,
  Copy,
  Ellipsis,
  EllipsisVertical,
  History,
  Link,
  Lock,
  Plus,
  Send,
  Share,
  SquarePlus,
  Star,
  X,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { MODAL_BODY, ModalSheet } from '@/components/modal-sheet';
import { t } from '@/i18n';
import type { InstallHintKind } from '@/lib/install-hint-policy';
import { BRAND } from '@/lib/product-brand';

/**
 * Illustrated step-by-step guide for "添加到主屏" (Add to Home Screen)
 * (opened from the pwa-prompts banner).
 *
 * The illustrations are **hand-built UI sketches**, not device screenshots:
 *  - Screenshots go stale with OS versions (iOS 26 just moved Safari's
 *    "分享" (Share) into "···"); sketches draw only the essentials and keep
 *    up with a one-line change;
 *  - Screenshots are bitmaps needing a set per light/dark theme and per
 *    language, plus SW precache; here they render with theme variables and
 *    t(), so both themes and both languages match for free at almost zero
 *    size;
 *  - The key point (where to tap) is marked with a primary-color outline +
 *    pulsing halo; screenshots would need extra annotations overlaid.
 * The cost is "similar but not identical" to the real device — so the text
 * on each step is what's accurate; the image only conveys "roughly where on
 * the screen, and what it looks like".
 */
export function InstallGuideSheet({
  kind,
  onClose,
}: {
  kind: Exclude<InstallHintKind, 'android-prompt'>;
  onClose: () => void;
}) {
  const steps = STEPS[kind];
  return (
    <ModalSheet onClose={onClose} className='md:w-100'>
      <div className={MODAL_BODY}>
        <div className='font-semibold text-sm'>
          {kind === 'in-app'
            ? t('shell-open-browser-first')
            : t(BRAND.installTitle)}
        </div>
        <div className='mt-1 text-[11px] text-muted-foreground'>
          {kind === 'in-app'
            ? t('shell-app-browsers-cant-add-pages-home')
            : t(BRAND.installGuideDesc)}
        </div>
        <ol className='mt-4 space-y-4'>
          {steps.map((step, i) => (
            <li key={step.caption}>
              <div className='mb-1.5 flex gap-2 text-[12px]'>
                <span className='flex size-4.5 shrink-0 items-center justify-center rounded-full bg-primary font-bold text-[10px] text-primary-foreground'>
                  {i + 1}
                </span>
                <span className='leading-snug'>{t(step.caption)}</span>
              </div>
              {step.art()}
            </li>
          ))}
        </ol>
        <button
          type='button'
          onClick={onClose}
          className='mt-5 w-full rounded-md bg-primary py-2.5 font-bold text-[13px] text-primary-foreground transition-[filter] hover:brightness-110'
        >
          {t('perp-ok')}
        </button>
      </div>
    </ModalSheet>
  );
}

type Step = {
  /**
   * Dictionary key, also used as the list key — never repeated within one
   * set of steps
   */
  caption: Parameters<typeof t>[0];
  art: () => ReactNode;
};

const STEPS: Record<Exclude<InstallHintKind, 'android-prompt'>, Step[]> = {
  ios: [
    {
      caption: 'shell-tap-safaris-share-button-bottom-ios',
      art: () => <IosToolbarArt />,
    },
    {
      caption: 'shell-scroll-down-share-menu-choose-add',
      art: () => <IosShareSheetArt />,
    },
    { caption: 'shell-tap-add-top-right-corner', art: () => <IosConfirmArt /> },
    {
      caption: BRAND.installOpenFromHome,
      art: () => <HomeScreenArt />,
    },
  ],
  'android-manual': [
    {
      caption: 'shell-tap-browser-menu-top-right-corner',
      art: () => <AndroidToolbarArt />,
    },
    {
      caption: 'shell-choose-add-home-screen-install-app',
      art: () => <AndroidMenuArt />,
    },
    { caption: 'shell-tap-install-dialog', art: () => <AndroidConfirmArt /> },
    {
      caption: BRAND.installOpenFromHome,
      art: () => <HomeScreenArt />,
    },
  ],
  'in-app': [
    { caption: 'shell-tap-top-right-corner', art: () => <InAppTopBarArt /> },
    {
      caption: 'shell-choose-open-browser-safari-iphone',
      art: () => <InAppMenuArt />,
    },
  ],
};

// —— Illustration parts ——

/**
 * The app name in the illustrations must match what the device shows at
 * that step, and the two platforms read different fields: iOS's confirm
 * page and home-screen icon use index.html's `apple-mobile-web-app-title`;
 * Android's install dialog uses the manifest's `name`, and the name under
 * the launcher icon uses `short_name` (vite.config.ts). All three are
 * the host's short name — Hoko Terminal on both hosts
 * (#1926, lib/product-brand.ts); when changing any of them, sync this.
 */
const APP_NAME = BRAND.shortName;

/**
 * Domain shown in the address bar: the current site's, matching what the
 * user sees
 */
function host() {
  return typeof location === 'undefined' ? 'hoko' : location.host;
}

/**
 * A "piece of a phone screen": each illustration draws only the part
 * relevant to the step
 */
function Frame({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      aria-hidden
      className={cn(
        'pointer-events-none select-none overflow-hidden rounded-xl border border-input bg-background text-[10px] text-foreground',
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * Key point: primary-color outline + pulsing halo (outline only under
 * reduced motion)
 */
function Spot({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'relative inline-flex items-center rounded-md text-primary ring-2 ring-primary',
        className,
      )}
    >
      <span className='absolute -inset-1 rounded-lg ring-2 ring-primary/50 motion-safe:animate-pulse' />
      {children}
    </span>
  );
}

/** Placeholder bars for page body: indicates "web content here" */
function PageLines() {
  return (
    <div className='space-y-1.5 px-3 py-3'>
      <div className='h-1.5 w-3/5 rounded-full bg-muted' />
      <div className='h-1.5 w-4/5 rounded-full bg-muted' />
      <div className='h-1.5 w-2/5 rounded-full bg-muted' />
    </div>
  );
}

function AppIcon({ className }: { className?: string }) {
  return (
    <img
      src={BRAND.appIcon}
      alt=''
      className={cn('size-7 rounded-[7px]', className)}
    />
  );
}

function IosToolbarArt() {
  return (
    <Frame>
      <PageLines />
      <div className='border-input border-t bg-card px-3 pt-2 pb-2.5'>
        <div className='mx-auto flex h-6 items-center justify-center gap-1 rounded-lg bg-muted text-muted-foreground'>
          <Lock size={9} />
          {host()}
        </div>
        <div className='mt-2 flex items-center justify-between px-2 text-primary/70'>
          <ChevronLeft size={16} />
          <ChevronRight size={16} className='opacity-40' />
          <Spot className='p-0.5'>
            <Share size={16} />
          </Spot>
          <BookOpen size={16} />
          <Copy size={16} />
        </div>
      </div>
    </Frame>
  );
}

function IosShareSheetArt() {
  const row = 'flex items-center justify-between px-3 py-1.5';
  return (
    <Frame className='bg-muted p-2.5'>
      <div className='mb-2 flex items-center gap-2 px-1'>
        <AppIcon />
        <div>
          <div className='font-semibold'>{APP_NAME}</div>
          <div className='text-muted-foreground'>{host()}</div>
        </div>
      </div>
      <div className='divide-y divide-input rounded-lg bg-card'>
        <div className={row}>
          {t('shell-copy')}
          <Copy size={12} className='text-muted-foreground' />
        </div>
        <div className={row}>
          {t('shell-add-reading-list')}
          <BookOpen size={12} className='text-muted-foreground' />
        </div>
      </div>
      <Spot className='mt-1.5 flex w-full rounded-lg bg-card'>
        <span className={cn(row, 'w-full font-semibold')}>
          {t('shell-add-home-screen')}
          <SquarePlus size={12} />
        </span>
      </Spot>
    </Frame>
  );
}

function IosConfirmArt() {
  return (
    <Frame className='bg-muted'>
      <div className='flex items-center justify-between border-input border-b bg-card px-3 py-2'>
        <span className='text-primary/70'>{t('order-cancel')}</span>
        <span className='font-semibold'>{t('shell-add-home-screen')}</span>
        <Spot className='px-1.5 py-0.5 font-semibold'>{t('shell-add')}</Spot>
      </div>
      <div className='m-2.5 flex items-center gap-2.5 rounded-lg bg-card p-2'>
        <AppIcon className='size-9 rounded-[9px]' />
        <div>
          <div className='font-semibold'>{APP_NAME}</div>
          <div className='text-muted-foreground'>{host()}</div>
        </div>
      </div>
    </Frame>
  );
}

function HomeScreenArt() {
  // Surround Hoko with a ring of "other apps" — this is the screen users
  // look for back on the home screen
  const slot = 'size-8 rounded-[8px] bg-muted';
  return (
    <Frame className='bg-linear-to-b from-muted/60 to-background px-4 py-3'>
      <div className='grid grid-cols-4 justify-items-center gap-y-2.5'>
        {[0, 1, 2, 3, 4].map((n) => (
          <div key={n} className={slot} />
        ))}
        <div className='flex flex-col items-center gap-0.5'>
          <Spot className='rounded-[9px]'>
            <AppIcon className='size-8 rounded-[8px]' />
          </Spot>
          {/* On a real device this row can't fit 13 characters either and
              gets truncated to something like "Hoko Termi…"; draw it the
              same */}
          <span className='max-w-16 truncate font-semibold'>{APP_NAME}</span>
        </div>
        <div className={slot} />
        <div className={slot} />
      </div>
    </Frame>
  );
}

function AndroidToolbarArt() {
  return (
    <Frame>
      <div className='flex items-center gap-2 border-input border-b bg-card px-2.5 py-2'>
        <div className='flex h-6 flex-1 items-center gap-1 rounded-full bg-muted px-2.5 text-muted-foreground'>
          <Lock size={9} />
          {host()}
        </div>
        <span className='flex size-4 items-center justify-center rounded border border-foreground/60 font-semibold text-[8px]'>
          1
        </span>
        <Spot className='p-0.5'>
          <EllipsisVertical size={14} />
        </Spot>
      </div>
      <PageLines />
    </Frame>
  );
}

function AndroidMenuArt() {
  const row = 'flex items-center gap-2.5 px-3 py-1.5';
  return (
    <Frame className='flex justify-end p-2'>
      <div className='w-4/5 rounded-lg border border-input bg-card py-1 shadow-md'>
        <div className={row}>
          <Plus size={12} className='text-muted-foreground' />
          {t('shell-new-tab')}
        </div>
        <div className={row}>
          <History size={12} className='text-muted-foreground' />
          {t('shell-history')}
        </div>
        <div className={row}>
          <Star size={12} className='text-muted-foreground' />
          {t('shell-bookmarks')}
        </div>
        <Spot className='mx-1 flex rounded-md'>
          <span className={cn(row, 'px-2 font-semibold')}>
            <SquarePlus size={12} />
            {t('shell-add-home-screen')}
          </span>
        </Spot>
      </div>
    </Frame>
  );
}

function AndroidConfirmArt() {
  return (
    <Frame className='bg-muted/60 p-3'>
      <div className='mx-auto w-4/5 rounded-xl bg-card p-3 shadow-md'>
        <div className='font-semibold text-[11px]'>
          {t('shell-install-app')}
        </div>
        <div className='mt-2 flex items-center gap-2'>
          <AppIcon />
          <div>
            <div className='font-semibold'>{APP_NAME}</div>
            <div className='text-muted-foreground'>{host()}</div>
          </div>
        </div>
        <div className='mt-2.5 flex justify-end gap-3'>
          <span className='py-0.5 text-primary/70'>{t('order-cancel')}</span>
          <Spot className='px-1.5 py-0.5 font-semibold'>
            {t('shell-install')}
          </Spot>
        </div>
      </div>
    </Frame>
  );
}

function InAppTopBarArt() {
  return (
    <Frame>
      <div className='flex items-center justify-between border-input border-b bg-card px-3 py-2'>
        <X size={14} />
        <span className='font-semibold'>{APP_NAME}</span>
        <Spot className='p-0.5'>
          <Ellipsis size={14} />
        </Spot>
      </div>
      <PageLines />
    </Frame>
  );
}

function InAppMenuArt() {
  const item = 'flex w-14 flex-col items-center gap-1 text-center';
  const disc =
    'flex size-9 items-center justify-center rounded-full bg-card text-muted-foreground';
  return (
    <Frame className='bg-muted px-3 pt-3 pb-3.5'>
      <div className='flex justify-around'>
        <div className={item}>
          <span className={disc}>
            <Send size={14} />
          </span>
          {t('shell-share')}
        </div>
        <div className={item}>
          <span className={disc}>
            <Link size={14} />
          </span>
          {t('shell-copy-link')}
        </div>
        <div className={item}>
          <Spot className='rounded-full'>
            <span className={cn(disc, 'text-primary')}>
              <Compass size={14} />
            </span>
          </Spot>
          <span className='font-semibold text-primary'>
            {t('shell-open-browser')}
          </span>
        </div>
      </div>
    </Frame>
  );
}
