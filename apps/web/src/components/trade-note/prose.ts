/**
 * Typography shared by the editor's content area and the read-only
 * renderer, so a note looks the same while written and when read back.
 * Tailwind's preflight strips list markers and paragraph margins; these put
 * back exactly what the allowlist can produce (paragraphs, one level of
 * bullet / numbered lists, bold, italic).
 *
 * `whitespace-pre-wrap`: runs of spaces the user typed survive in the
 * renderer as they do in the editor (ProseMirror sets the same on its root).
 */
export const TRADE_NOTE_PROSE =
  'whitespace-pre-wrap break-words [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5 [&_li]:my-0.5 [&_li::marker]:text-muted-foreground [&_strong]:font-semibold [&_em]:italic [&>*+*]:mt-1.5';
