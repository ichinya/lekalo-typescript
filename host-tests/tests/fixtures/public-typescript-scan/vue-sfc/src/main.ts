import OrderCard, { summarize_order, type OrderCardProps } from "./components/OrderCard.vue";
import PlainScript, { badgeLabel } from "./components/PlainScript.vue";
import TemplateOnly from "./components/TemplateOnly.vue";
import { pure_helper } from "./components/ScriptOnly.vue";

export function mountSummary(props: OrderCardProps): string {
  void OrderCard;
  void PlainScript;
  void TemplateOnly;
  const doubled = pure_helper(props.amountCents);
  return `${badgeLabel("order")}:${summarize_order(doubled, props.currency)}`;
}
