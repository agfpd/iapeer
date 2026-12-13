import { expect, test } from 'bun:test'
import { parseOriginFrame } from './notifierOrigin.ts'
import { deliveryOriginFields } from '../core/deliveryOrigin.ts'

const frame = {version: 1, proof: 'a'.repeat(64), origin: 'notifier.lost_digest' as const, correlationId: '4bf70278-7d7a-4f07-8d81-6fee5e3473d1'}
const parse = (data: unknown) => parseOriginFrame(Buffer.from(JSON.stringify(data)))
test('notifier origin is a bounded, versioned, exact control frame; invalid input is unmarked', () => {
  expect(parse(frame)).toEqual({origin:frame.origin,correlationId:frame.correlationId,proof:frame.proof})
  expect(parse({...frame,proof:undefined})).toBeUndefined()
  expect(parse({...frame,proof:'a'.repeat(63)})).toBeUndefined()
  expect(parse({...frame,version:'1'})).toBeUndefined()
  expect(parse({...frame,origin:'lost_digest'})).toBeUndefined()
  expect(parse({...frame,correlationId:frame.correlationId+'\n'})).toBeUndefined()
  expect(parse({...frame,deliveryId:frame.correlationId})).toBeUndefined()
  expect(parseOriginFrame(Buffer.from([0xff]))).toBeUndefined()
  expect(parseOriginFrame(Buffer.alloc(1025))).toBeUndefined()
  expect(deliveryOriginFields({...frame,origin:'notifier.lost_digest',deliveryId:'bogus'})).toEqual({})
})
