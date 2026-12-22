<template>
  <article>
    <template v-if="props.amountCents > 0">
      <button @click="onSubmit">{{ formattedTotal }}</button>
    </template>
  </article>
</template>

<script lang="ts">
import type { CurrencyCode } from "../utils/money";

export interface OrderCardProps {
  amountCents: number;
  currency: CurrencyCode;
}

export function summarize_order(amountCents: number, currency: CurrencyCode): string {
  return `${currency}:${amountCents}`;
}
</script>

<script setup lang="ts">
import { formatMoney } from "../utils/money";

const props = defineProps<OrderCardProps>();
const emit = defineEmits<{ (event: "submit", summary: string): void }>();

const formattedTotal: string = formatMoney(props.amountCents, props.currency);

function onSubmit(): string {
  const summary = summarize_order(props.amountCents, props.currency);
  emit("submit", summary);
  return summary;
}
</script>

<style scoped>
article {
  padding: 8px;
}
</style>
