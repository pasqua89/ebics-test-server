import { listPayments } from '$lib/api.js';

export async function load() {
  return { payments: await listPayments() };
}
