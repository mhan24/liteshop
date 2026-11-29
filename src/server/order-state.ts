export class OrderError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/* ================= 状态机 ================= */

const TRANSITIONS: Record<string, readonly string[]> = {
  pending: ["paid", "closed", "reconciling"],
  reconciling: ["paid", "closed"],
  paid: ["completed"],
  completed: [],
  closed: [],
};

export function assertTransition(from: string, to: string): void {
  if (!(TRANSITIONS[from] ?? []).includes(to)) {
    throw new OrderError("INVALID_TRANSITION", `非法状态迁移: ${from} → ${to}`);
  }
}
