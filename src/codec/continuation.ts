// Native input framing, not an IAP envelope. Keep in sync with transcript observers.
const HEADER = /^\[iapeer continuation v1 id=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\]\r?\n/

export function continuationHeader(id: string): string {
  return `[iapeer continuation v1 id=${id}]\n`
}

export function isContinuationInput(text: string): boolean {
  return HEADER.test(text)
}
