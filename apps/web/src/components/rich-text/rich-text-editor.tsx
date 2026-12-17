import { cn, Toggle, Tooltip, TooltipContent, TooltipTrigger } from '@hoko/ui';
import type { Editor, Extensions } from '@tiptap/core';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import {
  Bold,
  Heading2,
  Heading3,
  Italic,
  List,
  ListOrdered,
  ListTodo,
} from 'lucide-react';
import {
  type ReactNode,
  type Ref,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { type MessageKey, t } from '@/i18n';

/**
 * The rich-text editor behind trade notes and playbooks: Tiptap with a
 * caller-supplied schema, a toolbar of Toggles and a character counter.
 * Each document kind is one `RichTextEditorConfig` (extensions, normalizer,
 * counter, toolbar); the component holds everything they share, so the two
 * editors can't drift apart in behaviour.
 *
 * **Loaded lazily only**: this file imports Tiptap. It is reached through
 * `trade-note-editor.tsx` / `playbook-editor-impl.tsx`, which are themselves
 * only ever `import()`ed (trade-note-dialog.tsx, playbook-editor.tsx).
 * Import it statically from nowhere else, or Tiptap / ProseMirror lands in a
 * page's first load.
 *
 * Toolbar shape follows editorcn's `rich-text-field` (MIT,
 * github.com/shadcn-labs/editorcn) — rewritten on `@hoko/ui` Toggle, no
 * code copied.
 */

/** Toolbar buttons; a config lists the ones its schema can hold, in order */
export type RichTextTool =
  | 'h2'
  | 'h3'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'bold'
  | 'italic';

interface ToolSpec {
  label: MessageKey;
  icon: ReactNode;
  isActive: (e: Editor) => boolean;
  run: (e: Editor) => void;
}

/**
 * Every tool's command and active state. The heading / task-list commands
 * only exist when the config's extensions include those nodes — a config
 * must not list a tool its schema lacks (the playbook / note tests pin
 * both toolbars)
 */
const TOOLS: Record<RichTextTool, ToolSpec> = {
  h2: {
    label: 'trade-playbook-heading-2',
    icon: <Heading2 />,
    isActive: (e) => e.isActive('heading', { level: 2 }),
    run: (e) => e.chain().focus().toggleHeading({ level: 2 }).run(),
  },
  h3: {
    label: 'trade-playbook-heading-3',
    icon: <Heading3 />,
    isActive: (e) => e.isActive('heading', { level: 3 }),
    run: (e) => e.chain().focus().toggleHeading({ level: 3 }).run(),
  },
  bullet: {
    label: 'trade-note-bullet-list',
    icon: <List />,
    isActive: (e) => e.isActive('bulletList'),
    run: (e) => e.chain().focus().toggleBulletList().run(),
  },
  ordered: {
    label: 'trade-note-ordered-list',
    icon: <ListOrdered />,
    isActive: (e) => e.isActive('orderedList'),
    run: (e) => e.chain().focus().toggleOrderedList().run(),
  },
  task: {
    label: 'trade-playbook-task-list',
    icon: <ListTodo />,
    isActive: (e) => e.isActive('taskList'),
    run: (e) => e.chain().focus().toggleTaskList().run(),
  },
  bold: {
    label: 'trade-note-bold',
    icon: <Bold />,
    isActive: (e) => e.isActive('bold'),
    run: (e) => e.chain().focus().toggleBold().run(),
  },
  italic: {
    label: 'trade-note-italic',
    icon: <Italic />,
    isActive: (e) => e.isActive('italic'),
    run: (e) => e.chain().focus().toggleItalic().run(),
  },
};

/** Placeholder: the extension only marks the empty first node, drawing it is ours */
const PLACEHOLDER_CLASSES =
  '[&_p.is-editor-empty:first-child]:before:pointer-events-none [&_p.is-editor-empty:first-child]:before:float-left [&_p.is-editor-empty:first-child]:before:h-0 [&_p.is-editor-empty:first-child]:before:text-faint [&_p.is-editor-empty:first-child]:before:content-[attr(data-placeholder)]';

export interface RichTextEditorConfig<D> {
  /** Called once per mount: the editor's whole schema */
  extensions: () => Extensions;
  /** `editor.getJSON()` → the allowlisted document */
  normalize: (json: unknown) => D;
  /** What the counter shows (the server's length rule counts the same) */
  length: (doc: D) => number;
  maxChars: number;
  tools: readonly RichTextTool[];
  /** The text area's accessible name */
  label: string;
  /** The toolbar's accessible name */
  toolbarLabel: string;
  /** Counter tooltip, e.g. "{n} of {max} characters" */
  charsLabel: (n: number, max: number) => string;
  /** Typography + sizing of the editable area (ProseMirror's root) */
  contentClassName: string;
  /** The scroll box around the editable area */
  scrollClassName: string;
}

/** What a parent can read off a mounted editor */
export interface RichTextEditorHandle<D> {
  /**
   * The current document, normalized like `onChange`'s; null until the
   * editor exists
   */
  getDoc: () => D | null;
  /** Puts the caret at the end */
  focus: () => void;
  /**
   * Focuses the editor with the caret / selection it had. For after its DOM
   * was moved (the playbook's dock ↔ float switch): taking the element out
   * of the document drops the browser's selection, but ProseMirror's state
   * still holds it, and its own `view.focus()` writes that back — a plain
   * `element.focus()` would put the caret at the start and ProseMirror
   * would then read that back as the new selection
   */
  restoreFocus: () => void;
}

export interface RichTextEditorProps<D> {
  config: RichTextEditorConfig<D>;
  /** Seed document; read once on mount (later changes are ignored) */
  initial?: D | null;
  /** Every edit, already normalized */
  onChange: (doc: D) => void;
  /** Read-only (e.g. while a save is in flight) */
  disabled?: boolean;
  autoFocus?: boolean;
  className?: string;
  handleRef?: Ref<RichTextEditorHandle<D>>;
}

export function RichTextEditor<D>({
  config,
  initial,
  onChange,
  disabled = false,
  autoFocus = false,
  className,
  handleRef,
}: RichTextEditorProps<D>) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  // The config is read at mount like `initial`: swapping it would need a
  // new schema, i.e. a new editor (remount with a key instead)
  const [cfg] = useState(config);
  const [length, setLength] = useState(() =>
    initial ? cfg.length(cfg.normalize(initial)) : 0,
  );
  const editor = useEditor({
    extensions: cfg.extensions(),
    content: (initial as object | null | undefined) ?? undefined,
    editable: !disabled,
    autofocus: autoFocus ? 'end' : false,
    editorProps: {
      attributes: {
        'aria-label': cfg.label,
        'aria-multiline': 'true',
        role: 'textbox',
        // hoko-copyable: read-only (contenteditable=false) the text would
        // fall under the touch-screen no-select rule in index.css
        class: cn(
          'hoko-copyable',
          cfg.contentClassName,
          'outline-none',
          PLACEHOLDER_CLASSES,
        ),
      },
    },
    onUpdate: ({ editor: e }) => {
      const doc = cfg.normalize(e.getJSON());
      setLength(cfg.length(doc));
      onChangeRef.current(doc);
    },
  });

  // `editable` is only read at creation; follow the prop
  useEffect(() => {
    if (editor && editor.isEditable === disabled) editor.setEditable(!disabled);
  }, [editor, disabled]);

  useImperativeHandle(
    handleRef,
    () => ({
      getDoc: () => (editor ? cfg.normalize(editor.getJSON()) : null),
      focus: () => {
        editor?.commands.focus('end');
      },
      restoreFocus: () => {
        if (editor && !editor.isDestroyed) editor.view.focus();
      },
    }),
    [editor, cfg],
  );

  const active = useEditorState({
    editor,
    selector: ({ editor: e }) =>
      cfg.tools.map((tool) => (e ? TOOLS[tool].isActive(e) : false)),
    // The selector builds a fresh array each run; compare by content so an
    // unrelated transaction doesn't re-render the toolbar
    equalityFn: (a, b) =>
      a === b || (!!a && !!b && a.every((v, i) => v === b[i])),
  });

  const over = length > cfg.maxChars;

  return (
    <div
      className={cn(
        // A size container: the toolbar below compacts by its own width (the
        // playbook's docked column goes down to 280px), not the viewport's
        '@container flex flex-col rounded-md border border-input bg-background focus-within:border-primary',
        over && 'border-destructive focus-within:border-destructive',
        className,
      )}
    >
      {/*
        The buttons never wrap among themselves: a lone button on a second
        row (the playbook's italic at the docked column's 280px) reads as a
        broken toolbar. Below 21rem the buttons shrink a step and the counter
        drops its "/max" (still in its tooltip, and the border turns red when
        over); if even that doesn't fit, only the counter wraps, right-aligned
        under the buttons
      */}
      <div className='flex shrink-0 flex-wrap items-center gap-0.5 border-input border-b px-1 py-1'>
        <div
          role='toolbar'
          aria-label={cfg.toolbarLabel}
          className='flex shrink-0 items-center gap-0.5'
        >
          {cfg.tools.map((tool, i) => {
            const spec = TOOLS[tool];
            const label = t(spec.label);
            return (
              // The kit Tooltip, not a native `title` (delay, OS styling,
              // nothing on touch). `tapToOpen={false}`: the button is an
              // action — a tap formats, it shouldn't also pop the hint. The
              // accessible name is the Toggle's own aria-label.
              // The trigger is a span around the Toggle, not the Toggle
              // itself: `asChild` would merge the tooltip's
              // `data-state="closed"` over the Toggle's `on` / `off`, and the
              // pressed styling keys on that attribute. The span also keeps
              // the hint on a disabled button (no pointer events there)
              <Tooltip key={tool} tapToOpen={false}>
                <TooltipTrigger asChild>
                  <span className='inline-flex'>
                    <Toggle
                      size='sm'
                      className='@max-[21rem]:h-7 @max-[21rem]:min-w-7 @max-[21rem]:px-1'
                      aria-label={label}
                      pressed={active?.[i] ?? false}
                      disabled={disabled || !editor}
                      // Keep the text selection: a press would otherwise blur
                      // the editor before the command runs (focus() restores
                      // it, but the caret flickers on touch)
                      onMouseDown={(e) => e.preventDefault()}
                      onPressedChange={() => {
                        if (editor) spec.run(editor);
                      }}
                    >
                      {spec.icon}
                    </Toggle>
                  </span>
                </TooltipTrigger>
                <TooltipContent>{label}</TooltipContent>
              </Tooltip>
            );
          })}
        </div>
        <span
          className={cn(
            'ml-auto px-1.5 font-mono text-[11px] tabular-nums',
            over ? 'text-destructive' : 'text-faint',
          )}
          aria-live='polite'
          title={cfg.charsLabel(length, cfg.maxChars)}
        >
          {length}
          <span className='@max-[21rem]:hidden'>/{cfg.maxChars}</span>
        </span>
      </div>
      <EditorContent editor={editor} className={cfg.scrollClassName} />
    </div>
  );
}
