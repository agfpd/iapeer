/** Private local Web / supervisor contract. Never splice these identifiers into a prompt. */
export interface DialogBinding {
  generation: string;
  epoch: string;
  threadId: string;
  peer: string;
  identity: string;
  cwd: string;
  path: string;
  hostToken: string;
  ownerToken: string;
  tuiToken: string;
  ownerPid: number;
  tuiPid: number;
  from: number;
  startedAt: number;
  fileKey?: string;
  observedTo?: number;
  to?: number;
  endedAt?: number;
}

export interface DialogDispatch {
  generation: string;
  epoch: string;
  threadId: string;
  clientUserMessageId: string;
  text: string;
  queue: boolean;
  freshOnly?: true;
}

export interface DialogReply {
  state: "accepted" | "queued" | "refused" | "uncertain";
  turnId?: string;
  queueId?: string;
  reason?: string;
}

export interface DialogReceipt {
  version: 1;
  peer: string;
  requestId: string;
  state: "pending" | "queued" | "delivered" | "review" | "not-accepted" | "conflict" | "unsupported";
  runtime?: string;
  reason?: string;
  clientUserMessageId?: string;
  threadId?: string;
  turnId?: string;
  itemId?: string;
  at?: number;
  hostToken?: string;
}
