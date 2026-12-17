import { useMemo, useState } from 'react';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { truncTo } from '@/lib/truncate';

/**
 * Fiat deposit on-ramp (artboard 5b)
 * Aggregated third-party channel quotes → redirect to pay → arrival guide;
 * Hoko never handles the funds.
 */

const METHOD_TABS = [
  t('exchange-buy-crypto-fiat'),
  t('exchange-chain-deposit'),
  t('exchange-exchange-transfer'),
] as const;
const EXCHANGES = ['OKX', 'Binance', 'Bybit'] as const;

const PAY_CURRENCY = 'USD';
const RECEIVE_CURRENCY = 'USDT';
const DEFAULT_AMOUNT = '1,000';

// Channel quotes (mock): netRate = USDT received per 1 USD (fees included),
// sorted by amount received
const CHANNELS = [
  {
    id: 'moonpay',
    logo: 'MP',
    name: 'MoonPay',
    desc: t('exchange-visa-mastercard-apple-pay-arrives-about'),
    feeLabel: t('exchange-1-8-fee'),
    netRate: 0.9982,
  },
  {
    id: 'transak',
    logo: 'TR',
    name: 'Transak',
    desc: t('exchange-bank-card-sepa-arrives-about-10'),
    feeLabel: t('exchange-2-1-fee'),
    netRate: 0.9956,
  },
  {
    id: 'banxa',
    logo: 'BP',
    name: 'Banxa',
    desc: t('exchange-bank-card-p2p-arrives-about-15'),
    feeLabel: t('exchange-2-3-fee'),
    netRate: 0.9941,
  },
] as const;

const DISCLAIMER = t('exchange-hoko-never-touches-money-payment-happens');

function fmt(n: number) {
  return truncTo(n, 2).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function DepositPage() {
  const [methodTab, setMethodTab] = useState<(typeof METHOD_TABS)[number]>(
    METHOD_TABS[0],
  );
  const [exchange, setExchange] = useState<(typeof EXCHANGES)[number]>(
    EXCHANGES[0],
  );
  const [channelId, setChannelId] = useState<(typeof CHANNELS)[number]['id']>(
    CHANNELS[0].id,
  );
  const [rawAmount, setRawAmount] = useState(DEFAULT_AMOUNT);

  const amount = useMemo(() => {
    const n = Number.parseFloat(rawAmount.replace(/,/g, ''));
    return Number.isFinite(n) && n > 0 ? n : 0;
  }, [rawAmount]);

  const selected = CHANNELS.find((c) => c.id === channelId) ?? CHANNELS[0];
  // Estimated amount received = amount × channel net rate (fees included)
  const estimated = amount * selected.netRate;
  const bestId = CHANNELS.reduce((a, b) => (b.netRate > a.netRate ? b : a)).id;

  return (
    <div className='mx-auto max-w-360 px-4 py-4 md:px-6 md:py-6'>
      {/* Page header */}
      <div className='mb-4 flex flex-wrap items-baseline gap-x-3 gap-y-1'>
        <h1 className='font-semibold text-[18px]'>{t('exchange-fiat-ramp')}</h1>
        <span className='text-[13px] text-muted-foreground'>
          {t('exchange-aggregated-third-party-quotes-payment-delivery')}
        </span>
      </div>

      <div className='grid gap-4 md:grid-cols-[460px_1fr]'>
        {/* Left: deposit form */}
        <section className='rounded-lg border border-input bg-card p-5.5'>
          <div className='mb-4 flex flex-wrap gap-1.5 text-[13px]'>
            {METHOD_TABS.map((tab) => (
              <button
                key={tab}
                type='button'
                onClick={() => setMethodTab(tab)}
                className={`min-h-11 rounded-md border px-4 py-2 transition-colors hover:border-primary md:min-h-0 ${
                  methodTab === tab
                    ? 'border-primary bg-accent font-semibold text-primary'
                    : 'border-input text-muted-foreground'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>

          <div className='mb-1.5 text-[12px] text-muted-foreground'>
            {t('exchange-pay')}
          </div>
          <label className='mb-3 flex items-center justify-between gap-3 rounded-md border border-input bg-background px-3.5 py-3.25 focus-within:border-primary'>
            <input
              type='text'
              inputMode='decimal'
              value={rawAmount}
              onChange={(e) =>
                setRawAmount(e.target.value.replace(/[^\d.,]/g, ''))
              }
              onBlur={() =>
                setRawAmount(amount > 0 ? amount.toLocaleString('en-US') : '')
              }
              placeholder='0'
              aria-label={t('exchange-amount-pay')}
              className='w-0 flex-1 bg-transparent font-mono font-semibold text-[20px] outline-none placeholder:text-faint'
            />
            <span className='whitespace-nowrap font-semibold text-[13px]'>
              {PAY_CURRENCY} ▾
            </span>
          </label>

          <div className='mb-1.5 text-[12px] text-muted-foreground'>
            {t('exchange-receive-estimated')}
          </div>
          <div className='mb-3 flex items-center justify-between gap-3 rounded-md border border-input bg-background px-3.5 py-3.25'>
            <span className='font-mono font-semibold text-[20px] text-up'>
              ≈ {fmt(estimated)}
            </span>
            <span className='whitespace-nowrap font-semibold text-[13px]'>
              {RECEIVE_CURRENCY} ▾
            </span>
          </div>

          <div className='mb-1.5 text-[12px] text-muted-foreground'>
            {t('exchange-deposit')}
          </div>
          <div className='mb-4 flex flex-wrap gap-1.5 text-[12px]'>
            {EXCHANGES.map((ex) => (
              <button
                key={ex}
                type='button'
                onClick={() => setExchange(ex)}
                className={`min-h-11 rounded-[5px] border px-3.25 py-1.75 transition-colors hover:border-primary md:min-h-0 ${
                  exchange === ex
                    ? 'border-primary bg-accent text-primary'
                    : 'border-input text-muted-foreground'
                }`}
              >
                {ex}
              </button>
            ))}
          </div>

          <p className='mb-3.5 text-[11px] text-faint leading-relaxed'>
            {DISCLAIMER}
          </p>

          {/* External redirect button (demo only, no real redirect)*/}
          <button
            type='button'
            className='min-h-11 w-full rounded-md bg-primary py-3 text-center font-bold text-[14px] text-primary-foreground hover:brightness-108'
          >
            {t('exchange-continue-payment')}
          </button>
        </section>

        {/* Right: channel quotes + arrival guide */}
        <section className='flex flex-col gap-3'>
          <div className='font-semibold text-[13px]'>
            {t('exchange-quotes-sorted-amount-received')}
          </div>

          {CHANNELS.map((ch) => {
            const isSelected = ch.id === channelId;
            return (
              <button
                key={ch.id}
                type='button'
                onClick={() => setChannelId(ch.id)}
                aria-pressed={isSelected}
                className={`flex min-h-11 items-center gap-3.5 rounded-lg border p-4 text-left transition-colors hover:border-primary ${
                  isSelected
                    ? 'border-primary bg-accent'
                    : 'border-input bg-card'
                }`}
              >
                <div className='flex size-9.5 shrink-0 items-center justify-center rounded-lg bg-secondary font-bold text-[11px]'>
                  {ch.logo}
                </div>
                <div className='min-w-0 flex-1'>
                  <div className='font-bold text-[13px]'>
                    {ch.name}
                    {ch.id === bestId && (
                      <span className='ml-1.5 rounded bg-primary px-1.75 py-0.5 font-semibold text-[10px] text-primary-foreground'>
                        {t('exchange-best')}
                      </span>
                    )}
                  </div>
                  <div className='mt-0.75 text-[11px] text-muted-foreground'>
                    {ch.desc}
                  </div>
                </div>
                <div className='text-right'>
                  <div
                    className={`font-mono font-semibold text-[15px] ${isSelected ? 'text-up' : ''}`}
                  >
                    {fmt(amount * ch.netRate)} {RECEIVE_CURRENCY}
                  </div>
                  <div className='mt-0.5 text-[11px] text-muted-foreground'>
                    {ch.feeLabel}
                  </div>
                </div>
              </button>
            );
          })}

          {/* Arrival guide */}
          <div className='rounded-lg border border-input bg-card px-4 py-3.5 text-[12px] text-muted-foreground'>
            {tNodes('exchange-once-lands-balances-refresh-automatically-we', {
              v0: (
                <span className='text-primary'>
                  {t('exchange-getting-started-task-first-live-trade')}
                </span>
              ),
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
