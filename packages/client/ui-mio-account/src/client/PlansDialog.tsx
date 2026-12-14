/** Plan picker, payment channel choice, QR payment, and order polling. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toDataURL } from 'qrcode/lib/browser.js'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  MioAgreement, MioOrderStatus, MioPlan, MioPurchaseRequest, MioPurchaseResult,
} from '@deepseek-ai/dsh-mio-account/types'
import { accountMessage } from './operations.ts'
import { formatQuota } from './quota-format.ts'
import { clearPurchaseIntent, purchaseRequestId } from './purchase-intent.ts'
import type { MioAccountKey } from './locales.ts'
import css from './AccountSection.module.css'

/** Order polling interval while a QR code is on screen. */
const POLL_INTERVAL_MS = 3_000

/** One purchase-flow phase; only the browse phases show the plan list. */
type Phase = 'browse' | 'creating' | 'paying' | 'paid' | 'expired' | 'failed'

/** Payment channels the business backend accepts for a Native QR order. */
const CHANNELS: readonly { value: string; localeKey: MioAccountKey }[] = [
  { value: 'ALIPAY', localeKey: 'payAlipay' },
  { value: 'WECHAT', localeKey: 'payWechat' },
]

/** Channel used when the order carries none. */
const DEFAULT_CHANNEL = 'WECHAT'

/** QR copy for one payment channel. */
function channelCopy(channel: string, t: (key: MioAccountKey) => string): { title: string; description: string } {
  return channel === 'ALIPAY'
    ? { title: t('payQrTitleAlipay'), description: t('payQrDescriptionAlipay') }
    : { title: t('payQrTitle'), description: t('payQrDescription') }
}

/** Plan purchase copy and operations. */
export interface PlansDialogProps {
  /** Whether the dialog is showing. */
  open: boolean
  /** Close the dialog. */
  onClose: () => void
  /** Re-read account, quota, and subscriptions after a paid order. */
  onPurchased: () => Promise<void>
  readonly getPlans: () => Promise<readonly MioPlan[]>
  readonly getAgreements: () => Promise<readonly MioAgreement[]>
  readonly purchasePlan: (request: MioPurchaseRequest) => Promise<MioPurchaseResult>
  readonly getOrder: (orderNo: string) => Promise<MioOrderStatus>
  /** Localized copy. */
  t: (key: MioAccountKey) => string
}

/** Whether a backend timestamp (local `YYYY-MM-DD HH:mm:ss`) has passed. */
function expiredAt(value: string | null | undefined): boolean {
  if (value === null || value === undefined || value === '') return false
  const parsed = Date.parse(value.replace(' ', 'T'))
  return Number.isFinite(parsed) && parsed <= Date.now()
}

/** Whether an order status means payment can no longer complete. */
function closedPayment(status: string): boolean {
  return ['EXPIRED', 'CLOSED', 'CANCELLED'].includes(status.toUpperCase())
}

/**
 * Render the plan list and the scan-to-pay step.
 * @param props - visibility, purchase operations, and localized copy.
 * @returns the purchase dialog.
 */
export function PlansDialog({
  open, onClose, onPurchased, getPlans, getAgreements, purchasePlan, getOrder, t,
}: PlansDialogProps) {
  const [plans, setPlans] = useState<readonly MioPlan[]>([])
  const [loading, setLoading] = useState(false)
  const [selected, setSelected] = useState<number | null>(null)
  const [agreement, setAgreement] = useState<MioAgreement | undefined>(undefined)
  const [agreed, setAgreed] = useState(false)
  const [agreementOpen, setAgreementOpen] = useState(false)
  const [phase, setPhase] = useState<Phase>('browse')
  const [channel, setChannel] = useState(DEFAULT_CHANNEL)
  const [paidChannel, setPaidChannel] = useState(DEFAULT_CHANNEL)
  const [message, setMessage] = useState('')
  const [orderNo, setOrderNo] = useState('')
  const [qr, setQr] = useState('')
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined)

  const stopPolling = useCallback((): void => {
    if (timer.current === undefined) return
    clearInterval(timer.current)
    timer.current = undefined
  }, [])

  useEffect(() => {
    if (!open) {
      stopPolling()
      return
    }
    setPhase('browse')
    setChannel(DEFAULT_CHANNEL)
    setPaidChannel(DEFAULT_CHANNEL)
    setMessage('')
    setOrderNo('')
    setQr('')
    setAgreed(false)
    setLoading(true)
    void Promise.allSettled([getPlans(), getAgreements()]).then(([plansResult, agreementsResult]) => {
      if (plansResult.status === 'fulfilled') {
        setPlans(plansResult.value)
        setSelected(plansResult.value[0]?.planId ?? null)
      } else {
        setPlans([])
        setMessage(accountMessage(plansResult.reason, t('plansLoadFailed')))
      }
      if (agreementsResult.status === 'fulfilled') {
        setAgreement(agreementsResult.value.find(item => item.agreementType === 'SUBSCRIPTION'))
      }
      setLoading(false)
    })
    return () => { stopPolling() }
  }, [open, getPlans, getAgreements, t, stopPolling])

  const finish = useCallback(async (): Promise<void> => {
    stopPolling()
    clearPurchaseIntent()
    setPhase('paid')
    setMessage(t('paySuccess'))
    await onPurchased()
  }, [stopPolling, onPurchased, t])

  const poll = useCallback(async (currentOrderNo: string): Promise<void> => {
    const order = await getOrder(currentOrderNo).catch((_failure: unknown) => undefined)
    if (order === undefined) return
    if (order.paymentStatus.toUpperCase() === 'PAID') {
      await finish()
      return
    }
    if (closedPayment(order.paymentStatus) || expiredAt(order.expireTime)) {
      stopPolling()
      clearPurchaseIntent()
      setPhase('expired')
      setMessage(t('payExpired'))
    }
  }, [getOrder, finish, stopPolling, t])

  const startPolling = useCallback((currentOrderNo: string): void => {
    stopPolling()
    void poll(currentOrderNo)
    timer.current = setInterval(() => { void poll(currentOrderNo) }, POLL_INTERVAL_MS)
  }, [poll, stopPolling])

  const buy = useCallback(async (): Promise<void> => {
    if (selected === null || phase === 'creating' || phase === 'paying') return
    if (agreement !== undefined && !agreed) {
      setMessage(t('agreementRequired'))
      return
    }
    setPhase('creating')
    setMessage('')
    try {
      const result = await purchasePlan({
        planId: selected, requestId: purchaseRequestId(selected, channel), paymentChannel: channel,
      })
      setOrderNo(result.orderNo)
      const returned = result.paymentChannel ?? ''
      setPaidChannel(returned === '' ? channel : returned.toUpperCase())
      if (result.paymentStatus.toUpperCase() === 'PAID') {
        await finish()
        return
      }
      if (result.codeUrl === null || result.codeUrl === undefined || result.codeUrl === '') {
        setPhase('failed')
        setMessage(t('payFailed'))
        return
      }
      let dataUrl = ''
      try {
        dataUrl = await toDataURL(result.codeUrl, { margin: 1, width: 192 })
      } catch (_failure) {
        // A renderer without canvas support falls back to the failure copy.
      }
      if (dataUrl === '') {
        setPhase('failed')
        setMessage(t('payFailed'))
        return
      }
      setQr(dataUrl)
      setPhase('paying')
      startPolling(result.orderNo)
    } catch (failure) {
      setPhase('failed')
      setMessage(accountMessage(failure, t('payFailed')))
    }
  }, [selected, phase, agreement, agreed, purchasePlan, channel, finish, t, startPolling])

  const close = useCallback((): void => {
    stopPolling()
    onClose()
  }, [stopPolling, onClose])
  const cancel = useCallback((): void => {
    clearPurchaseIntent()
    close()
  }, [close])
  const handleBuy = useCallback((): void => { void buy() }, [buy])
  const closeAgreement = useCallback((): void => { setAgreementOpen(false) }, [])
  const chooseChannel = (next: string): void => {
    if (next === channel) return
    // The backend replays the order created for a stored request id, so another
    // channel cannot reuse that intent.
    setChannel(next)
    clearPurchaseIntent()
    setMessage('')
  }

  const browse = phase === 'browse' || phase === 'creating' || phase === 'failed' || phase === 'expired'
  const pay = channelCopy(paidChannel, t)
  return <>
    <Modal open={open} title={t('plansTitle')} description={t('plansDescription')}
      className={css.wideDialog ?? ''} closeLabel={t('close')} onClose={close}>
      <div className={css.dialog}>
        {browse && <>
          {loading
            ? <div className={css.loading} role="status">{t('plansLoading')}</div>
            : plans.length === 0
              ? <p className={css.empty}>{t('plansEmpty')}</p>
              : <div className={css.plans} role="listbox" aria-label={t('plansTitle')}>
                {plans.map(plan => <button key={plan.planId} type="button" role="option"
                  aria-selected={plan.planId === selected} className={css.plan}
                  data-selected={plan.planId === selected}
                  onClick={() => { setSelected(plan.planId); setMessage('') }}>
                  <span className={css.planName}>{plan.planName}</span>
                  <span className={css.planPrice}>¥{plan.price}<small> {plan.currency}</small></span>
                  {plan.planContent !== ''
                    && <div className={css.planContent} dangerouslySetInnerHTML={{ __html: plan.planContent }} />}
                  <span className={css.planMeta}>
                    <span>{t('planQuota')}: {plan.quota === 0 ? t('unlimited') : formatQuota(plan.quota)}</span>
                    <span>{t('planPurchaseLimit')}: {plan.maxPurchasePerUser === 0 ? t('unlimited') : String(plan.maxPurchasePerUser)}</span>
                  </span>
                </button>)}
              </div>}
          <div className={css.channels} role="radiogroup" aria-label={t('paymentChannel')}>
            <span className={css.channelLabel}>{t('paymentChannel')}</span>
            {CHANNELS.map(item => <button key={item.value} type="button" role="radio"
              aria-checked={channel === item.value} className={css.channel}
              data-selected={channel === item.value}
              onClick={() => { chooseChannel(item.value) }}>{t(item.localeKey)}</button>)}
          </div>
          {agreement !== undefined && <label className={css.agreement}>
            <input type="checkbox" checked={agreed}
              onChange={(event) => { setAgreed(event.target.checked); setMessage('') }} />
            <span>
              {t('agreementPrefix')}{' '}
              <button type="button" className={css.link}
                onClick={() => { setAgreementOpen(true) }}>{t('subscriptionAgreement')}</button>
            </span>
          </label>}
          {message !== '' && <p className={css.error} role="alert">{message}</p>}
          <div className={css.footer}>
            <Button variant="outline" onClick={cancel}>{t('cancel')}</Button>
            <Button variant="primary"
              disabled={selected === null || loading || phase === 'creating' || (agreement !== undefined && !agreed)}
              onClick={handleBuy}>
              {phase === 'creating' ? t('purchasing') : t('purchase')}
            </Button>
          </div>
        </>}
        {phase === 'paying' && <div className={css.qrArea}>
          <p className={css.title}>{pay.title}</p>
          <img className={css.qrImage} src={qr} alt={pay.title} />
          <p className={css.hint}>{pay.description}</p>
          {orderNo !== '' && <p className={css.orderNo}>{t('orderNo')}: {orderNo}</p>}
          <div className={css.footer}>
            <Button variant="outline" onClick={close}>{t('close')}</Button>
          </div>
        </div>}
        {phase === 'paid' && <div className={css.paid} role="status">
          <p>{message}</p>
          <Button variant="primary" onClick={close}>{t('done')}</Button>
        </div>}
      </div>
    </Modal>
    <Modal open={agreementOpen} title={t('subscriptionAgreement')} closeLabel={t('close')}
      onClose={closeAgreement}>
      {agreement === undefined
        ? <p className={css.empty}>{t('agreementUnavailable')}</p>
        : <div className={css.agreementBody} dangerouslySetInnerHTML={{ __html: agreement.content }} />}
    </Modal>
  </>
}
