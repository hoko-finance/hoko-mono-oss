import { Link } from 'react-router-dom';
import { t } from '@/i18n';

/** Learning center · small-account compounding (design 5c) */

const SERIES_EYEBROW = t('misc-course-compounding-small-account');
const SERIES_TITLE = t('misc-starting-500-why-risk-only-1');
const SERIES_META = t('misc-6-lessons-2-completed-finish-unlock');
const CONTINUE_LABEL = t('misc-continue');

const COURSES_TOTAL = 6;
const COURSES_DONE = 2;

type CourseStatus = 'done' | 'active' | 'todo';

const COURSES: { status: CourseStatus; title: string; meta: string }[] = [
  {
    status: 'done',
    title: t('misc-01-what-option-think-insurance'),
    meta: t('misc-5-min-calls-puts-premium-expiry'),
  },
  {
    status: 'done',
    title: t('misc-02-maximum-loss-break-even'),
    meta: t('misc-6-min-reading-three-numbers-order'),
  },
  {
    status: 'active',
    title: t('misc-03-risking-1-per-trade-sizing'),
    meta: t('misc-8-min-built-calculator-generates-position'),
  },
  {
    status: 'todo',
    title: t('misc-04-take-profit-stop-loss-let'),
    meta: t('misc-7-min-hands-template-feature'),
  },
  {
    status: 'todo',
    title: t('misc-05-leverage-liquidation-price-perp-pitfalls'),
    meta: t('misc-9-min-funding-rates-liquidation-engine'),
  },
  {
    status: 'todo',
    title: t('misc-06-compounding-curve-after-100-trades'),
    meta: t('misc-6-min-expected-value-drawdown-control'),
  },
];

const STATUS_LABEL: Record<CourseStatus, string> = {
  done: t('misc-completed'),
  active: t('misc-progress'),
  todo: t('misc-not-started'),
};

const SCENARIO_NOTE = t(
  'misc-contextual-prompts-picking-aggressive-tier-quick',
);

const SCENARIO_ENTRIES = [
  {
    to: '/options',
    tag: t('shell-options'),
    title: t('misc-try-option-trade'),
    desc: t('misc-after-lessons-01-03-practice-1'),
  },
  {
    to: '/perps',
    tag: t('order-contract'),
    title: t('misc-review-perp-leverage'),
    desc: t('misc-goes-lesson-05-understand-liquidation-price'),
  },
  {
    to: '/copy-trading',
    tag: t('misc-copy-trade-nav'),
    title: t('misc-follow-steady-strategy'),
    desc: t('misc-not-confident-yet-start-compounding-low'),
  },
] as const;

/** Learning progress ring (SVG) */
function ProgressRing({ done, total }: { done: number; total: number }) {
  const size = 52;
  const stroke = 3;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const dash = (done / total) * c;
  return (
    <div className='relative h-13 w-13 shrink-0'>
      <svg
        viewBox={`0 0 ${size} ${size}`}
        className='h-full w-full -rotate-90'
        aria-hidden='true'
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill='none'
          strokeWidth={stroke}
          className='stroke-current text-secondary'
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill='none'
          strokeWidth={stroke}
          strokeLinecap='round'
          strokeDasharray={`${dash} ${c - dash}`}
          className='stroke-current text-primary'
        />
      </svg>
      <span className='absolute inset-0 flex items-center justify-center font-mono font-semibold text-[12px]'>
        {done}/{total}
      </span>
    </div>
  );
}

function CourseCard({ course }: { course: (typeof COURSES)[number] }) {
  const { status, title, meta } = course;
  return (
    <div
      className={`rounded-lg border bg-card p-4 transition-colors hover:border-primary ${
        status === 'active' ? 'border-primary' : 'border-input'
      }`}
    >
      <div
        className={`mb-2 font-semibold text-[10px] ${
          status === 'done'
            ? 'text-success'
            : status === 'active'
              ? 'text-primary'
              : 'text-faint'
        }`}
      >
        {STATUS_LABEL[status]}
      </div>
      <div
        className={`mb-1.5 font-semibold text-[13px] ${
          status === 'todo' ? 'text-muted-foreground' : ''
        }`}
      >
        {title}
      </div>
      <div
        className={`text-[11px] ${
          status === 'todo' ? 'text-faint' : 'text-muted-foreground'
        }`}
      >
        {meta}
      </div>
    </div>
  );
}

export function LearnPage() {
  return (
    <section className='mx-auto max-w-360 px-4 py-4 md:px-6 md:py-6'>
      {/* Course series banner */}
      <div className='mb-4 flex flex-col gap-6 rounded-lg border border-accent-border bg-accent p-5.5 md:flex-row md:items-center'>
        <div className='flex-1'>
          <div className='mb-1.5 font-semibold text-[12px] text-primary'>
            {SERIES_EYEBROW}
          </div>
          <div className='mb-1.5 font-bold text-[19px] text-accent-foreground'>
            {SERIES_TITLE}
          </div>
          <div className='text-[12px] text-muted-foreground'>{SERIES_META}</div>
        </div>
        <div className='flex items-center gap-3.5'>
          <ProgressRing done={COURSES_DONE} total={COURSES_TOTAL} />
          <button
            type='button'
            className='rounded-md bg-primary px-5.5 py-2.75 font-bold text-[13px] text-primary-foreground hover:brightness-108'
          >
            {CONTINUE_LABEL}
          </button>
        </div>
      </div>

      {/* Course cards */}
      <div className='grid grid-cols-1 gap-3 md:grid-cols-3'>
        {COURSES.map((course) => (
          <CourseCard key={course.title} course={course} />
        ))}
      </div>

      {/* Scenario entry notes */}
      <div className='mt-4 rounded-lg border border-input bg-card px-4 py-3.5 text-[12px] text-muted-foreground'>
        {SCENARIO_NOTE}
      </div>

      {/* Scenario entries */}
      <div className='mt-3 grid grid-cols-1 gap-3 md:grid-cols-3'>
        {SCENARIO_ENTRIES.map((entry) => (
          <Link
            key={entry.to}
            to={entry.to}
            className='block rounded-lg border border-input bg-card p-4 transition-colors hover:border-primary'
          >
            <div className='mb-2 flex items-center gap-2'>
              <span className='rounded bg-secondary px-1.5 py-0.5 font-semibold text-[10px] text-muted-foreground'>
                {entry.tag}
              </span>
              <span className='font-semibold text-[13px] text-primary'>
                {entry.title} →
              </span>
            </div>
            <div className='text-[11px] text-muted-foreground'>
              {entry.desc}
            </div>
          </Link>
        ))}
      </div>
    </section>
  );
}
