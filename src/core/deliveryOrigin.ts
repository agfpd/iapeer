// Private transport provenance, never an IAP envelope field or public send parameter.
export const NOTIFIER_ORIGIN_PROOF_ENV = 'IAPEER_NOTIFIER_ORIGIN_PROOF'
export const NOTIFIER_ORIGINS = ['notifier.lost_digest', 'notifier.trigger_forward', 'notifier.trigger_fallback', 'notifier.monitor'] as const
export type NotifierOrigin = typeof NOTIFIER_ORIGINS[number]
export interface DeliveryOrigin {
  origin: NotifierOrigin
  correlationId: string
  /** Original router submit, not the signal/chain identifier. */
  deliveryId: string
  createdMs?: number
  version?: number
  untilMs?: number
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
export const isDeliveryUuid = (value: unknown): value is string => typeof value === 'string' && value.length === 36 && UUID.test(value)
export const isNotifierOrigin = (value: unknown): value is NotifierOrigin => NOTIFIER_ORIGINS.some(origin => origin === value)

export function deliveryOriginFields(provenance?: DeliveryOrigin): Partial<DeliveryOrigin> {
  if (!provenance || !isNotifierOrigin(provenance.origin) || !isDeliveryUuid(provenance.correlationId) || !isDeliveryUuid(provenance.deliveryId)) return {}
  return { origin: provenance.origin, correlationId: provenance.correlationId, deliveryId: provenance.deliveryId }
}
