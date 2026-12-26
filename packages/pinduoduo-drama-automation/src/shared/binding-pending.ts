export class PinduoduoBindingPending extends Error {
  readonly code = "PINDUODUO_BINDING_PENDING";
}

export function isBindingPending(error: unknown): error is PinduoduoBindingPending {
  return error instanceof PinduoduoBindingPending;
}
