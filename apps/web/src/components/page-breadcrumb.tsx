import { ChevronLeft } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { t } from '@/i18n';

/**
 * Path navigation at the top of second-level pages: "‹ parent / current
 * page", where parent is clickable and returns to the entry point.
 * Parent defaults to "设置" (Settings) — these pages all sit under the
 * "我的/设置" (Me/Settings) hub in the information architecture; when
 * reached from another entry (option order panel, workspace onboarding
 * tasks), the navigating side declares the real source via
 * location.state.breadcrumbFrom so the path doesn't lie.
 * State lives in the history entry and survives refresh; typing the URL
 * directly falls back to the default parent.
 */

export interface BreadcrumbFrom {
  label: string;
  to: string;
}

/**
 * For the navigating side: navigate(to, { state: breadcrumbState(...) }) or
 * <Link state={...}>
 */
export function breadcrumbState(from: BreadcrumbFrom) {
  return { breadcrumbFrom: from };
}

export function PageBreadcrumb({
  current,
  requireExplicitFrom,
}: {
  current: string;
  /**
   * Set when the page has a first-level nav entry reaching it directly
   * (clickable in the desktop top bar): with no declared source, the whole
   * row isn't rendered, rather than fabricating a "设置 /" (Settings /) path
   */
  requireExplicitFrom?: boolean;
}) {
  const location = useLocation();
  const from = (location.state as { breadcrumbFrom?: BreadcrumbFrom } | null)
    ?.breadcrumbFrom;
  const explicit = from?.label && from?.to ? from : undefined;
  if (!explicit && requireExplicitFrom) return null;
  const parent = explicit ?? { label: t('shell-settings'), to: '/settings' };
  return (
    <nav
      aria-label={t('shell-breadcrumb')}
      className='mb-3 flex items-center gap-1 text-[12px] text-muted-foreground'
    >
      <Link
        to={parent.to}
        className='-ml-1.5 flex pointer-coarse:min-h-11 items-center gap-0.5 rounded-md py-0.5 pr-1.5 pl-0.5 hover:bg-secondary/60 hover:text-foreground'
      >
        <ChevronLeft size={14} />
        {parent.label}
      </Link>
      <span className='text-faint'>/</span>
      <span className='ml-0.5 text-foreground'>{current}</span>
    </nav>
  );
}
