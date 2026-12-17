import { cn } from '@hoko/ui';
import { lazy, Suspense } from 'react';
import { t } from '@/i18n';
import { EditorBoundary, EditorFallback } from '../rich-text/editor-loading';
import type { PlaybookEditorProps } from './types';

/**
 * The editor chunk (Tiptap + ProseMirror). Behind `lazy` so a page that can
 * open a playbook pays nothing for the editor until one is opened
 */
const loadEditor = () => import('./playbook-editor-impl');
const PlaybookEditorImpl = lazy(() =>
  loadEditor().then((m) => ({ default: m.PlaybookEditorImpl })),
);

/**
 * Starts fetching the editor chunk ahead of time — call it on hover / focus
 * of whatever opens a playbook, so the editor is there on click. Safe to
 * call repeatedly (the module loader dedupes).
 */
export function preloadPlaybookEditor(): void {
  void loadEditor().catch(() => {
    // A failed preload is retried by the real mount, which shows the error
  });
}

/**
 * The playbook editor (#2082): headings (2 / 3), bullet / numbered lists, a
 * checklist, bold, italic — exactly what the server's `tradePlaybookDoc`
 * accepts — with a counter against `TRADE_PLAYBOOK_MAX_CHARS`.
 *
 * Light to import: the Tiptap part is fetched on first render, with a
 * loading box in its place meanwhile and an error box if the chunk fails
 * (offline, or a deploy replaced it under an old PWA bundle). `ref` reaches
 * the real editor once it's mounted (null until then); see
 * `PlaybookEditorHandle`.
 */
export function PlaybookEditor(props: PlaybookEditorProps) {
  // Loading / failed boxes take the editor's place in the caller's layout
  const box = cn('min-h-[10.6rem]', props.className);
  return (
    <EditorBoundary
      className={box}
      failed={t('trade-playbook-editor-load-failed')}
    >
      <Suspense
        fallback={
          <EditorFallback className={box}>
            {t('trade-playbook-loading-editor')}
          </EditorFallback>
        }
      >
        <PlaybookEditorImpl {...props} />
      </Suspense>
    </EditorBoundary>
  );
}
