import { cn } from '@hoko/ui';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { isReloadingForStaleChunk } from '@/lib/preload-error-reload';
import { captureError } from '@/lib/telemetry';

/**
 * The two states around a lazy rich-text editor chunk (trade notes,
 * playbooks): still loading, and failed to load. Light on purpose — this
 * file sits next to the `lazy()` call, outside the Tiptap chunk.
 */

/**
 * Shown while the chunk loads. Give it the editor's own footprint
 * (`className`), so the surrounding sheet / panel doesn't jump when it lands
 */
export function EditorFallback({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        'flex items-center justify-center rounded-md border border-input text-[11px] text-faint',
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * The chunk can fail to load (offline, or a deploy replaced it under an old
 * PWA bundle). Without a boundary the throw would take down the page that
 * opened the editor; here it stays a message in the editor's place
 */
export class EditorBoundary extends Component<
  { children: ReactNode; failed: ReactNode; className?: string },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    // A stale chunk triggers the app-wide reload (preload-error-reload.ts);
    // that one isn't worth a report
    if (isReloadingForStaleChunk()) return;
    captureError(error, {
      source: 'react',
      component_stack: info.componentStack,
    });
  }
  render() {
    if (!this.state.failed) return this.props.children;
    if (isReloadingForStaleChunk()) return null;
    return (
      <div
        className={cn(
          'flex items-center justify-center rounded-md border border-destructive/50 px-4 text-center text-[11px] text-destructive',
          this.props.className,
        )}
      >
        {this.props.failed}
      </div>
    );
  }
}
