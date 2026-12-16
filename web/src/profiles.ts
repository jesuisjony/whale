export function profile(value: number | null) {
  return value === null ? "Full" : value === 0 ? "Manual" : "Partial";
}

export function validThreshold(value: number | null, cap: number) {
  return value === null || value === 0 || (Number.isFinite(value) && value > 0 && value < cap);
}
