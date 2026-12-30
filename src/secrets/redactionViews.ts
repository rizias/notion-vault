import type { DatabaseViewConfig, DatabaseViewFilterRule } from '../storage/vaultTypes.js';
import type { RedactionContext } from './redactionCore.js';
import { redactPlainValue } from './redactor.js';

const redactFilterValue = (value: unknown, redactText: (val: string) => string): unknown => {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactFilterValue(item, redactText));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactFilterValue(v, redactText);
    return out;
  }
  return value;
};

const sanitizeFilterRule = (
  rule: DatabaseViewFilterRule | null,
  secretSet: ReadonlySet<string>,
  redactText: (val: string) => string,
): DatabaseViewFilterRule | null => {
  if (!rule) return null;
  if (rule.and) {
    const nested = rule.and
      .map((item) => sanitizeFilterRule(item, secretSet, redactText))
      .filter((item): item is DatabaseViewFilterRule => item !== null);
    return nested.length > 0 ? { and: nested } : null;
  }
  if (rule.or) {
    const nested = rule.or
      .map((item) => sanitizeFilterRule(item, secretSet, redactText))
      .filter((item): item is DatabaseViewFilterRule => item !== null);
    return nested.length > 0 ? { or: nested } : null;
  }
  if (rule.property && secretSet.has(rule.property)) return null;
  return {
    ...rule,
    ...(Object.hasOwn(rule, 'value') ? { value: redactFilterValue(rule.value, redactText) } : {}),
  };
};

export function sanitizeDatabaseViews(
  views: readonly DatabaseViewConfig[] | undefined,
  secretColumns: readonly string[],
  rctx: RedactionContext,
  phrases: readonly string[],
): DatabaseViewConfig[] {
  if (!views || views.length === 0) return [];
  const secretSet = new Set(secretColumns);
  const usePersons = rctx.hiddenPersonTerms.length > 0;
  const redactText = (val: string) =>
    redactPlainValue(
      val,
      rctx.confirmedValues,
      rctx.allowedFingerprints,
      phrases,
      usePersons ? undefined : rctx.hiddenUserTerms,
      usePersons ? rctx.hiddenPersonTerms : undefined,
    );
  return views.map((view) => ({
    ...view,
    name: redactText(view.name),
    properties: view.properties.filter((p) => !secretSet.has(p.property)),
    sorts: view.sorts.filter((s) => !secretSet.has(s.property)),
    filter: sanitizeFilterRule(view.filter, secretSet, redactText),
    groupBy:
      view.groupBy && !secretSet.has(view.groupBy.property)
        ? {
            ...view.groupBy,
            ...(view.groupBy.manualOrder ? { manualOrder: view.groupBy.manualOrder.map(redactText) } : {}),
            ...(view.groupBy.hiddenValues ? { hiddenValues: view.groupBy.hiddenValues.map(redactText) } : {}),
          }
        : null,
  }));
}
