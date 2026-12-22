export type CurrencyCode = "USD" | "EUR";

export function formatMoney(cents: number, currency: CurrencyCode): string {
  return `${currency} ${(cents / 100).toFixed(2)}`;
}
