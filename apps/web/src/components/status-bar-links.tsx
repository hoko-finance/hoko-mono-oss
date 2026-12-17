import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@hoko/ui';
import { ChevronUp } from 'lucide-react';
import { EDITION_SERVICE_LINKS } from '@/edition';
import { t } from '@/i18n';
import { LEGAL_URLS } from '@/lib/legal';
import { type StatusBarLink, statusBarLinks } from '@/lib/statusbar-links';

const LINKS = statusBarLinks(EDITION_SERVICE_LINKS, LEGAL_URLS);

/** New tab for pages (the terminal keeps its state); mailto: as is */
function linkProps(l: StatusBarLink) {
  return l.external
    ? { href: l.href, target: '_blank', rel: 'noopener noreferrer' }
    : { href: l.href };
}

/**
 * Small links at the right end of the desktop status bar (#1857).
 *
 * Laid out inline only from 1440px: below that the five links (~250px)
 * would come straight out of the watchlist strip in the middle, which is
 * what the bar is for day to day. Narrower windows get one "条款与支持"
 * (Legal & support) menu with the same links — the inline and menu forms
 * are both rendered and switched by CSS, so resizing never re-mounts state.
 */
export function StatusBarLinks() {
  return (
    <>
      <nav
        aria-label={t('shell-legal-support')}
        className='hidden items-center min-[1440px]:flex'
      >
        {LINKS.map((l) => (
          <a
            key={l.key}
            {...linkProps(l)}
            className='whitespace-nowrap rounded px-1.5 transition-colors hover:bg-accent hover:text-foreground'
          >
            {t(l.label)}
          </a>
        ))}
      </nav>
      <div className='min-[1440px]:hidden'>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              type='button'
              className='flex h-5 items-center gap-0.5 whitespace-nowrap rounded px-1.5 transition-colors hover:bg-accent hover:text-foreground'
            >
              {t('shell-legal-support')}
              <ChevronUp size={11} className='shrink-0' />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side='top' align='end' className='min-w-32'>
            {LINKS.map((l) => (
              <DropdownMenuItem key={l.key} asChild className='text-[12px]'>
                <a {...linkProps(l)}>{t(l.label)}</a>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </>
  );
}
