import { InfoTip } from '@/components/stat-row';

/**
 * A settings row's label with its explanation behind a ? (2026-11-06, user
 * decision): the perp chart settings and trade settings drawers used to print
 * every row's description in gray under its label, which made two dozen rows
 * read as a wall of text and pushed the switches apart. The description now
 * opens on hover / tap of the ?.
 *
 * The ? sits **outside** the `<label>`: inside it, a tap on the ? would also
 * reach the label and flip the switch it's bound to. `adjacent` because the
 * switch / input is within 44px on narrow drawers (see InfoTip).
 */
export function SettingLabel({
  htmlFor,
  label,
  help,
}: {
  htmlFor: string;
  label: string;
  help: string;
}) {
  return (
    <div className='flex min-w-0 items-center gap-0.5'>
      <label htmlFor={htmlFor} className='min-w-0 text-sm'>
        {label}
      </label>
      <InfoTip text={help} icon='help' adjacent />
    </div>
  );
}
