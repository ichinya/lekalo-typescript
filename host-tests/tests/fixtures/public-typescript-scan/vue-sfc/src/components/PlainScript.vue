<template>
  <span>{{ VERSION }}</span>
</template>

<script>
export const VERSION = "1.0.0";
export function badgeLabel(prefix: string): string {
  return `${prefix}-${VERSION}`;
}
</script>
