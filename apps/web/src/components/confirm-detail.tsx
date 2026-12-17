/**
 * "Target of the action" summary in confirm dialogs (cancel / market close
 * all / reverse…).
 *
 * Its only reason to exist: once the dialog covers the table, row info is
 * no longer visible. Before tapping "确定" (OK), the user must be able to
 * re-read it in the dialog — which order is canceled, which position is
 * closed, how big. Without this block, confirmation degrades to a bare "are
 * you sure" and stops no mis-taps.
 */
export function ConfirmDetail({ rows }: { rows: [string, string][] }) {
  return (
    <div className='rounded-lg border border-input bg-muted/50 px-3 py-2 text-[12px]'>
      {rows.map(([label, value]) => (
        // Key includes the value: labels can repeat within one summary
        // (staged TP is three rows "止盈 / 止盈 / 止损" (TP / TP / SL)); keyed by
        // label alone, React would drop the second TP or confuse it with the
        // first. These are static display-only rows; two rows with the same
        // label + value are indistinguishable anyway
        <div
          key={`${label}:${value}`}
          className='flex items-baseline justify-between gap-3 py-0.5'
        >
          <span className='shrink-0 text-faint'>{label}</span>
          <span className='truncate font-mono text-foreground'>{value}</span>
        </div>
      ))}
    </div>
  );
}
