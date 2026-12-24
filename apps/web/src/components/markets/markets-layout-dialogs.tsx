import {
  MARKETS_LAYOUT_NAME_MAX,
  type MarketsLayoutNameProblem,
} from '@hoko/schemas';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from '@hoko/ui';
import { type ReactNode, useId, useRef, useState } from 'react';
import { t } from '@/i18n';
import {
  layoutFailureText,
  layoutNameProblemText,
} from '@/lib/markets/layout-names';
import type { MarketsLayoutsFailure } from '@/lib/markets/layouts';

/**
 * Runs one change at a time and keeps why it failed. The ref, not the
 * state, is what stops a second click: two can land before a render
 */
function useChange(
  run: () => Promise<MarketsLayoutsFailure | null>,
  textOf: (failure: MarketsLayoutsFailure) => string,
) {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    const failure = await run();
    running.current = false;
    setBusy(false);
    if (failure) setError(textOf(failure));
  };
  return { busy, error, setError, start };
}

/**
 * Names a layout: a new one, a copy, or one being renamed. Stays open while
 * saving and when it fails, with the reason under the field
 */
export function LayoutNameDialog({
  title,
  initial,
  submit,
  blocked,
  problemOf,
  onSubmit,
  onClose,
}: {
  title: string;
  initial: string;
  submit: string;
  /** Why no name would do (the limit) */
  blocked?: string | undefined;
  problemOf: (name: string) => MarketsLayoutNameProblem | null;
  /** Null = done, and the caller closes the dialog */
  onSubmit: (name: string) => Promise<MarketsLayoutsFailure | null>;
  onClose: () => void;
}) {
  const id = useId();
  const [name, setName] = useState(initial);
  const { busy, error, setError, start } = useChange(
    () => onSubmit(name.trim()),
    (failure) => layoutFailureText(failure, name),
  );
  const problem = problemOf(name);
  // Nothing while saving: once saved, the name is taken by the very layout
  // it was saved for. An empty field is what clearing it looks like, not
  // yet a mistake
  const shown = busy
    ? null
    : (blocked ??
      error ??
      (problem && problem !== 'empty'
        ? layoutNameProblemText(problem, name)
        : null));
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        container={document.body}
        aria-describedby={undefined}
        showCloseButton={false}
        // Near the top on touch: an iPad's on-screen keyboard takes the
        // lower half in landscape, and it covered a centered dialog whole
        className='pointer-coarse:top-[5%] pointer-coarse:translate-y-0 sm:max-w-100'
      >
        <form
          className='grid gap-4'
          onSubmit={(e) => {
            e.preventDefault();
            if (blocked) return;
            if (problem) setError(layoutNameProblemText(problem, name));
            else void start();
          }}
        >
          <DialogHeader>
            <DialogTitle className='text-[15px]'>{title}</DialogTitle>
          </DialogHeader>
          <div className='grid gap-1.5'>
            <Input
              value={name}
              // Room to go over and be told, rather than a field that stops
              maxLength={MARKETS_LAYOUT_NAME_MAX + 10}
              aria-label={t('markets-layout-name')}
              aria-invalid={shown !== null}
              aria-describedby={shown === null ? undefined : id}
              readOnly={busy}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => {
                setName(e.target.value);
                setError(null);
              }}
              className='pointer-coarse:h-11'
            />
            {shown === null ? null : (
              <p id={id} role='alert' className='text-destructive text-xs'>
                {shown}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type='button'
              variant='outline'
              disabled={busy}
              onClick={onClose}
            >
              {t('markets-layout-cancel')}
            </Button>
            <Button type='submit' disabled={busy || blocked !== undefined}>
              {busy ? t('markets-layout-saving') : submit}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Asks before deleting a layout; stays open while deleting and on failure */
export function LayoutDeleteDialog({
  name,
  inUse,
  onConfirm,
  onClose,
}: {
  name: string;
  /** Another window has it open */
  inUse: boolean;
  /** Null = done, and the caller closes the dialog */
  onConfirm: () => Promise<MarketsLayoutsFailure | null>;
  onClose: () => void;
}) {
  const { busy, error, start } = useChange(onConfirm, layoutFailureText);
  return (
    <ConfirmDialog
      title={t('markets-layout-delete-title', { name })}
      confirm={busy ? t('markets-layout-deleting') : t('markets-layout-delete')}
      busy={busy}
      onConfirm={() => void start()}
      onClose={onClose}
    >
      <AlertDialogDescription>
        {t('markets-layout-delete-body')}
      </AlertDialogDescription>
      {inUse ? (
        <p className='text-[13px] text-warning leading-relaxed'>
          {t('markets-layout-delete-in-use')}
        </p>
      ) : null}
      {error === null ? null : (
        <p role='alert' className='text-destructive text-xs'>
          {error}
        </p>
      )}
    </ConfirmDialog>
  );
}

/** Asks before taking a layout over drops what was changed here */
export function LayoutTakeOverDialog({
  onConfirm,
  onClose,
}: {
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <ConfirmDialog
      title={t('markets-layout-take-over-title')}
      confirm={t('markets-layout-take-over-confirm')}
      busy={false}
      onConfirm={onConfirm}
      onClose={onClose}
    >
      <AlertDialogDescription>
        {t('markets-layout-take-over-body')}
      </AlertDialogDescription>
    </ConfirmDialog>
  );
}

function ConfirmDialog({
  title,
  confirm,
  busy,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  confirm: string;
  busy: boolean;
  onConfirm: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <AlertDialogContent container={document.body}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {children}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>
            {t('markets-layout-cancel')}
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(e) => {
              // Closed by the caller, once it is done
              e.preventDefault();
              onConfirm();
            }}
            className='bg-destructive text-white hover:bg-destructive/90'
          >
            {confirm}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
