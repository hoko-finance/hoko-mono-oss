import { Component, type ErrorInfo, type ReactNode } from 'react';
import { t } from '@/i18n';
import { isReloadingForStaleChunk } from '@/lib/preload-error-reload';
import { forgetLastPage } from '@/lib/resume-page';
import { captureError } from '@/lib/telemetry';

/**
 * Fallback for React render-time errors.
 *
 * Why this layer is needed: errors thrown in render / lifecycle / hooks are
 * caught by React itself, which unmounts the whole tree; they **do not**
 * bubble to `window.onerror`, so posthog-js's `capture_exceptions` never
 * sees any. Without this layer the symptom is "user sees a blank white
 * screen, PostHog has nothing" — and a white screen is exactly the kind of
 * failure hardest to reproduce from a user's description.
 *
 * Used once, as the outermost layer of the whole app. Deliberately not "one
 * per page": local degradation leaves already-inconsistent state on the page
 * to keep being used, which is bad for a trading terminal — a full-page
 * restart is cleaner.
 */
interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Stale chunk failed and an auto-reload is underway
    // (lib/preload-error-reload.ts): this error comes from the intercepted
    // import resolving to undefined; the page is about to change, don't report
    if (isReloadingForStaleChunk()) return;
    forgetLastPage();
    captureError(error, {
      source: 'react',
      // The component stack is the only clue for this kind of error to tell
      // "which component blew up": the minified JS stack only has
      // single-letter function names and can't locate it on the page
      component_stack: info.componentStack,
    });
    console.error('[react] render error:', error);
  }

  private readonly reload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    // Same as above: a reload is on the way, don't flash a white page
    if (isReloadingForStaleChunk()) return null;
    return (
      <div className='flex min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center'>
        <p className='font-medium text-base'>
          {t('shell-something-went-wrong-page')}
        </p>
        <p className='max-w-sm text-muted-foreground text-sm'>
          {t('shell-we-have-received-details-error-reloading')}
        </p>
        <button
          type='button'
          onClick={this.reload}
          className='rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground text-sm'
        >
          {t('shell-reload')}
        </button>
      </div>
    );
  }
}
