import { randomUUID } from 'node:crypto'
import { isDeliveryUuid } from '../core/deliveryOrigin.ts'

// Private UUIDv8 namespace. Useful ONLY as a negative test: don't interpret
// a Web-shaped ID as legacy IAP/assessment even when its journal is missing.
// Positive attribution still requires the pinned durable record.
export function isWebClient(value: unknown): value is string {
  return isDeliveryUuid(value) && value.startsWith('0d1a') && value[14] === '8'
}

export function newWebClient(): string {
  const id = randomUUID()
  return '0d1a' + id.slice(4, 14) + '8' + id.slice(15)
}
