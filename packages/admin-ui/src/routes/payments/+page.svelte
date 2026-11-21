<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import Icon from '$lib/components/Icon.svelte';
  import { confirmPayment, rejectPayment } from '$lib/api.js';
  import type { Payment, PaymentStatus } from '$lib/types.js';

  interface Props {
    data: { payments: Payment[] };
  }

  let { data }: Props = $props();

  let filter = $state<PaymentStatus | 'ALL'>('PENDING');
  let busyId = $state<number | null>(null);

  const visible = $derived(
    filter === 'ALL' ? data.payments : data.payments.filter((p) => p.status === filter),
  );
  const pendingCount = $derived(data.payments.filter((p) => p.status === 'PENDING').length);

  const eur = (cents: number) =>
    (cents / 100).toLocaleString(undefined, { style: 'currency', currency: 'EUR' });

  const statusClass: Record<PaymentStatus, string> = {
    PENDING: 'badge-warning',
    CONFIRMED: 'badge-success',
    REJECTED: 'badge-error',
  };

  async function decide(payment: Payment, action: 'confirm' | 'reject') {
    busyId = payment.id;
    try {
      await (action === 'confirm' ? confirmPayment(payment.id) : rejectPayment(payment.id));
      await invalidateAll();
    } catch (e) {
      alert(e instanceof Error ? e.message : `Could not ${action} payment`);
    } finally {
      busyId = null;
    }
  }
</script>

<div class="flex items-center justify-between mb-2">
  <h1 class="text-2xl font-bold">Payments</h1>
  <div role="tablist" class="tabs tabs-box tabs-sm">
    {#each ['PENDING', 'CONFIRMED', 'REJECTED', 'ALL'] as value}
      <button
        role="tab"
        class="tab {filter === value ? 'tab-active' : ''}"
        onclick={() => (filter = value as PaymentStatus | 'ALL')}
      >
        {value === 'ALL' ? 'All' : value.charAt(0) + value.slice(1).toLowerCase()}
        {#if value === 'PENDING' && pendingCount > 0}<span class="badge badge-warning badge-xs ml-1">{pendingCount}</span>{/if}
      </button>
    {/each}
  </div>
</div>
<p class="text-sm text-base-content/50 mb-6">
  Payment files uploaded by EBICS T subscribers (BTU, pain.001) wait here until they are confirmed,
  the way a real bank asks a user to approve them in its web app. Confirming books them; rejecting discards them.
  EBICS TS uploads are booked immediately and do not appear here.
</p>

{#if visible.length === 0}
  <div class="text-center py-16 text-base-content/40">
    <Icon name="payments" class="w-12 h-12 mx-auto mb-3 opacity-30" />
    <p class="text-lg">No {filter === 'ALL' ? '' : filter.toLowerCase() + ' '}payments</p>
  </div>
{:else}
  <div class="space-y-4">
    {#each visible as payment (payment.id)}
      <div class="bg-base-200 rounded-xl p-4">
        <div class="flex items-center justify-between gap-4">
          <div>
            <div class="font-medium">
              Payment #{payment.id}
              <span class="badge badge-sm ml-2 {statusClass[payment.status]}">{payment.status}</span>
            </div>
            <div class="text-sm text-base-content/50">
              {payment.partnerId}/{payment.userId} ·
              {new Date(payment.createdAt + 'Z').toLocaleString()} ·
              {payment.instructions.length} transfer{payment.instructions.length === 1 ? '' : 's'}
            </div>
          </div>
          <div class="flex items-center gap-3">
            <span class="text-lg font-semibold tabular-nums">{eur(payment.totalCents)}</span>
            {#if payment.status === 'PENDING'}
              <button class="btn btn-success btn-sm" disabled={busyId === payment.id} onclick={() => decide(payment, 'confirm')}>Confirm</button>
              <button class="btn btn-ghost btn-sm text-error" disabled={busyId === payment.id} onclick={() => decide(payment, 'reject')}>Reject</button>
            {/if}
          </div>
        </div>
        <div class="overflow-x-auto mt-3">
          <table class="table table-sm">
            <thead>
              <tr><th>From</th><th>To</th><th>Reference</th><th class="text-right">Amount</th></tr>
            </thead>
            <tbody>
              {#each payment.instructions as ins}
                <tr>
                  <td class="font-mono text-xs">{ins.debtorIban ?? ''}</td>
                  <td>
                    <div>{ins.creditorName ?? ''}</div>
                    <div class="font-mono text-xs text-base-content/50">{ins.creditorIban ?? ''}</div>
                  </td>
                  <td class="text-sm">{ins.remittanceInfo ?? ''}<div class="font-mono text-xs text-base-content/40">{ins.endToEndId ?? ''}</div></td>
                  <td class="text-right tabular-nums">{eur(ins.amountCents)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </div>
    {/each}
  </div>
{/if}
